import crypto from "node:crypto";
import type {
  ChatMessage,
  ModelInfo,
  ProtocolMode,
  ReasoningLevel,
  ThinkingBlock,
  ToolCall,
  ToolDefinition,
  UsageStats,
} from "./types.js";

export interface StreamCallbacks {
  onThinkingDelta: (delta: string) => void;
  onTextDelta: (delta: string) => void;
}

export interface StreamRequest {
  apiKey: string;
  baseUrl: string;
  modelId: string;
  modelInfo: ModelInfo | null;
  protocol: Exclude<ProtocolMode, "auto">;
  reasoning: ReasoningLevel;
  reasoningBudget: number;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  signal?: AbortSignal;
  callbacks: StreamCallbacks;
}

export interface StreamResponse {
  content: string;
  thinkingBlocks: ThinkingBlock[];
  toolCalls: ToolCall[];
  usage: Partial<UsageStats>;
}

export function resolveThinkingBudget(
  level: ReasoningLevel,
  customBudget: number
): number {
  switch (level) {
    case "off":
      return 0;
    case "minimal":
      return 1024;
    case "low":
      return 4096;
    case "medium":
      return 10240;
    case "high":
      return 24576;
    case "xhigh":
      return 32768;
    case "custom":
      return Math.max(1024, customBudget || 10240);
  }
}

function mapOpenAIReasoningEffort(
  level: ReasoningLevel
): string | undefined {
  switch (level) {
    case "off":
      return undefined;
    case "minimal":
      return "minimal";
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "high";
    case "custom":
      return "high";
  }
}

