// TrueColor ANSI helpers, Markdown terminal renderer, and unified diff viewer

const RESET = "\x1b[0m";

export const ansi = {
  reset: RESET,
  bold: (s: string) => `\x1b[1m${s}${RESET}`,
  dim: (s: string) => `\x1b[2m${s}${RESET}`,
  italic: (s: string) => `\x1b[3m${s}${RESET}`,
  underline: (s: string) => `\x1b[4m${s}${RESET}`,
  fg: (r: number, g: number, b: number, s: string) =>
    `\x1b[38;2;${r};${g};${b}m${s}${RESET}`,
  bg: (r: number, g: number, b: number, s: string) =>
    `\x1b[48;2;${r};${g};${b}m${s}${RESET}`,
  fgCode: (r: number, g: number, b: number) => `\x1b[38;2;${r};${g};${b}m`,
  bgCode: (r: number, g: number, b: number) => `\x1b[48;2;${r};${g};${b}m`,

  // UnoRouter brand palette (#ff2a0c vermilion-crimson, #1f2022 charcoal, crisp whites & slate)
  unoRed: (s: string) => `\x1b[38;2;255;42;12m${s}${RESET}`,
  unoRedSoft: (s: string) => `\x1b[38;2;255;94;68m${s}${RESET}`,
  unoOrange: (s: string) => `\x1b[38;2;255;138;61m${s}${RESET}`,
  white: (s: string) => `\x1b[38;2;244;244;245m${s}${RESET}`,
  gray: (s: string) => `\x1b[38;2;161;161;170m${s}${RESET}`,
  muted: (s: string) => `\x1b[38;2;113;113;122m${s}${RESET}`,
  dark: (s: string) => `\x1b[38;2;63;63;70m${s}${RESET}`,
  green: (s: string) => `\x1b[38;2;74;222;128m${s}${RESET}`,
  cyan: (s: string) => `\x1b[38;2;34;211;238m${s}${RESET}`,
  yellow: (s: string) => `\x1b[38;2;250;204;21m${s}${RESET}`,
  amber: (s: string) => `\x1b[38;2;245;158;11m${s}${RESET}`,
  purple: (s: string) => `\x1b[38;2;192;132;252m${s}${RESET}`,
  blue: (s: string) => `\x1b[38;2;96;165;250m${s}${RESET}`,
  red: (s: string) => `\x1b[38;2;248;113;113m${s}${RESET}`,
};

export function termWidth(): number {
  return Math.max(60, Math.min(140, process.stdout.columns || 100));
}

export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

export function visibleLength(s: string): number {
  return stripAnsi(s).length;
}

export function padRight(s: string, width: number): string {
  const len = visibleLength(s);
  if (len >= width) return s;
  return s + " ".repeat(width - len);
}

export function truncate(s: string, maxLen: number): string {
  if (maxLen <= 1) return s.slice(0, maxLen);
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1) + "…";
}

export function hr(char = "─", width = termWidth()): string {
  return ansi.dark(char.repeat(width));
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(n);
}

export function formatInlineMarkdown(text: string): string {
  // Preserve inline code spans first
  const codeSpans: string[] = [];
  let out = text.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = codeSpans.length;
    codeSpans.push(ansi.bg(36, 36, 42, ansi.cyan(` ${code} `)));
    return `\u0000CODE${idx}\u0000`;
  });

  // Links [label](url)
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label, url) => {
    return `${ansi.underline(ansi.cyan(label))} ${ansi.muted(`(${url})`)}`;
  });

  // Bold **text** or __text__
  out = out.replace(/\*\*([^*\n]+)\*\*/g, (_m, inner) => ansi.bold(ansi.white(inner)));
  out = out.replace(/__([^_\n]+)__/g, (_m, inner) => ansi.bold(ansi.white(inner)));

  // Italic *text*
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, (_m, pre, inner) => {
    return `${pre}${ansi.italic(inner)}`;
  });

  // Restore inline code spans
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSpans[Number(idx)] ?? "");
  return out;
}

