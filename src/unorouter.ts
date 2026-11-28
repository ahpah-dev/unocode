import { DEFAULT_BASE_URL } from "./config.js";
import type { ModelInfo, ProtocolMode } from "./types.js";

interface RawV1Model {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
  supported_endpoint_types?: string[];
  context_length?: number;
  max_output_tokens?: number;
}

interface RawCatalogModel {
  model_name: string;
  vendor?: string;
  type?: string;
  tags?: string[] | string;
  is_free?: boolean;
  online?: boolean;
  input_price?: number;
  output_price?: number;
  supported_endpoint_types?: string[];
  uptime_24h?: number;
  avg_latency_ms?: number;
}

export interface LoadModelsResult {
  models: ModelInfo[];
  keyModelCount: number;
  catalogCount: number;
  fromCache?: boolean;
}

function normalizeTags(raw: string[] | string | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((t) => String(t).trim()).filter(Boolean);
  return raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

function inferVendor(id: string): string {
  const lower = id.toLowerCase();
  if (lower.startsWith("claude")) return "Anthropic";
  if (lower.startsWith("gpt-") || /^o[1-9]\b/.test(lower) || lower.startsWith("o3") || lower.startsWith("o4")) return "OpenAI";
  if (lower.startsWith("gemini") || lower.startsWith("or-gemini") || lower.startsWith("gemma")) return "Google";
  if (lower.startsWith("deepseek")) return "DeepSeek";
  if (lower.startsWith("qwen") || lower.startsWith("qwq")) return "Alibaba";
  if (lower.startsWith("glm")) return "Zhipu";
  if (lower.startsWith("grok")) return "xAI";
  if (lower.startsWith("kimi")) return "Moonshot";
  if (lower.startsWith("minimax")) return "MiniMax";
  if (lower.startsWith("mistral") || lower.startsWith("codestral") || lower.startsWith("devstral")) return "Mistral";
  if (lower.startsWith("llama")) return "Meta";
  return "UnoRouter";
}

function isChatModel(id: string, type: string, endpoints: string[]): boolean {
  if (type && type !== "text") return false;
  const lower = id.toLowerCase();
  if (
    lower.includes("embedding") ||
    lower.startsWith("tts-") ||
    lower.startsWith("whisper") ||
    lower.startsWith("dall-e") ||
    lower.includes("moderation")
  ) {
    return false;
  }
  const chatEndpoints = new Set([
    "openai",
    "openai-response",
    "anthropic",
    "gemini",
  ]);
  if (endpoints.length === 0) return true;
  return endpoints.some((ep) => chatEndpoints.has(ep));
}

export async function fetchUnoRouterModels(
  apiKey: string,
  baseUrl = DEFAULT_BASE_URL
): Promise<LoadModelsResult> {
  const cleanBase = baseUrl.replace(/\/+$/, "");

  const [v1Res, catRes] = await Promise.allSettled([
    fetch(`${cleanBase}/v1/models`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(15000),
    }),
    fetch(`${cleanBase}/api/pricing/catalog`, {
      headers: {
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(15000),
    }),
  ]);

  let v1Models: RawV1Model[] = [];
  if (v1Res.status === "fulfilled") {
    if (v1Res.value.status === 401 || v1Res.value.status === 403) {
      throw new Error(
        `UnoRouter rejected API key (HTTP ${v1Res.value.status}). Check your key with /key.`
      );
    }
    if (!v1Res.value.ok) {
      const body = await v1Res.value.text().catch(() => "");
      throw new Error(
        `Failed to load /v1/models (HTTP ${v1Res.value.status}): ${body.slice(0, 200)}`
      );
    }
    const json = (await v1Res.value.json()) as { data?: RawV1Model[] };
    v1Models = Array.isArray(json.data) ? json.data : [];
  } else {
    throw new Error(
      `Could not reach UnoRouter /v1/models: ${String(v1Res.reason)}`
    );
  }

  const catalogMap = new Map<string, RawCatalogModel>();
  if (catRes.status === "fulfilled" && catRes.value.ok) {
    try {
      const catJson = (await catRes.value.json()) as {
        models?: RawCatalogModel[];
      };
      for (const item of catJson.models ?? []) {
        if (item.model_name) {
          catalogMap.set(item.model_name, item);
        }
      }
    } catch {
      // catalog enrichment is optional
    }
  }

  const merged: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const m of v1Models) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);

    const cat = catalogMap.get(m.id);
    const tags = normalizeTags(cat?.tags);
    const endpoints = Array.from(
      new Set([
        ...(m.supported_endpoint_types ?? []),
        ...(cat?.supported_endpoint_types ?? []),
      ])
    );
    const type = cat?.type ?? "text";

    if (!isChatModel(m.id, type, endpoints)) continue;

    const idLower = m.id.toLowerCase();
    const isFree = cat?.is_free ?? m.id.endsWith(":free");
    const supportsReasoning =
      tags.includes("Reasoning") ||
      /reason|think|r1|o1|o3|o4|claude|gemini|deepseek|glm-5|kimi-k3|gpt-5|gpt-6|grok-4/i.test(
        idLower
      );
    const supportsTools =
      tags.includes("Tools") ||
      endpoints.includes("anthropic") ||
      endpoints.includes("openai-response") ||
      /claude|gpt|gemini|deepseek|qwen|glm|grok|kimi|minimax|mistral|devstral|codestral/i.test(
        idLower
      );
    const supportsVision =
      tags.includes("Vision") || tags.includes("Image") || /vision|vl|\b4o\b|gemini|claude/i.test(idLower);

    merged.push({
      id: m.id,
      vendor: cat?.vendor ?? inferVendor(m.id),
      type,
      tags,
      isFree,
      online: cat?.online ?? true,
      inputPrice: cat?.input_price ?? (isFree ? 0 : null),
      outputPrice: cat?.output_price ?? (isFree ? 0 : null),
      contextLength: m.context_length ?? 128000,
      maxOutputTokens: m.max_output_tokens ?? 16384,
      supportedEndpoints: endpoints.length ? endpoints : ["openai"],
      supportsReasoning,
      supportsTools,
      supportsVision,
      uptime24h: cat?.uptime_24h ?? null,
      avgLatencyMs: cat?.avg_latency_ms ?? null,
    });
  }

  // Sort: online first, tool-capable + reasoning models near top, free & popular frontier models accessible
  merged.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.supportsTools !== b.supportsTools) return a.supportsTools ? -1 : 1;
    if (a.supportsReasoning !== b.supportsReasoning)
      return a.supportsReasoning ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  return {
    models: merged,
    keyModelCount: v1Models.length,
    catalogCount: catalogMap.size,
  };
}

