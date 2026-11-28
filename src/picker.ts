import readline from "node:readline";
import { ansi, formatTokens, padRight, termWidth, truncate } from "./ansi.js";
import type { ModelInfo } from "./types.js";

function setupRawKeypress(): { cleanup: () => void } {
  readline.emitKeypressEvents(process.stdin);
  const wasRaw = process.stdin.isTTY ? process.stdin.isRaw : false;
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();
  return {
    cleanup: () => {
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(Boolean(wasRaw));
      }
    },
  };
}

export async function promptMaskedInput(label: string): Promise<string> {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      rl.question(label, (ans) => {
        rl.close();
        resolve(ans.trim());
      });
      return;
    }

    process.stdout.write(label);
    const { cleanup } = setupRawKeypress();
    let value = "";

    const onData = (buf: Buffer) => {
      const s = buf.toString("utf8");
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.off("data", onData);
          cleanup();
          process.stdout.write("\n");
          resolve(value.trim());
          return;
        }
        if (ch === "\u0003") {
          // Ctrl+C
          process.stdin.off("data", onData);
          cleanup();
          process.stdout.write("\n");
          resolve("");
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
          continue;
        }
        if (ch >= " ") {
          value += ch;
          process.stdout.write(ansi.muted("•"));
        }
      }
    };

    process.stdin.on("data", onData);
  });
}

export interface OptionItem<T extends string> {
  value: T;
  label: string;
  description: string;
  badge?: string;
}