export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeLang = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^```(.*)$/);
    if (fenceMatch) {
      if (!inCode) {
        inCode = true;
        codeLang = fenceMatch[1].trim() || "code";
        const barWidth = Math.max(20, Math.min(72, termWidth() - 6));
        const label = ` ${codeLang} `;
        const tail = "─".repeat(Math.max(4, barWidth - label.length - 2));
        out.push(ansi.dark(`  ┌─`) + ansi.unoOrange(label) + ansi.dark(tail));
      } else {
        inCode = false;
        codeLang = "";
        const barWidth = Math.max(20, Math.min(72, termWidth() - 6));
        out.push(ansi.dark(`  └${"─".repeat(barWidth - 1)}`));
      }
      continue;
    }

    if (inCode) {
      out.push(ansi.dark("  │ ") + highlightCodeLine(line, codeLang));
      continue;
    }

    // Headings
    const hMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const title = formatInlineMarkdown(hMatch[2]);
      if (level === 1) {
        out.push("");
        out.push(ansi.unoRed("▌ ") + ansi.bold(ansi.white(title)));
      } else if (level === 2) {
        out.push("");
        out.push(ansi.unoOrange("▸ ") + ansi.bold(ansi.white(title)));
      } else {
        out.push(ansi.bold(ansi.cyan(`  ${title}`)));
      }
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push("  " + hr("─", Math.min(68, termWidth() - 4)));
      continue;
    }

    // Blockquote
    if (line.startsWith(">")) {
      const inner = line.replace(/^>\s?/, "");
      out.push(ansi.unoRedSoft("  ▎ ") + ansi.italic(ansi.gray(formatInlineMarkdown(inner))));
      continue;
    }

    // Bullet list
    const bulletMatch = line.match(/^(\s*)([-*+])\s+(.*)$/);
    if (bulletMatch) {
      const indent = " ".repeat(Math.min(8, bulletMatch[1].length));
      out.push(`  ${indent}${ansi.unoOrange("•")} ${formatInlineMarkdown(bulletMatch[3])}`);
      continue;
    }

    // Numbered list
    const numMatch = line.match(/^(\s*)(\d+\.)\s+(.*)$/);
    if (numMatch) {
      const indent = " ".repeat(Math.min(8, numMatch[1].length));
      out.push(`  ${indent}${ansi.cyan(numMatch[2])} ${formatInlineMarkdown(numMatch[3])}`);
      continue;
    }

    out.push(line.length ? `  ${formatInlineMarkdown(line)}` : "");
  }

  if (inCode) {
    const barWidth = Math.max(20, Math.min(72, termWidth() - 6));
    out.push(ansi.dark(`  └${"─".repeat(barWidth - 1)}`));
  }

  return out.join("\n");
}

function highlightCodeLine(line: string, lang: string): string {
  const l = lang.toLowerCase();
  if (l === "diff" || l === "patch") {
    if (line.startsWith("+")) return ansi.green(line);
    if (line.startsWith("-")) return ansi.red(line);
    if (line.startsWith("@@")) return ansi.cyan(line);
  }
  // Light keyword + comment + string tinting without corrupting content
  const trimmed = line.trimStart();
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("--")
  ) {
    return ansi.muted(line);
  }
  return ansi.fg(228, 228, 231, line);
}

export function renderSimpleDiff(
  filePath: string,
  oldContent: string,
  newContent: string,
  maxLines = 40
): string {
  const oldLines = oldContent.replace(/\r\n/g, "\n").split("\n");
  const newLines = newContent.replace(/\r\n/g, "\n").split("\n");

  // Compute compact LCS-based line diff when reasonably sized, else prefix/suffix diff
  const diffLines: string[] = [];
  if (oldLines.length * newLines.length <= 250_000) {
    // Trim common prefix & suffix first
    let start = 0;
    while (
      start < oldLines.length &&
      start < newLines.length &&
      oldLines[start] === newLines[start]
    ) {
      start++;
    }
    let oldEnd = oldLines.length - 1;
    let newEnd = newLines.length - 1;
    while (
      oldEnd >= start &&
      newEnd >= start &&
      oldLines[oldEnd] === newLines[newEnd]
    ) {
      oldEnd--;
      newEnd--;
    }

    const contextBefore = Math.max(0, start - 2);
    for (let i = contextBefore; i < start; i++) {
      diffLines.push(ansi.muted(`    ${String(i + 1).padStart(4)}   ${oldLines[i]}`));
    }
    for (let i = start; i <= oldEnd; i++) {
      diffLines.push(ansi.red(`  - ${String(i + 1).padStart(4)} │ ${oldLines[i]}`));
    }
    for (let i = start; i <= newEnd; i++) {
      diffLines.push(ansi.green(`  + ${String(i + 1).padStart(4)} │ ${newLines[i]}`));
    }
    const afterEnd = Math.min(newLines.length - 1, newEnd + 2);
    for (let i = newEnd + 1; i <= afterEnd; i++) {
      diffLines.push(ansi.muted(`    ${String(i + 1).padStart(4)}   ${newLines[i]}`));
    }
  } else {
    diffLines.push(
      ansi.muted(`  (file changed: ${oldLines.length} lines → ${newLines.length} lines)`)
    );
  }

  const header = ansi.bold(ansi.white(`  Diff: `)) + ansi.cyan(filePath);
  if (diffLines.length === 0) {
    return `${header}\n${ansi.muted("  (no line changes)")}`;
  }
  const clipped =
    diffLines.length > maxLines
      ? [
          ...diffLines.slice(0, maxLines),
          ansi.muted(`  … (${diffLines.length - maxLines} more diff lines omitted)`),
        ]
      : diffLines;
  return `${header}\n${clipped.join("\n")}`;
}
