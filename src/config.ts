import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import type { SessionData, UnoCodeConfig } from "./types.js";

export const DEFAULT_BASE_URL = "https://api.unorouter.com";

export function getConfigDir(): string {
  return path.join(os.homedir(), ".unocode");
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), "config.json");
}

export function getSessionsDir(): string {
  return path.join(getConfigDir(), "sessions");
}

export function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function loadConfig(): UnoCodeConfig {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) {
    return {
      baseUrl: DEFAULT_BASE_URL,
      reasoning: "medium",
      reasoningBudget: 10240,
      thinkingDisplay: "stream",
      protocol: "auto",
      mode: "ask",
      alwaysAllowedTools: [],
      recentModels: [],
    };
  }
  try {
    const raw = fs.readFileSync(cfgPath, "utf8");
    const parsed = JSON.parse(raw) as UnoCodeConfig;
    return {
      baseUrl: DEFAULT_BASE_URL,
      reasoning: "medium",
      reasoningBudget: 10240,
      thinkingDisplay: "stream",
      protocol: "auto",
      mode: "ask",
      alwaysAllowedTools: [],
      recentModels: [],
      ...parsed,
    };
  } catch {
    return {
      baseUrl: DEFAULT_BASE_URL,
      reasoning: "medium",
      reasoningBudget: 10240,
      thinkingDisplay: "stream",
      protocol: "auto",
      mode: "ask",
    };
  }
}

export function saveConfig(config: UnoCodeConfig): void {
  const dir = getConfigDir();
  ensureDir(dir);
  const cfgPath = getConfigPath();
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function resolveApiKey(
  config: UnoCodeConfig,
  cliApiKey?: string
): string | undefined {
  return (
    cliApiKey?.trim() ||
    process.env.UNOROUTER_API_KEY?.trim() ||
    config.apiKey?.trim() ||
    undefined
  );
}

export function maskApiKey(key?: string): string {
  if (!key) return "(not set)";
  if (key.length <= 10) return "***";
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

export function createSessionId(): string {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace("T", "_")
    .slice(0, 15);
  const rand = crypto.randomBytes(2).toString("hex");
  return `${stamp}_${rand}`;
}

export function saveSession(session: SessionData): void {
  const dir = getSessionsDir();
  ensureDir(dir);
  const filePath = path.join(dir, `${session.id}.json`);
  fs.writeFileSync(filePath, JSON.stringify(session, null, 2), "utf8");
}

export function listSessions(limit = 20): SessionData[] {
  const dir = getSessionsDir();
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .slice(0, limit);
  const sessions: SessionData[] = [];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(dir, file), "utf8");
      sessions.push(JSON.parse(raw) as SessionData);
    } catch {
      // ignore corrupted session file
    }
  }
  return sessions;
}

export function loadSession(id: string): SessionData | null {
  const filePath = path.join(getSessionsDir(), `${id}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as SessionData;
  } catch {
    return null;
  }
}
