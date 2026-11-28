import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import type { AgentMode } from "./types.js";

function getGitSummary(cwd: string): string {
  try {
    const branch = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    })
      .toString()
      .trim();
    const status = execSync("git status --short", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    })
      .toString()
      .trim()
      .split(/\r?\n/)
      .slice(0, 20)
      .join("\n");
    return `Git branch: ${branch}\nGit status:\n${status || "(clean)"}`;
  } catch {
    return "Git: not a git repository (or git unavailable)";
  }
}

function getWorkspaceOverview(cwd: string): string {
  try {
    const entries = fs
      .readdirSync(cwd, { withFileTypes: true })
      .slice(0, 50)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    return entries.join(", ");
  } catch {
    return "";
  }
}

function loadProjectInstructions(cwd: string): string {
  const candidates = ["UNOCODE.md", "AGENTS.md", "CLAUDE.md"];
  const found: string[] = [];
  for (const name of candidates) {
    const p = path.join(cwd, name);
    if (fs.existsSync(p)) {
      try {
        const content = fs.readFileSync(p, "utf8").slice(0, 8000);
        found.push(`### ${name}\n${content}`);
      } catch {
        // ignore
      }
    }
  }
  return found.join("\n\n");
}

export function buildSystemPrompt(cwd: string, mode: AgentMode): string {
  const osInfo = `${process.platform} (${process.arch}), Node ${process.version}`;
  const shell = process.platform === "win32" ? "PowerShell" : "/bin/sh";
  const gitSummary = getGitSummary(cwd);
  const files = getWorkspaceOverview(cwd);
  const projectDocs = loadProjectInstructions(cwd);

  const modeNote =
    mode === "plan"
      ? "CURRENT MODE: PLAN (READ-ONLY). You only have read/search tools. Do NOT attempt to modify files; analyze the codebase and present a clear, actionable implementation plan."
      : `CURRENT MODE: ${mode.toUpperCase()}. You can read, search, write, edit, delete files, and run commands.`;

  return [
    `You are UnoCode, a terminal-based agentic coding assistant running on UnoRouter.`,
    ``,
    `Environment:`,
    `- Working directory: ${cwd}`,
    `- OS: ${osInfo}`,
    `- Shell: ${shell}`,
    `- ${gitSummary}`,
    files ? `- Top-level entries: ${files}` : "",
    ``,
    modeNote,
    ``,
    `Coding guidelines:`,
    `- Inspect existing files with read_file, search_files, or grep_search before making changes.`,
    `- Prefer edit_file for surgical edits to existing files; use write_file for new files or full rewrites.`,
    `- After code edits, run relevant tests/typechecks/builds via run_command when appropriate to verify correctness.`,
    `- Never invent file paths, symbols, or command outputs you did not observe.`,
    `- Keep explanations concise and directly grounded in the code you read or wrote.`,
    projectDocs ? `\nProject instructions found in workspace:\n${projectDocs}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function expandAtMentions(
  input: string,
  cwd: string
): { prompt: string; attachedFiles: string[] } {
  const attachedFiles: string[] = [];
  const regex = /(^|\s)@([^\s]+)/g;
  const blocks: string[] = [];

  const cleaned = input.replace(regex, (full, prefix, token: string) => {
    const abs = path.isAbsolute(token) ? token : path.resolve(cwd, token);
    if (!fs.existsSync(abs)) return full;
    try {
      const stat = fs.statSync(abs);
      if (stat.isFile() && stat.size <= 200_000) {
        const content = fs.readFileSync(abs, "utf8");
        attachedFiles.push(token);
        blocks.push(
          `<attached_file path="${token}">\n${content}\n</attached_file>`
        );
        return `${prefix}@${token}`;
      }
    } catch {
      // ignore
    }
    return full;
  });

  if (blocks.length === 0) {
    return { prompt: input, attachedFiles };
  }
  return {
    prompt: `${cleaned}\n\n${blocks.join("\n\n")}`,
    attachedFiles,
  };
}
