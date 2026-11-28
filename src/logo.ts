import { ansi, formatTokens, padRight, termWidth, truncate } from "./ansi.js";
import type { AgentMode, ModelInfo, ProtocolMode, ReasoningLevel, UsageStats } from "./types.js";

// Exact 16x16 pixel matrix derived from https://unorouter.com/images/logo/logo.svg
// R = #ff2a0c (UnoRouter crimson-orange), W = #ffffff, D = #1f2022, . = transparent
const UNOROUTER_PIXELS = [
  "................",
  ".....WWWWWW.....",
  "..R.WDDDDDDW.R..",
  ".RRWDDDDDDDDWRR.",
  ".RWDDDRRDDDDDWR.",
  "R.DDRRRRDDDDDD.R",
  "RWDRRRDDWDDDDDWR",
  "RWDWWWDDWWWWDDWR",
  "RWDDWWWWDDWWWDWR",
  "RWDDDDDWDDRRRDWR",
  "R.DDDDDDRRRRDD.R",
  ".RWDDDDDRRDDDWR.",
  ".RRWDDDDDDDDWRR.",
  "..R.WDDDDDDW.R..",
  ".....WWWWWW.....",
  "................",
];

type RGB = [number, number, number];
const PALETTE: Record<string, RGB | null> = {
  ".": null,
  R: [255, 42, 12],
  W: [255, 255, 255],
  D: [31, 32, 34],
};

function renderPixelEmblem(): string[] {
  const rows: string[] = [];
  for (let y = 0; y < UNOROUTER_PIXELS.length; y += 2) {
    const topRow = UNOROUTER_PIXELS[y];
    const botRow = UNOROUTER_PIXELS[y + 1] ?? "................";
    let line = "";
    for (let x = 0; x < topRow.length; x++) {
      const tc = PALETTE[topRow[x]] ?? null;
      const bc = PALETTE[botRow[x]] ?? null;
      if (!tc && !bc) {
        line += " ";
      } else if (tc && !bc) {
        line += `\x1b[38;2;${tc[0]};${tc[1]};${tc[2]}m▀\x1b[0m`;
      } else if (!tc && bc) {
        line += `\x1b[38;2;${bc[0]};${bc[1]};${bc[2]}m▄\x1b[0m`;
      } else if (tc && bc) {
        if (tc[0] === bc[0] && tc[1] === bc[1] && tc[2] === bc[2]) {
          line += `\x1b[38;2;${tc[0]};${tc[1]};${tc[2]}m█\x1b[0m`;
        } else {
          line += `\x1b[38;2;${tc[0]};${tc[1]};${tc[2]}m\x1b[48;2;${bc[0]};${bc[1]};${bc[2]}m▀\x1b[0m`;
        }
      }
    }
    rows.push(line);
  }
  return rows;
}

// OpenCode-inspired pixel block text ("UNO" + "CODE")
const UNO_TEXT = [
  "██╗   ██╗███╗   ██╗ ██████╗ ",
  "██║   ██║████╗  ██║██╔═══██╗",
  "██║   ██║██╔██╗ ██║██║   ██║",
  "██║   ██║██║╚██╗██║██║   ██║",
  "╚██████╔╝██║ ╚████║╚██████╔╝",
  " ╚═════╝ ╚═╝  ╚═══╝ ╚═════╝ ",
];

const CODE_TEXT = [
  " ██████╗ ██████╗ ██████╗ ███████╗",
  "██╔════╝██╔═══██╗██╔══██╗██╔════╝",
  "██║     ██║   ██║██║  ██║█████╗  ",
  "██║     ██║   ██║██║  ██║██╔══╝  ",
  "╚██████╗╚██████╔╝██████╔╝███████╗",
  " ╚═════╝ ╚═════╝ ╚═════╝ ╚══════╝",
];

function colorizePixelWord(
  line: string,
  faceRgb: RGB,
  shadowRgb: RGB
): string {
  const face = `\x1b[38;2;${faceRgb[0]};${faceRgb[1]};${faceRgb[2]}m`;
  const shadow = `\x1b[38;2;${shadowRgb[0]};${shadowRgb[1]};${shadowRgb[2]}m`;
  let out = "";
  for (const ch of line) {
    if (ch === "█") {
      out += face + ch;
    } else if (ch === " ") {
      out += ch;
    } else {
      out += shadow + ch;
    }
  }
  return out + "\x1b[0m";
}