async function* iterateSSE(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIndex: number;
      while ((nlIndex = buffer.indexOf("\n")) !== -1) {
        const rawLine = buffer.slice(0, nlIndex);
        buffer = buffer.slice(nlIndex + 1);
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

        if (line === "") {
          if (dataLines.length > 0) {
            yield { event: currentEvent, data: dataLines.join("\n") };
            currentEvent = undefined;
            dataLines = [];
          }
          continue;
        }
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    if (dataLines.length > 0) {
      yield { event: currentEvent, data: dataLines.join("\n") };
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

// Splits inline <think>...</think> tags in OpenAI content streams when models omit reasoning_content
class ThinkTagSplitter {
  private inThink = false;
  private buffer = "";

  constructor(
    private onThink: (s: string) => void,
    private onText: (s: string) => void
  ) {}

  push(chunk: string): void {
    this.buffer += chunk;
    while (this.buffer.length > 0) {
      if (!this.inThink) {
        const idx = this.buffer.indexOf("<think>");
        if (idx === -1) {
          // Keep tail up to 6 chars in case "<think" spans chunks
          const safeLen = Math.max(0, this.buffer.length - 6);
          if (safeLen > 0) {
            this.onText(this.buffer.slice(0, safeLen));
            this.buffer = this.buffer.slice(safeLen);
          }
          break;
        }
        if (idx > 0) {
          this.onText(this.buffer.slice(0, idx));
        }
        this.buffer = this.buffer.slice(idx + 7);
        this.inThink = true;
      } else {
        const idx = this.buffer.indexOf("</think>");
        if (idx === -1) {
          const safeLen = Math.max(0, this.buffer.length - 7);
          if (safeLen > 0) {
            this.onThink(this.buffer.slice(0, safeLen));
            this.buffer = this.buffer.slice(safeLen);
          }
          break;
        }
        if (idx > 0) {
          this.onThink(this.buffer.slice(0, idx));
        }
        this.buffer = this.buffer.slice(idx + 8);
        this.inThink = false;
      }
    }
  }

  flush(): void {
    if (!this.buffer) return;
    if (this.inThink) {
      this.onThink(this.buffer);
    } else {
      this.onText(this.buffer);
    }
    this.buffer = "";
  }
}

function safeJsonArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export async function streamModelResponse(
  req: StreamRequest
): Promise<StreamResponse> {
  switch (req.protocol) {
    case "openai":
      return streamOpenAIChat(req);
    case "openai-response":
      return streamOpenAIResponses(req);
    case "anthropic":
      return streamAnthropic(req);
    case "gemini":
      return streamGemini(req);
  }
}

// 1. OpenAI Chat Completions (/v1/chat/completions)
async function streamOpenAIChat(req: StreamRequest): Promise<StreamResponse> {
  const cleanBase = req.baseUrl.replace(/\/+$/, "");
  const url = `${cleanBase}/v1/chat/completions`;

  const messages = req.messages.map((m) => {
    if (m.role === "assistant") {
      const msg: Record<string, unknown> = {
        role: "assistant",
        content: m.content || null,
      };
      if (m.toolCalls && m.toolCalls.length > 0) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        }));
      }
      return msg;
    }
    if (m.role === "tool") {
      return {
        role: "tool",
        tool_call_id: m.toolCallId,
        content: m.content,
      };
    }
    return { role: m.role, content: m.content };
  });

  const buildPayload = (effort?: string) => {
    const body: Record<string, unknown> = {
      model: req.modelId,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      body.tool_choice = "auto";
    }
    if (effort) {
      body.reasoning_effort = effort;
    }
    return body;
  };

  let effort = mapOpenAIReasoningEffort(req.reasoning);
  let res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${req.apiKey}`,
    },
    body: JSON.stringify(buildPayload(effort)),
    signal: req.signal,
  });

  // Fallback if upstream rejects "minimal" or reasoning_effort parameter
  if (!res.ok && res.status === 400 && effort) {
    const errText = await res.text().catch(() => "");
    if (/reasoning|effort|minimal|unknown|unsupported/i.test(errText)) {
      const fallbackEffort = effort === "minimal" ? "low" : undefined;
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${req.apiKey}`,
        },
        body: JSON.stringify(buildPayload(fallbackEffort)),
        signal: req.signal,
      });
    } else {
      throw new Error(`HTTP 400 from ${req.modelId}: ${errText.slice(0, 400)}`);
    }
  }

  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `OpenAI chat error (HTTP ${res.status}): ${errText.slice(0, 500)}`
    );
  }

  let content = "";
  let thinking = "";
  const toolMap = new Map<
    number,
    { id: string; name: string; arguments: string }
  >();
  const usage: Partial<UsageStats> = {};

  const splitter = new ThinkTagSplitter(
    (t) => {
      thinking += t;
      req.callbacks.onThinkingDelta(t);
    },
    (c) => {
      content += c;
      req.callbacks.onTextDelta(c);
    }
  );

  for await (const evt of iterateSSE(res.body, req.signal)) {
    if (evt.data === "[DONE]") break;
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(evt.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (chunk.error && typeof chunk.error === "object") {
      const errObj = chunk.error as { message?: string };
      throw new Error(errObj.message || JSON.stringify(chunk.error));
    }

    const rawUsage = chunk.usage as Record<string, unknown> | undefined;
    if (rawUsage) {
      const prompt = Number(rawUsage.prompt_tokens ?? 0);
      const completion = Number(rawUsage.completion_tokens ?? 0);
      const details = rawUsage.completion_tokens_details as
        | Record<string, unknown>
        | undefined;
      const pDetails = rawUsage.prompt_tokens_details as
        | Record<string, unknown>
        | undefined;
      usage.promptTokens = prompt;
      usage.completionTokens = completion;
      usage.reasoningTokens = Number(details?.reasoning_tokens ?? 0);
      usage.cachedTokens = Number(pDetails?.cached_tokens ?? 0);
      usage.totalTokens = Number(rawUsage.total_tokens ?? prompt + completion);
    }

    const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
    const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
    if (!delta) continue;

    const rDelta =
      (typeof delta.reasoning_content === "string" && delta.reasoning_content) ||
      (typeof delta.reasoning === "string" && delta.reasoning) ||
      (typeof delta.thinking === "string" && delta.thinking) ||
      "";
    if (rDelta) {
      thinking += rDelta;
      req.callbacks.onThinkingDelta(rDelta);
    }

    if (typeof delta.content === "string" && delta.content.length > 0) {
      splitter.push(delta.content);
    }

    const tCalls = delta.tool_calls as
      | Array<{
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        }>
      | undefined;
    if (Array.isArray(tCalls)) {
      for (const tc of tCalls) {
        const idx = tc.index ?? 0;
        const entry = toolMap.get(idx) ?? {
          id: tc.id || `call_${crypto.randomBytes(4).toString("hex")}`,
          name: "",
          arguments: "",
        };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name += tc.function.name;
        if (tc.function?.arguments) entry.arguments += tc.function.arguments;
        toolMap.set(idx, entry);
      }
    }
  }

  splitter.flush();

  const toolCalls: ToolCall[] = Array.from(toolMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => ({
      id: v.id,
      name: v.name,
      arguments: v.arguments || "{}",
    }))
    .filter((tc) => tc.name.length > 0);

  return {
    content,
    thinkingBlocks: thinking ? [{ text: thinking }] : [],
    toolCalls,
    usage,
  };
}