export function pickDefaultModel(
  models: ModelInfo[],
  preferred?: string
): ModelInfo | null {
  if (models.length === 0) return null;
  if (preferred) {
    const exact = models.find((m) => m.id === preferred);
    if (exact) return exact;
  }

  // Prefer strong tool+reasoning models (coding-ready), including popular free ones if user only has free tier
  const candidates = [
    "claude-sonnet-4.5",
    "claude-sonnet-4",
    "claude-fable-5.2",
    "gpt-5.2-codex",
    "gpt-5",
    "gemini-2.5-pro",
    "gemini-4-hydrogen",
    "deepseek-v4.1-flash-1017:free",
    "kimi-k3.1-pro:free",
    "minimax-m3.1-flash:free",
    "gpt-oss-120b:free",
    "glm-5.3:free",
  ];
  for (const id of candidates) {
    const found = models.find((m) => m.id === id && m.online);
    if (found) return found;
  }

  return (
    models.find((m) => m.online && m.supportsTools && m.supportsReasoning) ??
    models.find((m) => m.online && m.supportsTools) ??
    models[0]
  );
}

export function resolveEffectiveProtocol(
  protocol: ProtocolMode,
  model: ModelInfo | null
): Exclude<ProtocolMode, "auto"> {
  if (protocol !== "auto") return protocol;
  if (!model) return "openai";

  const eps = model.supportedEndpoints;
  const id = model.id.toLowerCase();

  // Match native protocol to model family when supported by UnoRouter
  if (id.includes("claude") && eps.includes("anthropic")) {
    return "anthropic";
  }
  if ((id.includes("gemini") || id.startsWith("or-gemini")) && eps.includes("gemini")) {
    return "gemini";
  }
  if (
    (/^(gpt-5|gpt-6|o1|o3|o4|codex)/.test(id) || id.includes("codex")) &&
    eps.includes("openai-response")
  ) {
    return "openai-response";
  }
  if (eps.includes("openai")) return "openai";
  if (eps.includes("anthropic")) return "anthropic";
  if (eps.includes("gemini")) return "gemini";
  if (eps.includes("openai-response")) return "openai-response";
  return "openai";
}
