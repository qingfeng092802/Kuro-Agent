export interface ClaudeStreamMessage {
  type: "system" | "assistant" | "result";
  subtype?: string;
  session_id?: string;
  model?: string;
  message?: {
    id: string;
    role: string;
    content: ContentBlock[];
    usage?: RawTokenUsage;
  };
  result?: string;
  is_partial?: boolean;
  usage?: RawTokenUsage;
  cost_usd?: number;
  duration_ms?: number;
  num_turns?: number;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock;

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

export interface RawTokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

export interface ClaudeProcessOptions {
  prompt: string;
  projectPath: string;
  sessionId?: string;
  model?: string;
  effort?: "low" | "medium" | "high";
  maxBudget?: number;
  allowedTools?: string[];
  apiKey?: string;
}

// ─── Client-specific types ───────────────────────────────────

export type ModelId = "opus" | "sonnet" | "haiku";
export type EffortLevel = "low" | "medium" | "high";

export const MODEL_LABELS: Record<ModelId, string> = {
  opus: "Kuro Pro",
  sonnet: "Kuro Air",
  haiku: "Kuro Mini",
};

export interface ToolCall {
  id: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  result?: string;
  isError?: boolean;
  status: "pending" | "running" | "done" | "error" | "awaiting_permission";
  /** HIL permission request ID (present when status === "awaiting_permission") */
  permissionRequestId?: string;
}

/** Pending permission request from backend */
export interface PermissionRequest {
  requestId: string;
  sessionId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  /** Human-readable reason why permission is needed */
  decisionReason?: string;
  /** File path that triggered the request */
  blockedPath?: string;
  /** Whether SDK provided "always allow" suggestions */
  hasSuggestions?: boolean;
}

export interface Attachment {
  id: string;
  name: string;
  type: string;
  size: number;
  previewUrl?: string;
  serverPath?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: number;
  thinking?: string;
  toolCalls?: ToolCall[];
  taskResult?: TaskResult;
  attachments?: Attachment[];
  /** Present only when role === "system" and this is a compact divider */
  compactData?: { tokensBefore: number; tokensAfter: number; summary?: string };
  /** True if this message was part of a rolled-back segment */
  rolledBack?: boolean;
}

export interface TaskResult {
  costUsd?: number;
  durationMs?: number;
  numTurns?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  /** SDK result 事件的 is_error：模型不可用/任务中止等异常结束 */
  isError?: boolean;
}

/** Token usage with camelCase keys (client-side) */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/* ── Agent 团队 / 子代理（与 server/src/services/agentService.ts 对齐）──
   此前这些类型被引用但从未落库，tsc 全线报 TS2305/TS2694（QA 修复时补齐）。 */

export interface AgentInfo {
  name: string;
  description: string;
  model?: string;
  background?: boolean;
  isolation?: string;
  tools?: string[];
  maxTurns?: number;
  path: string;
}

export interface AgentDetail {
  name: string;
  frontmatter: Record<string, unknown>;
  content: string;
}

export interface SubAgentToolCall {
  id: string;
  toolName: string;
  summary: string;
  status: "running" | "done" | "error";
}

export type SubAgentStatus = "started" | "running" | "completed" | "error";

export interface SubAgentNode {
  id: string;
  agentType: string;
  description: string;
  model?: string;
  status: SubAgentStatus;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  isBackground: boolean;
  worktree?: string;
  children: SubAgentNode[];
  toolCalls: SubAgentToolCall[];
  result?: string;
}

export type BackgroundTaskStatus = "running" | "completed" | "error";

export interface BackgroundTask {
  id: string;
  agentName: string;
  description: string;
  status: BackgroundTaskStatus;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  worktree?: string;
  error?: string;
  result?: string;
}