export async function pickOptionInteractive<T extends string>(
  title: string,
  options: OptionItem<T>[],
  currentValue?: T
): Promise<T | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return currentValue ?? options[0]?.value ?? null;
  }

  return new Promise((resolve) => {
    const { cleanup } = setupRawKeypress();
    let idx = Math.max(
      0,
      options.findIndex((o) => o.value === currentValue)
    );
    let renderedLines = 0;

    const clearRendered = () => {
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A\x1b[0J`);
      }
    };

    const render = () => {
      clearRendered();
      const lines: string[] = [];
      lines.push(
        ansi.unoRed("  ▌ ") +
          ansi.bold(ansi.white(title)) +
          ansi.muted("  (↑/↓ move · Enter select · Esc cancel)")
      );
      for (let i = 0; i < options.length; i++) {
        const opt = options[i];
        const selected = i === idx;
        const active = opt.value === currentValue;
        const pointer = selected ? ansi.unoRed("  ❯ ") : "    ";
        const label = selected
          ? ansi.bold(ansi.white(opt.label))
          : ansi.gray(opt.label);
        const curMark = active ? ansi.green(" [active]") : "";
        const badge = opt.badge ? ` ${opt.badge}` : "";
        lines.push(
          `${pointer}${padRight(label + curMark + badge, 34)} ${ansi.muted(opt.description)}`
        );
      }
      const text = lines.join("\n") + "\n";
      renderedLines = lines.length;
      process.stdout.write(text);
    };

    const onKeypress = (_str: string, key: readline.Key) => {
      if (!key) return;
      if (key.name === "up" || key.name === "k") {
        idx = (idx - 1 + options.length) % options.length;
        render();
      } else if (key.name === "down" || key.name === "j") {
        idx = (idx + 1) % options.length;
        render();
      } else if (key.name === "return") {
        process.stdin.off("keypress", onKeypress);
        cleanup();
        clearRendered();
        resolve(options[idx].value);
      } else if (key.name === "escape" || (key.ctrl && key.name === "c")) {
        process.stdin.off("keypress", onKeypress);
        cleanup();
        clearRendered();
        resolve(null);
      }
    };

    render();
    process.stdin.on("keypress", onKeypress);
  });
}

type ModelFilterTab = "all" | "free" | "reasoning" | "tools" | "vision" | "recent";
const TABS: Array<{ id: ModelFilterTab; label: string }> = [
  { id: "all", label: "All" },
  { id: "free", label: "Free" },
  { id: "reasoning", label: "Reasoning" },
  { id: "tools", label: "Tools" },
  { id: "vision", label: "Vision" },
  { id: "recent", label: "Recent" },
];

export async function pickModelInteractive(
  models: ModelInfo[],
  currentModelId: string,
  recentIds: string[],
  initialQuery = ""
): Promise<ModelInfo | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return null;
  }

  return new Promise((resolve) => {
    const { cleanup } = setupRawKeypress();
    let query = initialQuery;
    let tabIdx = 0;
    let cursor = 0;
    let renderedLines = 0;

    const getFiltered = (): ModelInfo[] => {
      const tab = TABS[tabIdx].id;
      const q = query.trim().toLowerCase();
      return models.filter((m) => {
        if (tab === "free" && !m.isFree) return false;
        if (tab === "reasoning" && !m.supportsReasoning) return false;
        if (tab === "tools" && !m.supportsTools) return false;
        if (tab === "vision" && !m.supportsVision) return false;
        if (tab === "recent" && !recentIds.includes(m.id)) return false;
        if (!q) return true;
        return (
          m.id.toLowerCase().includes(q) ||
          m.vendor.toLowerCase().includes(q) ||
          m.tags.some((t) => t.toLowerCase().includes(q))
        );
      });
    };

    const clearRendered = () => {
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A\x1b[0J`);
      }
    };

    const render = () => {
      clearRendered();
      const w = termWidth();
      const filtered = getFiltered();
      if (cursor >= filtered.length) cursor = Math.max(0, filtered.length - 1);

      const pageSize = 14;
      const half = Math.floor(pageSize / 2);
      const start = Math.max(
        0,
        Math.min(Math.max(0, filtered.length - pageSize), cursor - half)
      );
      const slice = filtered.slice(start, start + pageSize);

      const tabsLine = TABS.map((t, i) =>
        i === tabIdx
          ? ansi.bg(255, 42, 12, ansi.bold(ansi.white(` ${t.label} `)))
          : ansi.muted(` ${t.label} `)
      ).join(" ");

      const lines: string[] = [];
      lines.push(
        ansi.unoRed("  ▌ ") +
          ansi.bold(ansi.white("UnoRouter Model Catalog")) +
          ansi.muted(`  (${filtered.length}/${models.length} models)`)
      );
      lines.push(`  ${tabsLine}`);
      lines.push(
        `  ${ansi.muted("Search:")} ${ansi.white(query)}${ansi.unoRed("▏")}  ${ansi.muted("(Tab switch filter · ↑/↓ move · Enter select · Esc cancel)")}`
      );
      lines.push(ansi.dark("  " + "─".repeat(Math.min(100, w - 4))));

      if (slice.length === 0) {
        lines.push(ansi.muted("    No models match your filter."));
      } else {
        for (let i = 0; i < slice.length; i++) {
          const m = slice[i];
          const realIdx = start + i;
          const isSel = realIdx === cursor;
          const isActive = m.id === currentModelId;
          const ptr = isSel ? ansi.unoRed("  ❯ ") : "    ";

          const badges = [
            m.supportsReasoning ? ansi.purple("R") : ansi.dark("·"),
            m.supportsTools ? ansi.cyan("T") : ansi.dark("·"),
            m.supportsVision ? ansi.amber("V") : ansi.dark("·"),
          ].join("");

          const price = m.isFree
            ? ansi.green("FREE      ")
            : m.inputPrice !== null && m.outputPrice !== null
              ? ansi.yellow(
                  `$${m.inputPrice.toFixed(2)}/$${m.outputPrice.toFixed(2)}`.padEnd(10)
                )
              : ansi.muted("paid      ");

          const ctx = ansi.gray(formatTokens(m.contextLength).padStart(5));
          const statusDot = m.online ? ansi.green("●") : ansi.red("○");
          const idDisplay = isSel
            ? ansi.bold(ansi.white(truncate(m.id, 34)))
            : isActive
              ? ansi.green(truncate(m.id, 34))
              : ansi.white(truncate(m.id, 34));

          const vendor = ansi.muted(truncate(m.vendor, 12));
          const activeTag = isActive ? ansi.green(" ★") : "";

          lines.push(
            `${ptr}${statusDot} ${padRight(idDisplay + activeTag, 38)} ${padRight(vendor, 13)} ${ctx}  ${badges}  ${price}`
          );
        }
      }

      lines.push(ansi.dark("  " + "─".repeat(Math.min(100, w - 4))));
      lines.push(
        ansi.muted(
          "  Legend: [R] Reasoning  [T] Tool Calling  [V] Vision  ·  Prices per 1M tokens (in/out)"
        )
      );

      renderedLines = lines.length;
      process.stdout.write(lines.join("\n") + "\n");
    };

    const onKeypress = (str: string, key: readline.Key) => {
      if (!key) return;
      const filtered = getFiltered();

      if (key.name === "tab") {
        tabIdx = key.shift
          ? (tabIdx - 1 + TABS.length) % TABS.length
          : (tabIdx + 1) % TABS.length;
        cursor = 0;
        render();
        return;
      }
      if (key.name === "up") {
        if (filtered.length > 0) {
          cursor = (cursor - 1 + filtered.length) % filtered.length;
        }
        render();
        return;
      }
      if (key.name === "down") {
        if (filtered.length > 0) {
          cursor = (cursor + 1) % filtered.length;
        }
        render();
        return;
      }
      if (key.name === "pageup") {
        cursor = Math.max(0, cursor - 10);
        render();
        return;
      }
      if (key.name === "pagedown") {
        cursor = Math.min(Math.max(0, filtered.length - 1), cursor + 10);
        render();
        return;
      }
      if (key.name === "return") {
        const picked = filtered[cursor] ?? null;
        process.stdin.off("keypress", onKeypress);
        cleanup();
        clearRendered();
        resolve(picked);
        return;
      }
      if (key.name === "escape" || (key.ctrl && key.name === "c")) {
        process.stdin.off("keypress", onKeypress);
        cleanup();
        clearRendered();
        resolve(null);
        return;
      }
      if (key.name === "backspace") {
        if (query.length > 0) {
          query = query.slice(0, -1);
          cursor = 0;
          render();
        }
        return;
      }
      if (str && !key.ctrl && !key.meta && str >= " ") {
        query += str;
        cursor = 0;
        render();
      }
    };

    render();
    process.stdin.on("keypress", onKeypress);
  });
}
