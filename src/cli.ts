#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { ansi, formatTokens, hr, padRight, termWidth, truncate } from "./ansi.js";
import { compactConversation, runAgentTurn, type AgentContext } from "./agent.js";
import {
  createSessionId,
  DEFAULT_BASE_URL,
  listSessions,
  loadConfig,
  loadSession,
  maskApiKey,
  resolveApiKey,
  saveConfig,
  saveSession,
} from "./config.js";
import { reasoningColor, renderLogoBanner, renderStatusBar } from "./logo.js";
import {
  pickModelInteractive,
  pickOptionInteractive,
  promptMaskedInput,
  type OptionItem,
} from "./picker.js";
import { buildSystemPrompt, expandAtMentions } from "./prompt.js";
import { undoLastChange } from "./tools.js";
import type {
  AgentMode,
  ModelInfo,
  ProtocolMode,
  ReasoningLevel,
  SessionData,
  ThinkingDisplay,
  UnoCodeConfig,
} from "./types.js";
import {
  fetchUnoRouterModels,
  pickDefaultModel,
  resolveEffectiveProtocol,
} from "./unorouter.js";

const VERSION = "1.0.0";
const REASONING_CYCLE: ReasoningLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

interface ParsedArgs {
  subcommand?: string;
  prompt?: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  reasoning?: ReasoningLevel;
  protocol?: ProtocolMode;
  mode?: AgentMode;
  filterFree?: boolean;
  filterReasoning?: boolean;
  json?: boolean;
  help?: boolean;
  version?: boolean;
  positional: string[];
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "-v" || a === "--version") out.version = true;
    else if (a === "-p" || a === "--prompt") out.prompt = argv[++i];
    else if (a === "--api-key" || a === "-k") out.apiKey = argv[++i];
    else if (a === "--base-url") out.baseUrl = argv[++i];
    else if (a === "--model" || a === "-m") out.model = argv[++i];
    else if (a === "--reasoning" || a === "-r") {
      out.reasoning = argv[++i] as ReasoningLevel;
    } else if (a === "--protocol") {
      out.protocol = argv[++i] as ProtocolMode;
    } else if (a === "--auto") out.mode = "auto";
    else if (a === "--plan") out.mode = "plan";
    else if (a === "--free") out.filterFree = true;
    else if (a === "--reasoning-only") out.filterReasoning = true;
    else if (a === "--json") out.json = true;
    else if (!a.startsWith("-") && !out.subcommand && (a === "models" || a === "auth" || a === "run")) {
      out.subcommand = a;
    } else if (!a.startsWith("-")) {
      out.positional.push(a);
    }
  }
  if (out.subcommand === "run" && !out.prompt && out.positional.length > 0) {
    out.prompt = out.positional.join(" ");
  }
  return out;
}

function printCliHelp(): void {
  console.log(renderLogoBanner({ version: VERSION }));
  console.log(ansi.bold(ansi.white("  Usage:")));
  console.log(`    ${ansi.cyan("unocode")}                       Start interactive agentic coding CLI`);
  console.log(`    ${ansi.cyan("unocode -p")} ${ansi.gray('"fix the bug"')}      Run one-shot prompt non-interactively`);
  console.log(`    ${ansi.cyan("unocode models")} ${ansi.gray("[query]")}        List all UnoRouter models for your key`);
  console.log(`    ${ansi.cyan("unocode auth")}                  Set or update your UnoRouter API key\n`);
  console.log(ansi.bold(ansi.white("  Options:")));
  console.log(`    ${ansi.cyan("-m, --model <id>")}              Select UnoRouter model`);
  console.log(`    ${ansi.cyan("-r, --reasoning <level>")}       off | minimal | low | medium | high | xhigh`);
  console.log(`    ${ansi.cyan("--protocol <proto>")}            auto | openai | openai-response | anthropic | gemini`);
  console.log(`    ${ansi.cyan("--auto")}                        Auto-approve file edits and shell commands`);
  console.log(`    ${ansi.cyan("--plan")}                        Read-only planning mode`);
  console.log(`    ${ansi.cyan("-k, --api-key <key>")}           UnoRouter API key (overrides env/config)\n`);
}

