export type ReasoningLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "custom";

export type ThinkingDisplay = "stream" | "collapse" | "hide";

export type ProtocolMode =
  | "auto"
  | "openai"
  | "openai-response"
  | "anthropic"
  | "gemini";

export type AgentMode = "ask" | "auto" | "plan";

export interface UnoCodeConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  reasoning?: ReasoningLevel;
  reasoningBudget?: number;
  thinkingDisplay?: ThinkingDisplay;
  protocol?: ProtocolMode;
  mode?: AgentMode;
  alwaysAllowedTools?: string[];
  recentModels?: string[];
}

export interface ModelInfo {
  id: string;
  vendor: string;
  type: string;
  tags: string[];
  isFree: boolean;
  online: boolean;
  inputPrice: number | null;
  outputPrice: number | null;
  contextLength: number;
  maxOutputTokens: number;
  supportedEndpoints: string[];
  supportsReasoning: boolean;
  supportsTools: boolean;
  supportsVision: boolean;
  uptime24h: number | null;
  avgLatencyMs: number | null;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
  thoughtSignature?: string;
}

export interface ThinkingBlock {
  text: string;
  signature?: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  thinkingBlocks?: ThinkingBlock[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface UsageStats {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface SessionData {
  id: string;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  model: string;
  reasoning: ReasoningLevel;
  reasoningBudget: number;
  protocol: ProtocolMode;
  messages: ChatMessage[];
  usage: UsageStats;
}

export interface ToolDefinition {
  name: string;
  description: string;
  readOnly: boolean;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ToolResult {
  output: string;
  isError?: boolean;
  summary?: string;
}

export interface UndoEntry {
  filePath: string;
  existed: boolean;
  previousContent: string | null;
  timestamp: string;
  tool: string;
}