// 2. OpenAI Responses API (/v1/responses)
async function streamOpenAIResponses(
  req: StreamRequest
): Promise<StreamResponse> {
  const cleanBase = req.baseUrl.replace(/\/+$/, "");
  const url = `${cleanBase}/v1/responses`;

  const systemParts: string[] = [];
  const input: Array<Record<string, unknown>> = [];

  for (const m of req.messages) {
    if (m.role === "system") {
      systemParts.push(m.content);
    } else if (m.role === "user") {
      input.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      if (m.content) {
        input.push({ role: "assistant", content: m.content });
      }
      for (const tc of m.toolCalls ?? []) {
        input.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        });
      }
    } else if (m.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: m.toolCallId,
        output: m.content,
      });
    }
  }

  const body: Record<string, unknown> = {
    model: req.modelId,
    input,
    stream: true,
  };
  if (systemParts.length > 0) {
    body.instructions = systemParts.join("\n\n");
  }
  if (req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }
  const effort = mapOpenAIReasoningEffort(req.reasoning);
  if (effort) {
    body.reasoning = { effort, summary: "auto" };
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${req.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: req.signal,
  });

  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `OpenAI Responses error (HTTP ${res.status}): ${errText.slice(0, 500)}`
    );
  }

  let content = "";
  let thinking = "";
  const callsByItemId = new Map<
    string,
    { id: string; name: string; arguments: string }
  >();
  const callOrder: string[] = [];
  const usage: Partial<UsageStats> = {};

  for await (const evt of iterateSSE(res.body, req.signal)) {
    if (evt.data === "[DONE]") break;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(evt.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = String(payload.type ?? evt.event ?? "");
    if (type === "error" || payload.error) {
      const msg =
        (payload.error as { message?: string } | undefined)?.message ||
        JSON.stringify(payload);
      throw new Error(msg);
    }

    if (
      type === "response.reasoning_summary_text.delta" ||
      type === "response.reasoning_text.delta"
    ) {
      const delta = String(payload.delta ?? "");
      if (delta) {
        thinking += delta;
        req.callbacks.onThinkingDelta(delta);
      }
    } else if (type === "response.output_text.delta") {
      const delta = String(payload.delta ?? "");
      if (delta) {
        content += delta;
        req.callbacks.onTextDelta(delta);
      }
    } else if (type === "response.output_item.added") {
      const item = payload.item as Record<string, unknown> | undefined;
      if (item?.type === "function_call") {
        const itemId = String(item.id ?? item.call_id ?? callOrder.length);
        const callId = String(
          item.call_id ?? `call_${crypto.randomBytes(4).toString("hex")}`
        );
        callsByItemId.set(itemId, {
          id: callId,
          name: String(item.name ?? ""),
          arguments: String(item.arguments ?? ""),
        });
        callOrder.push(itemId);
      }
    } else if (type === "response.function_call_arguments.delta") {
      const itemId = String(payload.item_id ?? "");
      const entry = callsByItemId.get(itemId);
      if (entry && typeof payload.delta === "string") {
        entry.arguments += payload.delta;
      }
    } else if (type === "response.function_call_arguments.done") {
      const itemId = String(payload.item_id ?? "");
      const entry = callsByItemId.get(itemId);
      if (entry && typeof payload.arguments === "string") {
        entry.arguments = payload.arguments;
      }
    } else if (type === "response.completed") {
      const resp = payload.response as Record<string, unknown> | undefined;
      const u = resp?.usage as Record<string, unknown> | undefined;
      if (u) {
        usage.promptTokens = Number(u.input_tokens ?? 0);
        usage.completionTokens = Number(u.output_tokens ?? 0);
        const oDet = u.output_tokens_details as
          | Record<string, unknown>
          | undefined;
        const iDet = u.input_tokens_details as
          | Record<string, unknown>
          | undefined;
        usage.reasoningTokens = Number(oDet?.reasoning_tokens ?? 0);
        usage.cachedTokens = Number(iDet?.cached_tokens ?? 0);
        usage.totalTokens = Number(
          u.total_tokens ?? (usage.promptTokens || 0) + (usage.completionTokens || 0)
        );
      }
    }
  }

  const toolCalls: ToolCall[] = callOrder
    .map((id) => callsByItemId.get(id)!)
    .filter((tc) => tc && tc.name)
    .map((tc) => ({
      id: tc.id,
      name: tc.name,
      arguments: tc.arguments || "{}",
    }));

  return {
    content,
    thinkingBlocks: thinking ? [{ text: thinking }] : [],
    toolCalls,
    usage,
  };
}