function printSlashHelp(): void {
  const cmds: Array<[string, string]> = [
    ["/models [query]", "Open interactive UnoRouter model picker (All / Free / Reasoning / Tools / Vision)"],
    ["/models refresh", "Reload live model list & pricing from UnoRouter"],
    ["/reasoning [lvl]", "Set native reasoning: off, minimal, low, medium, high, xhigh, or budget (e.g. 16000)"],
    ["/thinking [mode]", "Display mode for reasoning: stream | collapse | hide"],
    ["/protocol [name]", "Wire protocol: auto | openai | openai-response | anthropic | gemini"],
    ["/mode [name]", "Agent permissions: ask (confirm writes) | auto (autonomous) | plan (read-only)"],
    ["/undo", "Revert the last file write/edit/delete made by UnoCode"],
    ["/compact", "Summarize conversation history to save context window"],
    ["/cost", "Show session token usage (prompt, completion, reasoning, cached) & cost"],
    ["/sessions", "Browse and resume saved sessions"],
    ["/init", "Analyze repository and generate UNOCODE.md project guide"],
    ["/key", "Update your UnoRouter API key"],
    ["/clear", "Clear current conversation"],
    ["/exit", "Exit UnoCode"],
  ];
  console.log("");
  console.log(ansi.unoRed("  ▌ ") + ansi.bold(ansi.white("UnoCode Commands & Shortcuts")));
  console.log(
    ansi.muted("    Tip: Type ") +
      ansi.cyan("@path/to/file") +
      ansi.muted(" in any prompt to attach file contents · ") +
      ansi.cyan("Ctrl+T") +
      ansi.muted(" cycles reasoning · ") +
      ansi.cyan("Ctrl+C") +
      ansi.muted(" aborts generation")
  );
  console.log("");
  for (const [cmd, desc] of cmds) {
    console.log(`    ${padRight(ansi.cyan(cmd), 28)} ${ansi.gray(desc)}`);
  }
  console.log("");
}

async function ensureApiKey(
  config: UnoCodeConfig,
  cliKey?: string,
  forcePrompt = false
): Promise<string> {
  const existing = forcePrompt ? undefined : resolveApiKey(config, cliKey);
  if (existing) return existing;

  if (!process.stdin.isTTY) {
    console.error(
      ansi.red(
        "Error: No UnoRouter API key found. Set UNOROUTER_API_KEY or run `unocode auth`."
      )
    );
    process.exit(1);
  }

  console.log(
    ansi.unoRed("  ▌ ") +
      ansi.bold(ansi.white("Connect to UnoRouter")) +
      ansi.muted(" (the only thing you need is an API key)")
  );
  console.log(
    ansi.muted("    Get your key at ") +
      ansi.underline(ansi.cyan("https://unorouter.com")) +
      ansi.muted(" → Tokens (starts with sk-...)")
  );
  console.log("");

  const entered = await promptMaskedInput(
    ansi.white("  Enter UnoRouter API Key: ")
  );
  if (!entered) {
    console.log(ansi.red("  Cancelled: no API key provided."));
    process.exit(1);
  }
  config.apiKey = entered;
  saveConfig(config);
  console.log(
    ansi.green("  ✓ Saved API key ") +
      ansi.muted(`(${maskApiKey(entered)}) to ~/.unocode/config.json`)
  );
  return entered;
}

function parseReasoningArg(
  raw: string
): { level: ReasoningLevel; budget?: number } | null {
  const v = raw.trim().toLowerCase();
  if (
    v === "off" ||
    v === "minimal" ||
    v === "low" ||
    v === "medium" ||
    v === "high" ||
    v === "xhigh"
  ) {
    return { level: v };
  }
  const num = Number(v.replace(/^custom:/, ""));
  if (Number.isFinite(num) && num >= 512) {
    return { level: "custom", budget: Math.round(num) };
  }
  return null;
}

