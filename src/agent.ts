import readline from "node:readline";
import { ansi, formatInlineMarkdown, formatTokens, renderMarkdown, truncate } from "./ansi.js";
import { streamModelResponse } from "./providers.js";
import { CODING_TOOLS, executeTool, previewToolAction } from "./tools.js";
import type {
  AgentMode,
  ChatMessage,
  ModelInfo,
  ProtocolMode,
  ReasoningLevel,
  ThinkingDisplay,
  UndoEntry,
  UsageStats,
} from "./types.js";

export interface AgentContext {
  apiKey: string;
  baseUrl: string;
  cwd: string;
  modelId: string;
  modelInfo: ModelInfo | null;
  protocol: Exclude<ProtocolMode, "auto">;
  reasoning: ReasoningLevel;
  reasoningBudget: number;
  thinkingDisplay: ThinkingDisplay;
  mode: AgentMode;
  alwaysAllowedTools: Set<string>;
  messages: ChatMessage[];
  usage: UsageStats;
  undoStack: UndoEntry[];
  nonInteractive?: boolean;
}

async function askApproval(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string
): Promise<"yes" | "always" | "no"> {
  const preview = previewToolAction(toolName, args, cwd);
  console.log("");
  console.log(
    ansi.amber("  ⚠ Approval required: ") + ansi.bold(ansi.white(toolName))
  );
  console.log(preview);

  if (!process.stdin.isTTY) return "no";

  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(
      ansi.muted("  [") +
        ansi.green("y") +
        ansi.muted("] allow  [") +
        ansi.cyan("a") +
        ansi.muted(`] always allow ${toolName}  [`) +
        ansi.red("n") +
        ansi.muted("] deny (default y): "),
      (answer) => {
        rl.close();
        const a = answer.trim().toLowerCase();
        if (a === "a" || a === "always") resolve("always");
        else if (a === "n" || a === "no") resolve("no");
        else resolve("yes");
      }
    );
  });
}

class StreamingMarkdownWriter {
  private lineBuf = "";
  private inCode = false;
  private codeLang = "";
  private started = false;

  push(chunk: string): void {
    if (!this.started) {
      this.started = true;
      process.stdout.write("\n");
    }
    this.lineBuf += chunk;
    let idx: number;
    while ((idx = this.lineBuf.indexOf("\n")) !== -1) {
      const line = this.lineBuf.slice(0, idx).replace(/\r$/, "");
      this.lineBuf = this.lineBuf.slice(idx + 1);
      this.printLine(line);
    }
  }