export function renderLogoBanner(opts?: {
  version?: string;
  modelCount?: number;
  freeCount?: number;
  cwd?: string;
}): string {
  const emblem = renderPixelEmblem(); // 8 rows, 16 cols
  const w = termWidth();

  const wordRows: string[] = [];
  for (let i = 0; i < 6; i++) {
    const unoPart = colorizePixelWord(UNO_TEXT[i], [244, 244, 245], [113, 113, 122]);
    const codePart = colorizePixelWord(CODE_TEXT[i], [255, 42, 12], [153, 27, 27]);
    wordRows.push(unoPart + codePart);
  }

  const version = opts?.version ?? "1.0.0";
  const countBadge =
    opts?.modelCount !== undefined
      ? ansi.muted(" · ") +
        ansi.white(`${opts.modelCount}`) +
        ansi.gray(" models") +
        (opts.freeCount ? ansi.muted(" (") + ansi.green(`${opts.freeCount} free`) + ansi.muted(")") : "")
      : "";

  const tagline =
    ansi.unoRed("● ") +
    ansi.bold(ansi.white("UnoRouter")) +
    ansi.gray(" Native Agentic Coding CLI") +
    ansi.muted(` v${version}`) +
    countBadge;

  const subline = opts?.cwd
    ? ansi.muted("  cwd: ") + ansi.cyan(truncate(opts.cwd, Math.max(24, w - 30)))
    : ansi.muted("  api.unorouter.com · single key, every frontier & free model");

  const lines: string[] = [""];

  if (w >= 82) {
    // Side-by-side: 8 rows emblem + 8 rows (6 wordmark + tagline + subline)
    const rightRows = [tagline, ...wordRows, subline];
    for (let i = 0; i < Math.max(emblem.length, rightRows.length); i++) {
      const left = emblem[i] ?? "                ";
      const right = rightRows[i] ?? "";
      lines.push(`  ${left}   ${right}`);
    }
  } else {
    // Compact stacked layout for narrow terminals
    for (const row of emblem) {
      lines.push(`  ${row}`);
    }
    lines.push("");
    for (const row of wordRows) {
      lines.push(`  ${row}`);
    }
    lines.push("");
    lines.push(`  ${tagline}`);
    lines.push(`  ${subline}`);
  }

  lines.push("");
  return lines.join("\n");
}

export function reasoningColor(level: ReasoningLevel): (s: string) => string {
  switch (level) {
    case "off":
      return ansi.muted;
    case "minimal":
      return ansi.gray;
    case "low":
      return ansi.cyan;
    case "medium":
      return ansi.amber;
    case "high":
      return ansi.unoOrange;
    case "xhigh":
      return ansi.unoRed;
    case "custom":
      return ansi.purple;
  }
}

export function renderStatusBar(params: {
  model: ModelInfo | null;
  modelId: string;
  reasoning: ReasoningLevel;
  reasoningBudget: number;
  protocol: ProtocolMode;
  effectiveProtocol: Exclude<ProtocolMode, "auto">;
  mode: AgentMode;
  usage: UsageStats;
}): string {
  const w = termWidth();
  const m = params.model;
  const modelLabel = m?.isFree
    ? ansi.green(params.modelId)
    : ansi.white(params.modelId);

  const reasonStr =
    params.reasoning === "custom"
      ? `custom:${params.reasoningBudget}`
      : params.reasoning;
  const rColor = reasoningColor(params.reasoning);
  const protoLabel =
    params.protocol === "auto"
      ? `${params.effectiveProtocol} (auto)`
      : params.protocol;

  const modeColor =
    params.mode === "auto"
      ? ansi.unoRed
      : params.mode === "plan"
        ? ansi.cyan
        : ansi.amber;

  const ctxMax = m?.contextLength || 128000;
  const ctxPct = Math.min(
    100,
    Math.round((params.usage.promptTokens / ctxMax) * 100)
  );
  const costStr =
    params.usage.estimatedCostUsd > 0
      ? `$${params.usage.estimatedCostUsd.toFixed(4)}`
      : m?.isFree
        ? "FREE"
        : "$0.0000";

  const left =
    ansi.dark("  │ ") +
    ansi.muted("model:") +
    ansi.bold(modelLabel) +
    ansi.dark(" · ") +
    ansi.muted("think:") +
    ansi.bold(rColor(reasonStr)) +
    ansi.dark(" · ") +
    ansi.muted("proto:") +
    ansi.gray(protoLabel) +
    ansi.dark(" · ") +
    ansi.muted("mode:") +
    ansi.bold(modeColor(params.mode));

  const right =
    ansi.muted(`ctx ${ctxPct}%`) +
    ansi.dark(" · ") +
    ansi.gray(`${formatTokens(params.usage.totalTokens)} tok`) +
    ansi.dark(" · ") +
    (m?.isFree ? ansi.green(costStr) : ansi.yellow(costStr));

  const top = ansi.dark("  ┌" + "─".repeat(Math.max(20, w - 4)));
  const bot = ansi.dark("  └" + "─".repeat(Math.max(20, w - 4)));
  const middle = `${padRight(left, Math.max(40, w - 28))}  ${right}`;
  const hints = ansi.muted(
    "  Shortcuts: /models · Ctrl+T cycle reasoning · /mode · /protocol · /undo · /help"
  );

  return `${top}\n${middle}\n${bot}\n${hints}`;
}