function recordRecentModel(config: UnoCodeConfig, modelId: string): void {
  const list = [
    modelId,
    ...(config.recentModels ?? []).filter((id) => id !== modelId),
  ].slice(0, 12);
  config.recentModels = list;
}

async function promptSingleLineWithShortcuts(params: {
  promptLabel: string;
  history: string[];
  onCycleReasoning: () => string;
}): Promise<{ type: "line"; value: string } | { type: "eof" }> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: Boolean(process.stdin.isTTY),
      history: [...params.history],
      historySize: 200,
    });

    let closed = false;
    let promptPrefix = params.promptLabel;

    const onKeypress = (_str: string, key: readline.Key) => {
      if (closed || !key) return;
      if (key.ctrl && key.name === "t") {
        // Undo Ctrl+T character if any, cycle reasoning, and refresh prompt cleanly
        const currentLine = rl.line;
        promptPrefix = params.onCycleReasoning();
        rl.setPrompt(promptPrefix);
        readline.clearLine(process.stdout, 0);
        readline.cursorTo(process.stdout, 0);
        process.stdout.write(promptPrefix + currentLine);
      }
    };

    if (process.stdin.isTTY) {
      process.stdin.on("keypress", onKeypress);
    }

    rl.setPrompt(promptPrefix);
    rl.prompt();

    let multilineAcc: string[] = [];

    rl.on("line", (line) => {
      if (line.endsWith("\\") && !line.endsWith("\\\\")) {
        multilineAcc.push(line.slice(0, -1));
        rl.setPrompt(ansi.muted("  ... "));
        rl.prompt();
        return;
      }
      const fullLine =
        multilineAcc.length > 0
          ? [...multilineAcc, line].join("\n")
          : line;
      multilineAcc = [];
      closed = true;
      if (process.stdin.isTTY) {
        process.stdin.off("keypress", onKeypress);
      }
      rl.close();
      resolve({ type: "line", value: fullLine });
    });

    rl.on("SIGINT", () => {
      if (rl.line.length > 0 || multilineAcc.length > 0) {
        multilineAcc = [];
        console.log("");
        rl.setPrompt(promptPrefix);
        // Reset current line buffer
        (rl as unknown as { line: string; cursor: number }).line = "";
        (rl as unknown as { line: string; cursor: number }).cursor = 0;
        rl.prompt();
        return;
      }
      closed = true;
      if (process.stdin.isTTY) {
        process.stdin.off("keypress", onKeypress);
      }
      rl.close();
      resolve({ type: "eof" });
    });

    rl.on("close", () => {
      if (!closed) {
        closed = true;
        if (process.stdin.isTTY) {
          process.stdin.off("keypress", onKeypress);
        }
        resolve({ type: "eof" });
      }
    });
  });
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.version) {
    console.log(`unocode v${VERSION}`);
    return;
  }
  if (args.help) {
    printCliHelp();
    return;
  }

  const config = loadConfig();
  const baseUrl = args.baseUrl?.trim() || config.baseUrl || DEFAULT_BASE_URL;
  const cwd = process.cwd();

  if (args.subcommand === "auth") {
    console.log(renderLogoBanner({ version: VERSION, cwd }));
    await ensureApiKey(config, args.apiKey, true);
    return;
  }

  // Headless or interactive: only prompt for API key after showing logo in interactive mode
  let apiKey = resolveApiKey(config, args.apiKey);
  if (!apiKey) {
    if (!args.prompt && args.subcommand !== "models") {
      console.log(renderLogoBanner({ version: VERSION, cwd }));
    }
    apiKey = await ensureApiKey(config, args.apiKey);
  } else if (!args.prompt && args.subcommand !== "models") {
    console.log(renderLogoBanner({ version: VERSION, cwd }));
  }

  // Load ALL UnoRouter models for this API key
  process.stdout.write(ansi.muted("  Loading UnoRouter models..."));
  let models: ModelInfo[] = [];
  try {
    const res = await fetchUnoRouterModels(apiKey, baseUrl);
    models = res.models;
    if (process.stdout.isTTY) {
      process.stdout.write("\r\x1b[2K");
    } else {
      process.stdout.write("\n");
    }
  } catch (err) {
    if (process.stdout.isTTY) process.stdout.write("\r\x1b[2K");
    console.error(
      ansi.red(
        `  ✗ ${err instanceof Error ? err.message : String(err)}`
      )
    );
    if (process.stdin.isTTY && !args.prompt) {
      apiKey = await ensureApiKey(config, undefined, true);
      const res = await fetchUnoRouterModels(apiKey, baseUrl);
      models = res.models;
    } else {
      process.exit(1);
    }
  }

  // Subcommand: `unocode models`
  if (args.subcommand === "models") {
    const query = args.positional.join(" ").toLowerCase();
    const filtered = models.filter((m) => {
      if (args.filterFree && !m.isFree) return false;
      if (args.filterReasoning && !m.supportsReasoning) return false;
      if (query && !m.id.toLowerCase().includes(query) && !m.vendor.toLowerCase().includes(query)) {
        return false;
      }
      return true;
    });
    if (args.json) {
      console.log(JSON.stringify(filtered, null, 2));
      return;
    }
    console.log(
      ansi.bold(ansi.white(`UnoRouter Models (${filtered.length}/${models.length}):`))
    );
    for (const m of filtered) {
      const price = m.isFree
        ? ansi.green("FREE      ")
        : m.inputPrice !== null && m.outputPrice !== null
          ? ansi.yellow(`$${m.inputPrice.toFixed(2)}/$${m.outputPrice.toFixed(2)}`.padEnd(10))
          : ansi.muted("paid      ");
      const flags = [
        m.supportsReasoning ? ansi.purple("R") : ansi.dark("·"),
        m.supportsTools ? ansi.cyan("T") : ansi.dark("·"),
        m.supportsVision ? ansi.amber("V") : ansi.dark("·"),
      ].join("");
      console.log(
        `  ${m.online ? ansi.green("●") : ansi.red("○")} ${padRight(ansi.white(truncate(m.id, 38)), 40)} ${padRight(ansi.muted(truncate(m.vendor, 14)), 15)} ${formatTokens(m.contextLength).padStart(5)}  ${flags}  ${price}`
      );
    }
    return;
  }

  const chosenModel =
    pickDefaultModel(models, args.model || config.model) ?? null;
  let modelId = args.model || chosenModel?.id || "gpt-oss-120b:free";
  let modelInfo =
    models.find((m) => m.id === modelId) ?? chosenModel ?? null;

  let reasoning: ReasoningLevel = args.reasoning || config.reasoning || "medium";
  let reasoningBudget: number = config.reasoningBudget || 10240;
  let thinkingDisplay: ThinkingDisplay = config.thinkingDisplay || "stream";
  let protocolMode: ProtocolMode = args.protocol || config.protocol || "auto";
  let agentMode: AgentMode = args.mode || config.mode || "ask";

  const ctx: AgentContext = {
    apiKey,
    baseUrl,
    cwd,
    modelId,
    modelInfo,
    protocol: resolveEffectiveProtocol(protocolMode, modelInfo),
    reasoning,
    reasoningBudget,
    thinkingDisplay,
    mode: agentMode,
    alwaysAllowedTools: new Set(config.alwaysAllowedTools ?? []),
    messages: [{ role: "system", content: buildSystemPrompt(cwd, agentMode) }],
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    },
    undoStack: [],
    nonInteractive: Boolean(args.prompt),
  };

  // One-shot non-interactive execution (`unocode -p "..."`)
  if (args.prompt) {
    const expanded = expandAtMentions(args.prompt, cwd);
    ctx.messages.push({ role: "user", content: expanded.prompt });
    await runAgentTurn(ctx);
    return;
  }

  // Interactive REPL
  const freeCount = models.filter((m) => m.isFree).length;
  console.log(
    `  ${ansi.green("✓")} Loaded ${ansi.bold(ansi.white(String(models.length)))} UnoRouter models ` +
      ansi.muted(`(${freeCount} free · key ${maskApiKey(apiKey)})`)
  );

  let sessionId = createSessionId();
  const createdAt = new Date().toISOString();
  const history: string[] = [];

  const syncContextSystemPrompt = () => {
    ctx.protocol = resolveEffectiveProtocol(protocolMode, ctx.modelInfo);
    ctx.messages[0] = {
      role: "system",
      content: buildSystemPrompt(cwd, ctx.mode),
    };
  };

  const persistSession = () => {
    const data: SessionData = {
      id: sessionId,
      createdAt,
      updatedAt: new Date().toISOString(),
      cwd,
      model: ctx.modelId,
      reasoning: ctx.reasoning,
      reasoningBudget: ctx.reasoningBudget,
      protocol: protocolMode,
      messages: ctx.messages,
      usage: ctx.usage,
    };
    saveSession(data);
  };

  const makePromptLabel = () => {
    const rCol = reasoningColor(ctx.reasoning);
    const rLabel =
      ctx.reasoning === "custom"
        ? `custom:${ctx.reasoningBudget}`
        : ctx.reasoning;
    return `${ansi.unoRed("❯")} ${ansi.muted(`[`)}${rCol(rLabel)}${ansi.muted(`]`)} `;
  };

  const printStatus = () => {
    console.log(
      renderStatusBar({
        model: ctx.modelInfo,
        modelId: ctx.modelId,
        reasoning: ctx.reasoning,
        reasoningBudget: ctx.reasoningBudget,
        protocol: protocolMode,
        effectiveProtocol: ctx.protocol,
        mode: ctx.mode,
        usage: ctx.usage,
      })
    );
  };

  printStatus();
  console.log("");

  while (true) {
    const inputRes = await promptSingleLineWithShortcuts({
      promptLabel: makePromptLabel(),
      history,
      onCycleReasoning: () => {
        const curIdx = REASONING_CYCLE.indexOf(ctx.reasoning);
        ctx.reasoning =
          REASONING_CYCLE[(curIdx + 1) % REASONING_CYCLE.length];
        config.reasoning = ctx.reasoning;
        saveConfig(config);
        return makePromptLabel();
      },
    });

    if (inputRes.type === "eof") {
      console.log(ansi.muted("\n  Goodbye!"));
      break;
    }

    const raw = inputRes.value.trim();
    if (!raw) continue;
    history.unshift(raw);

    // Handle slash commands
    if (raw.startsWith("/")) {
      const [cmd, ...rest] = raw.slice(1).trim().split(/\s+/);
      const arg = rest.join(" ").trim();
      const lowerCmd = cmd.toLowerCase();

      if (lowerCmd === "exit" || lowerCmd === "quit" || lowerCmd === "q") {
        console.log(ansi.muted("  Goodbye!"));
        break;
      }

      if (lowerCmd === "help" || lowerCmd === "?") {
        printSlashHelp();
        continue;
      }

      if (lowerCmd === "clear" || lowerCmd === "new") {
        sessionId = createSessionId();
        ctx.messages = [
          { role: "system", content: buildSystemPrompt(cwd, ctx.mode) },
        ];
        ctx.usage = {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
        };
        console.log(ansi.green("  ✓ Started a fresh conversation."));
        printStatus();
        continue;
      }

      if (lowerCmd === "models" || lowerCmd === "model" || lowerCmd === "m") {
        if (arg.toLowerCase() === "refresh") {
          process.stdout.write(ansi.muted("  Refreshing UnoRouter catalog..."));
          const res = await fetchUnoRouterModels(ctx.apiKey, ctx.baseUrl);
          models = res.models;
          ctx.modelInfo = models.find((m) => m.id === ctx.modelId) ?? ctx.modelInfo;
          console.log(
            `\r\x1b[2K  ${ansi.green("✓")} Reloaded ${models.length} models from UnoRouter.`
          );
          continue;
        }
        // Check if user passed an exact model id
        const exact = arg
          ? models.find((m) => m.id.toLowerCase() === arg.toLowerCase())
          : undefined;
        const picked =
          exact ??
          (await pickModelInteractive(
            models,
            ctx.modelId,
            config.recentModels ?? [],
            arg
          ));
        if (picked) {
          ctx.modelId = picked.id;
          ctx.modelInfo = picked;
          config.model = picked.id;
          recordRecentModel(config, picked.id);
          saveConfig(config);
          syncContextSystemPrompt();
          console.log(
            `  ${ansi.green("✓")} Model switched to ${ansi.bold(ansi.white(picked.id))} ` +
              ansi.muted(`(${picked.vendor}, proto: ${ctx.protocol})`)
          );
          printStatus();
        }
        continue;
      }

      if (lowerCmd === "reasoning" || lowerCmd === "reason" || lowerCmd === "r") {
        if (arg) {
          const parsed = parseReasoningArg(arg);
          if (!parsed) {
            console.log(
              ansi.red(
                "  Invalid reasoning level. Use: off, minimal, low, medium, high, xhigh, or a token budget (e.g. 16000)."
              )
            );
            continue;
          }
          ctx.reasoning = parsed.level;
          if (parsed.budget) ctx.reasoningBudget = parsed.budget;
        } else {
          const options: OptionItem<ReasoningLevel>[] = [
            { value: "off", label: "off", description: "Disable native reasoning / thinking" },
            { value: "minimal", label: "minimal", description: "Fastest responses (~1K budget / minimal effort)" },
            { value: "low", label: "low", description: "Light reasoning (~4K budget / low effort)" },
            { value: "medium", label: "medium", description: "Balanced reasoning (~10K budget / medium effort)" },
            { value: "high", label: "high", description: "Deep reasoning (~24K budget / high effort)" },
            { value: "xhigh", label: "xhigh", description: "Maximum reasoning (~32K budget / max effort)" },
            { value: "custom", label: `custom (${ctx.reasoningBudget})`, description: "Custom thinking token budget (run `/reasoning 16000`)" },
          ];
          const chosen = await pickOptionInteractive(
            "Native Reasoning Control",
            options,
            ctx.reasoning
          );
          if (!chosen) continue;
          ctx.reasoning = chosen;
        }
        config.reasoning = ctx.reasoning;
        config.reasoningBudget = ctx.reasoningBudget;
        saveConfig(config);
        console.log(
          `  ${ansi.green("✓")} Native reasoning set to ${ansi.bold(reasoningColor(ctx.reasoning)(ctx.reasoning === "custom" ? `custom:${ctx.reasoningBudget}` : ctx.reasoning))}`
        );
        printStatus();
        continue;
      }

      if (lowerCmd === "thinking" || lowerCmd === "think") {
        if (arg === "stream" || arg === "show") ctx.thinkingDisplay = "stream";
        else if (arg === "collapse") ctx.thinkingDisplay = "collapse";
        else if (arg === "hide") ctx.thinkingDisplay = "hide";
        else {
          const chosen = await pickOptionInteractive<ThinkingDisplay>(
            "Thinking Display Mode",
            [
              { value: "stream", label: "stream", description: "Stream live thinking tokens inline" },
              { value: "collapse", label: "collapse", description: "Show elapsed summary only" },
              { value: "hide", label: "hide", description: "Suppress thinking output in terminal" },
            ],
            ctx.thinkingDisplay
          );
          if (!chosen) continue;
          ctx.thinkingDisplay = chosen;
        }
        config.thinkingDisplay = ctx.thinkingDisplay;
        saveConfig(config);
        console.log(
          `  ${ansi.green("✓")} Thinking display: ${ansi.bold(ansi.white(ctx.thinkingDisplay))}`
        );
        continue;
      }

      if (lowerCmd === "protocol" || lowerCmd === "proto") {
        const valid: ProtocolMode[] = [
          "auto",
          "openai",
          "openai-response",
          "anthropic",
          "gemini",
        ];
        if (arg && valid.includes(arg as ProtocolMode)) {
          protocolMode = arg as ProtocolMode;
        } else {
          const chosen = await pickOptionInteractive<ProtocolMode>(
            "UnoRouter Wire Protocol",
            [
              { value: "auto", label: "auto", description: "Match native protocol to active model automatically" },
              { value: "openai", label: "openai", description: "OpenAI Chat Completions (/v1/chat/completions)" },
              { value: "openai-response", label: "openai-response", description: "OpenAI Responses API (/v1/responses)" },
              { value: "anthropic", label: "anthropic", description: "Anthropic Native Messages (/v1/messages)" },
              { value: "gemini", label: "gemini", description: "Google Gemini Native (/v1beta/...:streamGenerateContent)" },
            ],
            protocolMode
          );
          if (!chosen) continue;
          protocolMode = chosen;
        }
        config.protocol = protocolMode;
        saveConfig(config);
        syncContextSystemPrompt();
        console.log(
          `  ${ansi.green("✓")} Protocol set to ${ansi.bold(ansi.white(protocolMode))} (active: ${ctx.protocol})`
        );
        printStatus();
        continue;
      }

      if (lowerCmd === "mode") {
        if (arg === "ask" || arg === "auto" || arg === "plan") {
          ctx.mode = arg;
        } else {
          const chosen = await pickOptionInteractive<AgentMode>(
            "Agent Permission Mode",
            [
              { value: "ask", label: "ask", description: "Confirm file writes, edits, and shell commands" },
              { value: "auto", label: "auto", description: "Autonomous execution without confirmation prompts" },
              { value: "plan", label: "plan", description: "Read-only exploration & planning mode" },
            ],
            ctx.mode
          );
          if (!chosen) continue;
          ctx.mode = chosen;
        }
        config.mode = ctx.mode;
        saveConfig(config);
        syncContextSystemPrompt();
        console.log(
          `  ${ansi.green("✓")} Agent mode: ${ansi.bold(ansi.white(ctx.mode))}`
        );
        printStatus();
        continue;
      }

      if (lowerCmd === "undo") {
        const msg = undoLastChange(ctx.undoStack);
        console.log(`  ${ansi.cyan("↺")} ${msg}`);
        continue;
      }

      if (lowerCmd === "cost" || lowerCmd === "usage") {
        console.log("");
        console.log(ansi.unoRed("  ▌ ") + ansi.bold(ansi.white("Session Usage")));
        console.log(`    Model:      ${ansi.white(ctx.modelId)} (${ctx.protocol})`);
        console.log(`    Prompt:     ${ansi.cyan(formatTokens(ctx.usage.promptTokens))}`);
        console.log(`    Completion: ${ansi.cyan(formatTokens(ctx.usage.completionTokens))}`);
        console.log(`    Reasoning:  ${ansi.purple(formatTokens(ctx.usage.reasoningTokens))}`);
        console.log(`    Cached:     ${ansi.green(formatTokens(ctx.usage.cachedTokens))}`);
        console.log(
          `    Est. Cost:  ${ctx.modelInfo?.isFree ? ansi.green("FREE ($0.00)") : ansi.yellow(`$${ctx.usage.estimatedCostUsd.toFixed(5)}`)}`
        );
        console.log("");
        continue;
      }

      if (lowerCmd === "compact") {
        process.stdout.write(ansi.muted("  Compacting conversation..."));
        const msg = await compactConversation(ctx);
        console.log(`\r\x1b[2K  ${ansi.green("✓")} ${msg}`);
        persistSession();
        continue;
      }

      if (lowerCmd === "sessions" || lowerCmd === "resume") {
        const sessions = listSessions(15);
        if (sessions.length === 0) {
          console.log(ansi.muted("  No saved sessions yet."));
          continue;
        }
        const opts: OptionItem<string>[] = sessions.map((s) => {
          const firstUser =
            s.messages.find((m) => m.role === "user")?.content ?? "(empty)";
          return {
            value: s.id,
            label: `${s.id} (${s.model})`,
            description: truncate(firstUser.replace(/\s+/g, " "), 46),
          };
        });
        const chosenId = await pickOptionInteractive(
          "Resume Saved Session",
          opts
        );
        if (chosenId) {
          const loaded = loadSession(chosenId);
          if (loaded) {
            sessionId = loaded.id;
            ctx.messages = loaded.messages;
            ctx.usage = loaded.usage;
            ctx.modelId = loaded.model;
            ctx.modelInfo = models.find((m) => m.id === loaded.model) ?? ctx.modelInfo;
            ctx.reasoning = loaded.reasoning;
            ctx.reasoningBudget = loaded.reasoningBudget;
            protocolMode = loaded.protocol;
            syncContextSystemPrompt();
            console.log(
              `  ${ansi.green("✓")} Resumed session ${ansi.white(loaded.id)} (${loaded.messages.length} messages)`
            );
            printStatus();
          }
        }
        continue;
      }

      if (lowerCmd === "key" || lowerCmd === "auth") {
        const newKey = arg || (await promptMaskedInput(ansi.white("  New UnoRouter API Key: ")));
        if (!newKey) {
          console.log(ansi.muted("  Unchanged."));
          continue;
        }
        process.stdout.write(ansi.muted("  Verifying key & loading models..."));
        try {
          const res = await fetchUnoRouterModels(newKey, ctx.baseUrl);
          ctx.apiKey = newKey;
          config.apiKey = newKey;
          saveConfig(config);
          models = res.models;
          ctx.modelInfo = models.find((m) => m.id === ctx.modelId) ?? pickDefaultModel(models);
          if (ctx.modelInfo) ctx.modelId = ctx.modelInfo.id;
          syncContextSystemPrompt();
          console.log(
            `\r\x1b[2K  ${ansi.green("✓")} Key saved (${maskApiKey(newKey)}) · ${models.length} models loaded.`
          );
          printStatus();
        } catch (err) {
          console.log(
            `\r\x1b[2K  ${ansi.red("✗")} ${err instanceof Error ? err.message : String(err)}`
          );
        }
        continue;
      }

      if (lowerCmd === "init") {
        const initPrompt =
          "Explore this repository using list_dir, search_files, and read_file, then write a concise UNOCODE.md in the workspace root documenting the project architecture, build/test commands, and conventions.";
        ctx.messages.push({ role: "user", content: initPrompt });
        await runAgentTurn(ctx);
        persistSession();
        continue;
      }

      console.log(
        ansi.red(`  Unknown command "/${cmd}". Type /help to see all commands.`)
      );
      continue;
    }

    // Normal user message with optional @file attachments
    const expanded = expandAtMentions(raw, cwd);
    if (expanded.attachedFiles.length > 0) {
      console.log(
        ansi.muted("  📎 Attached: ") +
          expanded.attachedFiles.map((f) => ansi.cyan(f)).join(", ")
      );
    }

    ctx.messages.push({ role: "user", content: expanded.prompt });

    try {
      await runAgentTurn(ctx);
      persistSession();
      console.log(hr("─", Math.min(80, termWidth() - 2)));
      printStatus();
    } catch (err) {
      console.error(
        `\n  ${ansi.red("✗ Error:")} ${err instanceof Error ? err.message : String(err)}\n`
      );
    }
  }
}

main().catch((err) => {
  console.error(ansi.red(`Fatal error: ${err instanceof Error ? err.message : String(err)}`));
  process.exit(1);
});
