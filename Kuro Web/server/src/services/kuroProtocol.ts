/**
 * Kuro NDJSON <-> WebSocket protocol adapter.
 *
 * The Python core emits one flat NDJSON event per line. The Web client consumes
 * `{ event, payload }` WebSocket messages. This module is the ONLY place where
 * the two vocabularies meet, and it is deliberately dependency-free so it can
 * be validated in isolation.
 */

export type KuroEvent = { type: string; [key: string]: unknown };

export interface BridgeContext {
  sessionId: string;
  conversationId?: string;
  runId?: string;
  durationMs: number;
}

export interface MappedEvent {
  event: string;
  payload: Record<string, unknown>;
}

/**
 * Kuro uses snake_case tool names; the Web UI hardcodes Claude Code's
 * PascalCase names for icons, diff rendering, status text and the HIL
 * auto-approve whitelist. Mapping here keeps all 24.9k frontend lines intact.
 */
export const TOOL_NAME_MAP: Record<string, string> = {
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  list_dir: "LS",
  glob_files: "Glob",
  grep_code: "Grep",
  execute_command: "Bash",
};

export function mapToolName(name: string): string {
  if (TOOL_NAME_MAP[name]) return TOOL_NAME_MAP[name];
  if (name.startsWith("mcp__")) return name;
  return name
    .split("_")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
}

/**
 * Kuro's input_tokens already includes cached tokens. The Web client computes
 * context size as input + cache_creation + cache_read, so subtract the cached
 * part here to avoid double counting in the context gauge.
 */
export function mapUsage(raw: unknown): Record<string, number> {
  const u = (raw || {}) as Record<string, unknown>;
  const num = (key: string): number => {
    const value = Number(u[key] ?? 0);
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  };
  const hit = num("cache_hit_tokens");
  const miss = num("cache_miss_tokens");
  const total = num("input_tokens");
  return {
    input_tokens: Math.max(0, total - hit - miss),
    output_tokens: num("output_tokens"),
    cache_read_input_tokens: hit,
    cache_creation_input_tokens: miss,
  };
}

function str(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

export function mapKuroEvent(ev: KuroEvent, ctx: BridgeContext): MappedEvent[] {
  const sid = ctx.sessionId;
  const runId = ctx.runId || (typeof ev.run_id === "string" ? ev.run_id : undefined);
  switch (ev.type) {
    case "run_start":
      return [
        {
          event: "session_init",
          payload: {
            sessionId: sid,
            conversationId: ctx.conversationId || str(ev.session_id) || sid,
            ...(runId ? { runId } : {}),
            model: str(ev.model),
            ...(typeof ev.context_window === "number" && ev.context_window > 0
              ? { contextWindow: ev.context_window }
              : {}),
          },
        },
      ];

    case "thinking_delta":
      return [
        { event: "assistant_thinking", payload: { sessionId: sid, thinking: str(ev.thinking) } },
      ];

    case "text_delta":
      return [{ event: "assistant_text", payload: { sessionId: sid, text: str(ev.text) } }];

    case "turn_start":
      return [{ event: "new_turn", payload: { sessionId: sid } }];

    case "tool_call": {
      const toolCallId = str(ev.id);
      const toolName = mapToolName(str(ev.name));
      const toolInput = (ev.input || {}) as Record<string, unknown>;
      return [
        {
          event: "tool_use_start",
          payload: { sessionId: sid, toolName, toolCallId, toolInput },
        },
        {
          event: "tool_input_complete",
          payload: { sessionId: sid, toolName, toolCallId, toolInput },
        },
      ];
    }

    case "tool_result":
      return [
        {
          event: "tool_use_result",
          payload: {
            sessionId: sid,
            toolCallId: str(ev.id),
            result: str(ev.result),
            isError: Boolean(ev.is_error),
            ...(typeof ev.duration_ms === "number" ? { durationMs: ev.duration_ms } : {}),
          },
        },
      ];

    case "usage":
      return [
        { event: "context_usage", payload: { sessionId: sid, usage: mapUsage(ev.usage) } },
      ];

    case "context_compressed":
      return [
        {
          event: "context_compact",
          payload: {
            sessionId: sid,
            compact_metadata: {
              preTokens: Number(ev.before_tokens ?? 0),
              postTokens: Number(ev.after_tokens ?? 0),
            },
          },
        },
      ];

    case "permission_request":
      return [
        {
          event: "permission_request",
          payload: {
            requestId: str(ev.id),
            sessionId: sid,
            toolName: mapToolName(str(ev.name)),
            toolInput: (ev.input || {}) as Record<string, unknown>,
            decisionReason: str(ev.reason),
          },
        },
      ];

    case "permission_timeout":
      return [
        { event: "permission_timeout", payload: { sessionId: sid, requestId: str(ev.id) } },
      ];

    case "error":
      return [
        {
          event: "error",
          payload: {
            sessionId: sid,
            ...(runId ? { runId } : {}),
            code: str(ev.code || "KURO_ERROR"),
            message: str(ev.message || ev.error),
          },
        },
      ];

    case "done":
      // `close` is emitted once by the child process exit, not here.
      // costUsd is intentionally omitted: Kuro P0 ships no price table and
      // does not invent numbers. The UI treats it as optional.
      return [
        {
          event: "task_complete",
          payload: {
            sessionId: sid,
            ...(runId ? { runId } : {}),
            usage: mapUsage(ev.usage),
            numTurns: Number(ev.total_turns ?? 0),
            durationMs: ctx.durationMs,
          },
        },
      ];

    default:
      return [];
  }
}
