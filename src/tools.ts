import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { renderSimpleDiff } from "./ansi.js";
import type { ToolDefinition, ToolResult, UndoEntry } from "./types.js";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "out",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "target",
]);

export const CODING_TOOLS: ToolDefinition[] = [
  {
    name: "read_file",
    description:
      "Read a text file from the workspace with line numbers. Always inspect relevant sections before editing.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative or absolute path to the file.",
        },
        start_line: {
          type: "integer",
          description: "Optional 1-based start line.",
        },
        end_line: {
          type: "integer",
          description: "Optional 1-based end line (inclusive).",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description:
      "Create a new file or overwrite an existing file completely. Parent directories are created automatically.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to write.",
        },
        content: {
          type: "string",
          description: "Complete file contents.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace an exact string block in an existing file. Prefer this over write_file for targeted edits.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the file to edit.",
        },
        old_string: {
          type: "string",
          description: "Exact existing text to replace (must match uniquely unless replace_all is true).",
        },
        new_string: {
          type: "string",
          description: "Replacement text.",
        },
        replace_all: {
          type: "boolean",
          description: "Replace all occurrences if true (default false).",
        },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "delete_file",
    description: "Delete a file from disk (supports /undo recovery).",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the file to remove.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "list_dir",
    description: "List entries in a directory with types and file sizes.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory path (defaults to current working directory).",
        },
      },
    },
  },
  {
    name: "search_files",
    description:
      "Recursively find files matching a substring or glob pattern (ignores node_modules, .git, dist, etc.).",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Glob like *.ts, **/*.tsx, or filename substring.",
        },
        path: {
          type: "string",
          description: "Base directory (default cwd).",
        },
        max_results: {
          type: "integer",
          description: "Maximum matches to return (default 100).",
        },
      },
      required: ["pattern"],
    },
  },
  {
    name: "grep_search",
    description:
      "Search file contents using a regex or plain text query, returning matching file:line snippets.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Regex or substring to search for.",
        },
        path: {
          type: "string",
          description: "Directory or file to search (default cwd).",
        },
        case_sensitive: {
          type: "boolean",
          description: "Case sensitive search (default false).",
        },
        max_results: {
          type: "integer",
          description: "Maximum matching lines (default 60).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "run_command",
    description:
      "Execute a shell command in the workspace (PowerShell on Windows, sh on Unix) and return exit code, stdout, and stderr.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Command to execute.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory (defaults to workspace root).",
        },
        timeout_ms: {
          type: "integer",
          description: "Timeout in milliseconds (default 60000, max 300000).",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "web_fetch",
    description:
      "Fetch a URL over HTTP/HTTPS and return readable text (HTML stripped) or raw JSON.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "HTTP or HTTPS URL to fetch.",
        },
      },
      required: ["url"],
    },
  },
];

export function resolveWorkspacePath(cwd: string, target: string): string {
  if (path.isAbsolute(target)) return path.normalize(target);
  return path.resolve(cwd, target);
}

export function previewToolAction(
  name: string,
  args: Record<string, unknown>,
  cwd: string
): string {
  if (name === "run_command") {
    return `Command: ${String(args.command ?? "")}`;
  }
  if (name === "delete_file") {
    return `Delete: ${resolveWorkspacePath(cwd, String(args.path ?? ""))}`;
  }
  if (name === "write_file") {
    const abs = resolveWorkspacePath(cwd, String(args.path ?? ""));
    const oldContent = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
    return renderSimpleDiff(abs, oldContent, String(args.content ?? ""), 28);
  }
  if (name === "edit_file") {
    const abs = resolveWorkspacePath(cwd, String(args.path ?? ""));
    if (!fs.existsSync(abs)) {
      return `Edit missing file: ${abs}`;
    }
    const oldContent = fs.readFileSync(abs, "utf8");
    const oldStr = String(args.old_string ?? "");
    const newStr = String(args.new_string ?? "");
    const replaceAll = Boolean(args.replace_all);
    const next = replaceAll
      ? oldContent.split(oldStr).join(newStr)
      : oldContent.replace(oldStr, newStr);
    return renderSimpleDiff(abs, oldContent, next, 28);
  }
  return `${name}(${JSON.stringify(args)})`;
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/\\\\]*")
    .replace(/\?/g, ".")
    .replace(/\u0000/g, ".*");
  return new RegExp(escaped, "i");
}

function walkFiles(
  root: string,
  limit = 2500
): string[] {
  const results: string[] = [];
  const stack = [root];
  while (stack.length > 0 && results.length < limit) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (results.length >= limit) break;
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) {
          stack.push(path.join(dir, ent.name));
        }
      } else if (ent.isFile()) {
        results.push(path.join(dir, ent.name));
      }
    }
  }
  return results;
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  undoStack: UndoEntry[]
): Promise<ToolResult> {
  try {
    switch (name) {
      case "read_file": {
        const abs = resolveWorkspacePath(cwd, String(args.path ?? ""));
        if (!fs.existsSync(abs)) {
          return { output: `Error: File not found: ${abs}`, isError: true };
        }
        const stat = fs.statSync(abs);
        if (stat.isDirectory()) {
          return {
            output: `Error: Path is a directory, use list_dir: ${abs}`,
            isError: true,
          };
        }
        if (stat.size > 1_500_000) {
          return {
            output: `Error: File is ${(stat.size / 1_000_000).toFixed(2)}MB. Pass start_line/end_line or use grep_search.`,
            isError: true,
          };
        }
        const raw = fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
        const lines = raw.split("\n");
        const start = Math.max(1, Number(args.start_line ?? 1));
        const end = Math.min(
          lines.length,
          Number(args.end_line ?? start + 399)
        );
        const numbered = lines
          .slice(start - 1, end)
          .map((l, idx) => `${String(start + idx).padStart(4)} | ${l}`)
          .join("\n");
        const truncatedNote =
          end < lines.length
            ? `\n... (${lines.length - end} more lines; pass start_line=${end + 1} to continue)`
            : "";
        return {
          output: `File: ${abs} (${lines.length} lines)\n${numbered}${truncatedNote}`,
          summary: `read ${path.relative(cwd, abs) || abs} (${start}-${end})`,
        };
      }

      case "write_file": {
        const abs = resolveWorkspacePath(cwd, String(args.path ?? ""));
        const content = String(args.content ?? "");
        const existed = fs.existsSync(abs);
        const previousContent = existed ? fs.readFileSync(abs, "utf8") : null;
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
        undoStack.push({
          filePath: abs,
          existed,
          previousContent,
          timestamp: new Date().toISOString(),
          tool: "write_file",
        });
        const lineCount = content.split(/\r?\n/).length;
        return {
          output: `${existed ? "Updated" : "Created"} ${abs} (${lineCount} lines)`,
          summary: `${existed ? "wrote" : "created"} ${path.relative(cwd, abs) || abs} (${lineCount}L)`,
        };
      }

      case "edit_file": {
        const abs = resolveWorkspacePath(cwd, String(args.path ?? ""));
        if (!fs.existsSync(abs)) {
          return { output: `Error: File not found: ${abs}`, isError: true };
        }
        const raw = fs.readFileSync(abs, "utf8");
        const oldStr = String(args.old_string ?? "");
        const newStr = String(args.new_string ?? "");
        const replaceAll = Boolean(args.replace_all);

        if (!oldStr) {
          return { output: "Error: old_string cannot be empty.", isError: true };
        }
        const occurrences = raw.split(oldStr).length - 1;
        if (occurrences === 0) {
          return {
            output: `Error: old_string not found in ${abs}. Read the file to verify exact whitespace/indentation.`,
            isError: true,
          };
        }
        if (occurrences > 1 && !replaceAll) {
          return {
            output: `Error: old_string matched ${occurrences} times in ${abs}. Provide more context or set replace_all: true.`,
            isError: true,
          };
        }

        const updated = replaceAll
          ? raw.split(oldStr).join(newStr)
          : raw.replace(oldStr, newStr);
        fs.writeFileSync(abs, updated, "utf8");
        undoStack.push({
          filePath: abs,
          existed: true,
          previousContent: raw,
          timestamp: new Date().toISOString(),
          tool: "edit_file",
        });
        return {
          output: `Edited ${abs} (${replaceAll ? occurrences : 1} replacement${occurrences > 1 && replaceAll ? "s" : ""})`,
          summary: `edited ${path.relative(cwd, abs) || abs}`,
        };
      }

      case "delete_file": {
        const abs = resolveWorkspacePath(cwd, String(args.path ?? ""));
        if (!fs.existsSync(abs)) {
          return { output: `Error: File not found: ${abs}`, isError: true };
        }
        const previousContent = fs.readFileSync(abs, "utf8");
        fs.unlinkSync(abs);
        undoStack.push({
          filePath: abs,
          existed: true,
          previousContent,
          timestamp: new Date().toISOString(),
          tool: "delete_file",
        });
        return {
          output: `Deleted ${abs}`,
          summary: `deleted ${path.relative(cwd, abs) || abs}`,
        };
      }

      case "list_dir": {
        const abs = resolveWorkspacePath(cwd, String(args.path ?? "."));
        if (!fs.existsSync(abs)) {
          return { output: `Error: Directory not found: ${abs}`, isError: true };
        }
        const entries = fs
          .readdirSync(abs, { withFileTypes: true })
          .sort((a, b) => {
            if (a.isDirectory() !== b.isDirectory()) {
              return a.isDirectory() ? -1 : 1;
            }
            return a.name.localeCompare(b.name);
          });
        const lines = entries.slice(0, 200).map((e) => {
          if (e.isDirectory()) return `[DIR]  ${e.name}/`;
          try {
            const sz = fs.statSync(path.join(abs, e.name)).size;
            return `[FILE] ${e.name} (${sz} B)`;
          } catch {
            return `[FILE] ${e.name}`;
          }
        });
        const extra =
          entries.length > 200
            ? `\n... (${entries.length - 200} more entries)`
            : "";
        return {
          output: `Directory: ${abs}\n${lines.join("\n")}${extra}`,
          summary: `listed ${entries.length} items in ${path.relative(cwd, abs) || "."}`,
        };
      }

      case "search_files": {
        const base = resolveWorkspacePath(cwd, String(args.path ?? "."));
        const pattern = String(args.pattern ?? "*");
        const maxResults = Math.min(300, Number(args.max_results ?? 100));
        const files = walkFiles(base, 4000);
        const regex = globToRegex(pattern);
        const isSimpleSubstr = !/[*?]/.test(pattern);
        const matches: string[] = [];
        for (const f of files) {
          const rel = path.relative(base, f).replace(/\\/g, "/");
          if (
            isSimpleSubstr
              ? rel.toLowerCase().includes(pattern.toLowerCase())
              : regex.test(rel) || regex.test(path.basename(f))
          ) {
            matches.push(rel);
            if (matches.length >= maxResults) break;
          }
        }
        return {
          output:
            matches.length > 0
              ? matches.join("\n")
              : `No files matched "${pattern}" in ${base}`,
          summary: `found ${matches.length} files matching "${pattern}"`,
        };
      }

      case "grep_search": {
        const target = resolveWorkspacePath(cwd, String(args.path ?? "."));
        const query = String(args.query ?? "");
        const caseSensitive = Boolean(args.case_sensitive);
        const maxResults = Math.min(150, Number(args.max_results ?? 60));
        if (!query) {
          return { output: "Error: query is required.", isError: true };
        }
        let regex: RegExp;
        try {
          regex = new RegExp(query, caseSensitive ? "" : "i");
        } catch {
          const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          regex = new RegExp(escaped, caseSensitive ? "" : "i");
        }

        const files = fs.existsSync(target) && fs.statSync(target).isFile()
          ? [target]
          : walkFiles(target, 3000);
        const hits: string[] = [];

        for (const file of files) {
          if (hits.length >= maxResults) break;
          let stat: fs.Stats;
          try {
            stat = fs.statSync(file);
          } catch {
            continue;
          }
          if (stat.size > 512_000) continue;
          let text: string;
          try {
            text = fs.readFileSync(file, "utf8");
          } catch {
            continue;
          }
          if (text.includes("\u0000")) continue; // skip binary
          const lines = text.split(/\r?\n/);
          const rel = path.relative(cwd, file).replace(/\\/g, "/");
          for (let i = 0; i < lines.length; i++) {
            if (regex.test(lines[i])) {
              hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 220)}`);
              if (hits.length >= maxResults) break;
            }
          }
        }
        return {
          output:
            hits.length > 0 ? hits.join("\n") : `No matches for "${query}".`,
          summary: `grep "${query}" → ${hits.length} hits`,
        };
      }

      case "run_command": {
        const command = String(args.command ?? "");
        if (!command.trim()) {
          return { output: "Error: command is empty.", isError: true };
        }
        const workDir = args.cwd
          ? resolveWorkspacePath(cwd, String(args.cwd))
          : cwd;
        const timeoutMs = Math.min(
          300_000,
          Math.max(1000, Number(args.timeout_ms ?? 60_000))
        );

        const result = await runShell(command, workDir, timeoutMs);
        const combined = [
          `Exit code: ${result.code}`,
          result.stdout ? `STDOUT:\n${result.stdout}` : "",
          result.stderr ? `STDERR:\n${result.stderr}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        const clipped =
          combined.length > 18_000
            ? combined.slice(0, 18_000) + "\n... (output truncated)"
            : combined;
        return {
          output: clipped,
          isError: result.code !== 0,
          summary: `exit ${result.code}`,
        };
      }

      case "web_fetch": {
        const url = String(args.url ?? "");
        if (!/^https?:\/\//i.test(url)) {
          return {
            output: "Error: URL must start with http:// or https://",
            isError: true,
          };
        }
        const res = await fetch(url, {
          headers: { "User-Agent": "UnoCode-CLI/1.0" },
          signal: AbortSignal.timeout(15000),
        });
        const ct = res.headers.get("content-type") || "";
        const raw = await res.text();
        let text = raw;
        if (ct.includes("html") || /<!doctype html|<html/i.test(raw.slice(0, 200))) {
          text = raw
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim();
        }
        return {
          output:
            `HTTP ${res.status} (${url})\n\n` +
            (text.length > 16000 ? text.slice(0, 16000) + "\n... (truncated)" : text),
          summary: `fetched ${url} (${res.status})`,
        };
      }

      default:
        return { output: `Error: Unknown tool "${name}"`, isError: true };
    }
  } catch (err) {
    return {
      output: `Tool error (${name}): ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  }
}

function runShell(
  command: string,
  cwd: string,
  timeoutMs: number
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const shell = isWin ? "powershell.exe" : "/bin/sh";
    const shellArgs = isWin
      ? ["-NoProfile", "-Command", command]
      : ["-c", command];

    const child = spawn(shell, shellArgs, {
      cwd,
      windowsHide: true,
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        stderr += `\n[Command timed out after ${timeoutMs}ms]`;
      }
      resolve({
        code: code ?? (timedOut ? 124 : 1),
        stdout: stdout.trimEnd(),
        stderr: stderr.trimEnd(),
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: err.message });
    });
  });
}

export function undoLastChange(undoStack: UndoEntry[]): string {
  const entry = undoStack.pop();
  if (!entry) {
    return "Nothing to undo in this session.";
  }
  if (!entry.existed) {
    if (fs.existsSync(entry.filePath)) {
      fs.unlinkSync(entry.filePath);
    }
    return `Reverted ${entry.tool}: removed newly created ${entry.filePath}`;
  }
  fs.mkdirSync(path.dirname(entry.filePath), { recursive: true });
  fs.writeFileSync(entry.filePath, entry.previousContent ?? "", "utf8");
  return `Reverted ${entry.tool}: restored ${entry.filePath}`;
}