  private printLine(line: string): void {
    const fence = line.match(/^```(.*)$/);
    if (fence) {
      if (!this.inCode) {
        this.inCode = true;
        this.codeLang = fence[1].trim() || "code";
        console.log(
          ansi.dark("  ┌─") +
            ansi.unoOrange(` ${this.codeLang} `) +
            ansi.dark("─".repeat(44))
        );
      } else {
        this.inCode = false;
        this.codeLang = "";
        console.log(ansi.dark("  └" + "─".repeat(52)));
      }
      return;
    }

    if (this.inCode) {
      if (this.codeLang === "diff" || this.codeLang === "patch") {
        if (line.startsWith("+")) {
          console.log(ansi.dark("  │ ") + ansi.green(line));
          return;
        }
        if (line.startsWith("-")) {
          console.log(ansi.dark("  │ ") + ansi.red(line));
          return;
        }
      }
      console.log(ansi.dark("  │ ") + ansi.fg(228, 228, 231, line));
      return;
    }

    const hMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      const t = formatInlineMarkdown(hMatch[2]);
      if (lvl === 1) console.log(ansi.unoRed("▌ ") + ansi.bold(ansi.white(t)));
      else if (lvl === 2) console.log(ansi.unoOrange("▸ ") + ansi.bold(ansi.white(t)));
      else console.log(ansi.bold(ansi.cyan(`  ${t}`)));
      return;
    }

    const bMatch = line.match(/^(\s*)([-*+])\s+(.*)$/);
    if (bMatch) {
      const indent = " ".repeat(Math.min(8, bMatch[1].length));
      console.log(
        `  ${indent}${ansi.unoOrange("•")} ${formatInlineMarkdown(bMatch[3])}`
      );
      return;
    }

    console.log(line.length ? `  ${formatInlineMarkdown(line)}` : "");
  }

  flush(): void {
    if (this.lineBuf.length > 0) {
      this.printLine(this.lineBuf.replace(/\r$/, ""));
      this.lineBuf = "";
    }
    if (this.inCode) {
      this.inCode = false;
      console.log(ansi.dark("  └" + "─".repeat(52)));
    }
    if (this.started) {
      process.stdout.write("\n");
    }
  }
}

export async function runAgentTurn(ctx: AgentContext): Promise<{
  aborted: boolean;
}> {
  const maxSteps = 25;
  const controller = new AbortController();
  let aborted = false;

  const sigintHandler = () => {
    aborted = true;
    controller.abort();
  };
  process.on("SIGINT", sigintHandler);

  try {
    const activeTools =
      ctx.mode === "plan"
        ? CODING_TOOLS.filter((t) => t.readOnly)
        : ctx.modelInfo && !ctx.modelInfo.supportsTools
          ? []
          : CODING_TOOLS;

    for (let step = 0; step < maxSteps; step++) {
      if (controller.signal.aborted) break;

      const reasonLabel =
        ctx.reasoning === "custom"
          ? `custom:${ctx.reasoningBudget}`
          : ctx.reasoning;
      const startTs = Date.now();
      let thinkingStarted = false;
      let thinkingEnded = false;
      let thinkingChars = 0;
      let spinnerTimer: NodeJS.Timeout | null = null;
      const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
      let frameIdx = 0;

      const updateSpinner = (phase: string) => {
        if (!process.stdout.isTTY) return;
        const elapsed = ((Date.now() - startTs) / 1000).toFixed(1);
        const f = frames[frameIdx++ % frames.length];
        process.stdout.write(
          `\r\x1b[2K  ${ansi.unoRed(f)} ${ansi.gray(phase)} ${ansi.muted(`[${ctx.modelId} · ${reasonLabel} · ${elapsed}s]`)}`
        );
      };

      const clearSpinner = () => {
        if (spinnerTimer) {
          clearInterval(spinnerTimer);
          spinnerTimer = null;
        }
        if (process.stdout.isTTY) {
          process.stdout.write("\r\x1b[2K");
        }
      };

      spinnerTimer = setInterval(() => {
        if (!thinkingStarted || ctx.thinkingDisplay === "collapse") {
          updateSpinner(
            thinkingStarted
              ? `Reasoning (${thinkingChars} chars)`
              : "Connecting"
          );
        }
      }, 90);
      updateSpinner("Connecting");

      const writer = new StreamingMarkdownWriter();
      let hasText = false;

      const response = await streamModelResponse({
        apiKey: ctx.apiKey,
        baseUrl: ctx.baseUrl,
        modelId: ctx.modelId,
        modelInfo: ctx.modelInfo,
        protocol: ctx.protocol,
        reasoning: ctx.reasoning,
        reasoningBudget: ctx.reasoningBudget,
        messages: ctx.messages,
        tools: activeTools,
        signal: controller.signal,
        callbacks: {
          onThinkingDelta: (delta) => {
            thinkingChars += delta.length;
            if (!thinkingStarted) {
              thinkingStarted = true;
              if (ctx.thinkingDisplay === "stream") {
                clearSpinner();
                process.stdout.write(
                  `\n  ${ansi.purple("💭 Thinking")} ${ansi.muted(`(${reasonLabel})`)}\n  ${ansi.dark("│")} `
                );
              }
            }
            if (ctx.thinkingDisplay === "stream") {
              const formatted = delta.replace(/\n/g, `\n  ${ansi.dark("│")} `);
              process.stdout.write(ansi.italic(ansi.muted(formatted)));
            }
          },
          onTextDelta: (delta) => {
            if (!hasText) {
              hasText = true;
              clearSpinner();
              if (thinkingStarted && !thinkingEnded) {
                thinkingEnded = true;
                if (ctx.thinkingDisplay === "stream") {
                  process.stdout.write("\n");
                } else if (ctx.thinkingDisplay === "collapse") {
                  const elapsed = ((Date.now() - startTs) / 1000).toFixed(1);
                  console.log(
                    `  ${ansi.purple("💭 Reasoned")} ${ansi.muted(`(${reasonLabel}, ${elapsed}s, ${thinkingChars} chars)`)}`
                  );
                }
              }
            }
            writer.push(delta);
          },
        },
      });

      clearSpinner();
      if (thinkingStarted && !thinkingEnded && !hasText) {
        if (ctx.thinkingDisplay === "stream") {
          process.stdout.write("\n");
        } else if (ctx.thinkingDisplay === "collapse") {
          const elapsed = ((Date.now() - startTs) / 1000).toFixed(1);
          console.log(
            `  ${ansi.purple("💭 Reasoned")} ${ansi.muted(`(${reasonLabel}, ${elapsed}s, ${thinkingChars} chars)`)}`
          );
        }
      }
      writer.flush();

      // Update usage & cost
      const pTok = response.usage.promptTokens ?? 0;
      const cTok = response.usage.completionTokens ?? 0;
      const rTok = response.usage.reasoningTokens ?? 0;
      const cached = response.usage.cachedTokens ?? 0;
      if (pTok > 0) ctx.usage.promptTokens = pTok;
      ctx.usage.completionTokens += cTok;
      ctx.usage.reasoningTokens += rTok;
      ctx.usage.cachedTokens += cached;
      ctx.usage.totalTokens += pTok + cTok;

      if (
        ctx.modelInfo &&
        !ctx.modelInfo.isFree &&
        ctx.modelInfo.inputPrice !== null &&
        ctx.modelInfo.outputPrice !== null
      ) {
        const costIn = (pTok / 1_000_000) * ctx.modelInfo.inputPrice;
        const costOut = (cTok / 1_000_000) * ctx.modelInfo.outputPrice;
        ctx.usage.estimatedCostUsd += costIn + costOut;
      }

      ctx.messages.push({
        role: "assistant",
        content: response.content,
        thinkingBlocks: response.thinkingBlocks,
        toolCalls: response.toolCalls,
      });

      if (response.toolCalls.length === 0 || controller.signal.aborted) {
        break;
      }

      // Execute requested tool calls
      for (const tc of response.toolCalls) {
        if (controller.signal.aborted) break;

        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.arguments || "{}") as Record<
            string,
            unknown
          >;
        } catch {
          parsedArgs = {};
        }

        const toolDef = CODING_TOOLS.find((t) => t.name === tc.name);
        const argPreview = truncate(
          Object.entries(parsedArgs)
            .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
            .join(" "),
          76
        );
        console.log(
          `  ${ansi.unoOrange("⚙")} ${ansi.bold(ansi.cyan(tc.name))} ${ansi.muted(argPreview)}`
        );

        let allowed = true;
        if (
          toolDef &&
          !toolDef.readOnly &&
          ctx.mode === "ask" &&
          !ctx.alwaysAllowedTools.has(tc.name) &&
          !ctx.nonInteractive
        ) {
          const decision = await askApproval(tc.name, parsedArgs, ctx.cwd);
          if (decision === "always") {
            ctx.alwaysAllowedTools.add(tc.name);
          } else if (decision === "no") {
            allowed = false;
          }
        }

        if (!allowed) {
          console.log(ansi.red(`    ✗ Denied by user`));
          ctx.messages.push({
            role: "tool",
            toolCallId: tc.id,
            toolName: tc.name,
            content: "User denied execution of this tool call.",
          });
          continue;
        }

        const result = await executeTool(
          tc.name,
          parsedArgs,
          ctx.cwd,
          ctx.undoStack
        );

        const badge = result.isError ? ansi.red("✗") : ansi.green("✓");
        const summary = result.summary ?? truncate(result.output.split("\n")[0], 80);
        console.log(`    ${badge} ${ansi.gray(summary)}`);

        ctx.messages.push({
          role: "tool",
          toolCallId: tc.id,
          toolName: tc.name,
          content: result.output,
        });
      }
    }
  } catch (err) {
    if (controller.signal.aborted) {
      aborted = true;
      console.log(ansi.amber("\n  ⏹ Interrupted."));
    } else {
      throw err;
    }
  } finally {
    process.off("SIGINT", sigintHandler);
  }

  return { aborted };
}

export async function compactConversation(ctx: AgentContext): Promise<string> {
  if (ctx.messages.length <= 3) {
    return "Conversation is already short; nothing to compact.";
  }
  const sys = ctx.messages[0];
  const transcript = ctx.messages
    .slice(1)
    .map((m) => {
      const text = truncate(m.content || JSON.stringify(m.toolCalls ?? ""), 1200);
      return `[${m.role.toUpperCase()}]: ${text}`;
    })
    .join("\n\n");

  const summaryResp = await streamModelResponse({
    apiKey: ctx.apiKey,
    baseUrl: ctx.baseUrl,
    modelId: ctx.modelId,
    modelInfo: ctx.modelInfo,
    protocol: ctx.protocol,
    reasoning: "low",
    reasoningBudget: 2048,
    messages: [
      {
        role: "system",
        content:
          "Summarize this coding session concisely so an assistant can continue seamlessly. Preserve files touched, key decisions, errors, and next steps.",
      },
      { role: "user", content: transcript },
    ],
    tools: [],
    callbacks: {
      onThinkingDelta: () => {},
      onTextDelta: () => {},
    },
  });

  const prevCount = ctx.messages.length;
  ctx.messages = [
    sys,
    {
      role: "user",
      content: `[Compacted session context]\n${summaryResp.content}`,
    },
  ];
  return `Compacted ${prevCount} messages → 2 messages (${formatTokens(summaryResp.content.length / 4)} est. tokens).`;
}

export { renderMarkdown };