// 3. Anthropic Native Messages API (/v1/messages)
async function streamAnthropic(req: StreamRequest): Promise<StreamResponse> {
  const cleanBase = req.baseUrl.replace(/\/+$/, "");
  const url = `${cleanBase}/v1/messages`;

  const systemParts: string[] = [];
  const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [];

  for (let i = 0; i < req.messages.length; i++) {
    const m = req.messages[i];
    if (m.role === "system") {
      systemParts.push(m.content);
      continue;
    }
    if (m.role === "user") {
      messages.push({ role: "user", content: m.content });
      continue;
    }
    if (m.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      for (const tb of m.thinkingBlocks ?? []) {
        if (tb.text && tb.signature) {
          blocks.push({
            type: "thinking",
            thinking: tb.text,
            signature: tb.signature,
          });
        }
      }
      if (m.content) {
        blocks.push({ type: "text", text: m.content });
      }
      for (const tc of m.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: safeJsonArgs(tc.arguments),
        });
      }
      if (blocks.length === 0) {
        blocks.push({ type: "text", text: "" });
      }
      messages.push({ role: "assistant", content: blocks });
      continue;
    }
    if (m.role === "tool") {
      // Group contiguous tool results into one user turn
      const toolBlocks: Array<Record<string, unknown>> = [];
      let j = i;
      while (j < req.messages.length && req.messages[j].role === "tool") {
        const tm = req.messages[j];
        toolBlocks.push({
          type: "tool_result",
          tool_use_id: tm.toolCallId,
          content: tm.content,
        });
        j++;
      }
      i = j - 1;
      messages.push({ role: "user", content: toolBlocks });
    }
  }

  const budget = resolveThinkingBudget(req.reasoning, req.reasoningBudget);
  const modelMaxOut = req.modelInfo?.maxOutputTokens || 32768;
  const maxTokens =
    req.reasoning === "off"
      ? Math.min(modelMaxOut, 16384)
      : Math.min(modelMaxOut, Math.max(budget + 8192, 16384));

  const body: Record<string, unknown> = {
    model: req.modelId,
    max_tokens: maxTokens,
    messages,
    stream: true,
  };
  if (systemParts.length > 0) {
    body.system = systemParts.join("\n\n");
  }
  if (req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  }
  if (req.reasoning === "off") {
    body.thinking = { type: "disabled" };
  } else {
    const safeBudget = Math.max(1024, Math.min(budget, maxTokens - 1024));
    body.thinking = { type: "enabled", budget_tokens: safeBudget };
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": req.apiKey,
      Authorization: `Bearer ${req.apiKey}`,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
    signal: req.signal,
  });

  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Anthropic error (HTTP ${res.status}): ${errText.slice(0, 500)}`
    );
  }

  let content = "";
  const thinkingBlocks: ThinkingBlock[] = [];
  const blockTypes = new Map<
    number,
    { type: string; thinkingIdx?: number; toolId?: string; toolName?: string; argsJson?: string }
  >();
  const toolCalls: ToolCall[] = [];
  const usage: Partial<UsageStats> = {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
  };

  for await (const evt of iterateSSE(res.body, req.signal)) {
    if (evt.data === "[DONE]") break;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(evt.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = String(payload.type ?? evt.event ?? "");
    if (type === "error") {
      const errObj = payload.error as { message?: string } | undefined;
      throw new Error(errObj?.message || JSON.stringify(payload));
    }

    if (type === "message_start") {
      const msg = payload.message as Record<string, unknown> | undefined;
      const u = msg?.usage as Record<string, unknown> | undefined;
      if (u) {
        usage.promptTokens = Number(u.input_tokens ?? 0);
        usage.cachedTokens = Number(u.cache_read_input_tokens ?? 0);
      }
    } else if (type === "content_block_start") {
      const index = Number(payload.index ?? 0);
      const cb = payload.content_block as Record<string, unknown> | undefined;
      const cbType = String(cb?.type ?? "");
      if (cbType === "thinking") {
        const idx = thinkingBlocks.length;
        thinkingBlocks.push({ text: "", signature: "" });
        blockTypes.set(index, { type: "thinking", thinkingIdx: idx });
      } else if (cbType === "tool_use") {
        blockTypes.set(index, {
          type: "tool_use",
          toolId: String(cb?.id ?? `toolu_${crypto.randomBytes(4).toString("hex")}`),
          toolName: String(cb?.name ?? ""),
          argsJson: "",
        });
      } else {
        blockTypes.set(index, { type: cbType || "text" });
      }
    } else if (type === "content_block_delta") {
      const index = Number(payload.index ?? 0);
      const delta = payload.delta as Record<string, unknown> | undefined;
      const info = blockTypes.get(index);
      const dType = String(delta?.type ?? "");

      if (dType === "thinking_delta" && typeof delta?.thinking === "string") {
        if (info?.thinkingIdx !== undefined) {
          thinkingBlocks[info.thinkingIdx].text += delta.thinking;
        }
        req.callbacks.onThinkingDelta(delta.thinking);
      } else if (
        dType === "signature_delta" &&
        typeof delta?.signature === "string"
      ) {
        if (info?.thinkingIdx !== undefined) {
          thinkingBlocks[info.thinkingIdx].signature =
            (thinkingBlocks[info.thinkingIdx].signature ?? "") + delta.signature;
        }
      } else if (dType === "text_delta" && typeof delta?.text === "string") {
        content += delta.text;
        req.callbacks.onTextDelta(delta.text);
      } else if (
        dType === "input_json_delta" &&
        typeof delta?.partial_json === "string"
      ) {
        if (info) {
          info.argsJson = (info.argsJson ?? "") + delta.partial_json;
        }
      }
    } else if (type === "content_block_stop") {
      const index = Number(payload.index ?? 0);
      const info = blockTypes.get(index);
      if (info?.type === "tool_use" && info.toolName) {
        toolCalls.push({
          id: info.toolId || `toolu_${index}`,
          name: info.toolName,
          arguments: info.argsJson || "{}",
        });
      }
    } else if (type === "message_delta") {
      const u = payload.usage as Record<string, unknown> | undefined;
      if (u) {
        usage.completionTokens = Number(u.output_tokens ?? 0);
        usage.totalTokens =
          (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0);
      }
    }
  }

  return { content, thinkingBlocks, toolCalls, usage };
}

// 4. Gemini Native API (/v1beta/models/{model}:streamGenerateContent?alt=sse)
async function streamGemini(req: StreamRequest): Promise<StreamResponse> {
  const cleanBase = req.baseUrl.replace(/\/+$/, "");
  const modelPath = encodeURIComponent(req.modelId);
  const url = `${cleanBase}/v1beta/models/${modelPath}:streamGenerateContent?alt=sse`;

  const systemParts: Array<{ text: string }> = [];
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> =
    [];

  for (let i = 0; i < req.messages.length; i++) {
    const m = req.messages[i];
    if (m.role === "system") {
      systemParts.push({ text: m.content });
      continue;
    }
    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content }] });
      continue;
    }
    if (m.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) {
        parts.push({ text: m.content });
      }
      for (const tc of m.toolCalls ?? []) {
        const fcPart: Record<string, unknown> = {
          functionCall: {
            name: tc.name,
            args: safeJsonArgs(tc.arguments),
          },
        };
        if (tc.thoughtSignature) {
          fcPart.thoughtSignature = tc.thoughtSignature;
        }
        parts.push(fcPart);
      }
      if (parts.length === 0) parts.push({ text: "" });
      contents.push({ role: "model", parts });
      continue;
    }
    if (m.role === "tool") {
      const parts: Array<Record<string, unknown>> = [];
      let j = i;
      while (j < req.messages.length && req.messages[j].role === "tool") {
        const tm = req.messages[j];
        parts.push({
          functionResponse: {
            name: tm.toolName || "tool",
            response: { result: tm.content },
          },
        });
        j++;
      }
      i = j - 1;
      contents.push({ role: "user", parts });
    }
  }

  const budget = resolveThinkingBudget(req.reasoning, req.reasoningBudget);
  const isGemini3Or4 = /gemini-[34]/i.test(req.modelId);
  let thinkingConfig: Record<string, unknown>;
  if (req.reasoning === "off") {
    thinkingConfig = { includeThoughts: false, thinkingBudget: 0 };
  } else if (isGemini3Or4 && req.reasoning !== "custom") {
    const levelMap: Record<Exclude<ReasoningLevel, "off" | "custom">, string> = {
      minimal: "MINIMAL",
      low: "LOW",
      medium: "MEDIUM",
      high: "HIGH",
      xhigh: "HIGH",
    };
    thinkingConfig = {
      includeThoughts: true,
      thinkingLevel: levelMap[req.reasoning],
    };
  } else {
    thinkingConfig = {
      includeThoughts: true,
      thinkingBudget: budget,
    };
  }

  const body: Record<string, unknown> = {
    contents,
    generationConfig: {
      thinkingConfig,
    },
  };
  if (systemParts.length > 0) {
    body.systemInstruction = { parts: systemParts };
  }
  if (req.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      },
    ];
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": req.apiKey,
      Authorization: `Bearer ${req.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: req.signal,
  });

  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Gemini error (HTTP ${res.status}): ${errText.slice(0, 500)}`
    );
  }

  let content = "";
  let thinking = "";
  const toolCalls: ToolCall[] = [];
  const usage: Partial<UsageStats> = {};

  for await (const evt of iterateSSE(res.body, req.signal)) {
    if (evt.data === "[DONE]") break;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(evt.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (payload.error && typeof payload.error === "object") {
      const errObj = payload.error as { message?: string };
      throw new Error(errObj.message || JSON.stringify(payload.error));
    }

    const um = payload.usageMetadata as Record<string, unknown> | undefined;
    if (um) {
      usage.promptTokens = Number(um.promptTokenCount ?? 0);
      usage.completionTokens = Number(um.candidatesTokenCount ?? 0);
      usage.reasoningTokens = Number(um.thoughtsTokenCount ?? 0);
      usage.cachedTokens = Number(um.cachedContentTokenCount ?? 0);
      usage.totalTokens = Number(um.totalTokenCount ?? 0);
    }

    const candidates = payload.candidates as
      | Array<Record<string, unknown>>
      | undefined;
    const c0 = candidates?.[0]?.content as
      | { parts?: Array<Record<string, unknown>> }
      | undefined;
    for (const part of c0?.parts ?? []) {
      if (part.thought === true && typeof part.text === "string") {
        thinking += part.text;
        req.callbacks.onThinkingDelta(part.text);
      } else if (typeof part.text === "string" && part.text.length > 0) {
        content += part.text;
        req.callbacks.onTextDelta(part.text);
      }
      if (part.functionCall && typeof part.functionCall === "object") {
        const fc = part.functionCall as {
          name?: string;
          args?: Record<string, unknown>;
        };
        if (fc.name) {
          toolCalls.push({
            id: `gem_${crypto.randomBytes(4).toString("hex")}`,
            name: fc.name,
            arguments: JSON.stringify(fc.args ?? {}),
            thoughtSignature:
              typeof part.thoughtSignature === "string"
                ? part.thoughtSignature
                : undefined,
          });
        }
      }
    }
  }

  return {
    content,
    thinkingBlocks: thinking ? [{ text: thinking }] : [],
    toolCalls,
    usage,
  };
}
