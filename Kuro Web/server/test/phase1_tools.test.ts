import test from "node:test";
import assert from "node:assert/strict";

import { mapKuroEvent } from "../src/services/kuroProtocol.js";
import { createWsEventProcessor } from "../../client/src/hooks/wsEventProcessor.js";
import type { ChatMessage, PermissionRequest, ToolCall } from "../../client/src/types/agent.js";

function createTestDeps(toolTimeoutMs = 5000) {
  let msgSeq = 0;
  let contextMax = 200_000;
  let finishRunningToolsCalled = 0;

  const state = {
    isStreaming: false,
    currentAssistantId: null as string | null,
    currentSessionId: null as string | null,
    pendingFork: null as { sessionId: string } | null,
    statusText: "",
    streamingText: "",
    contextTokens: 0,
    messages: [] as ChatMessage[],
    pendingPermissions: new Map<string, PermissionRequest>(),
    setSessionId(id: string) {
      state.currentSessionId = id || null;
    },
    clearPendingFork() {
      state.pendingFork = null;
    },
    updateContextMax(max: number) {
      contextMax = max;
    },
    startStreaming() {
      const id = `asst_${++msgSeq}`;
      state.messages = [
        ...state.messages,
        { id, role: "assistant", content: "", timestamp: Date.now() },
      ];
      state.currentAssistantId = id;
      state.isStreaming = true;
    },
    stopStreaming() {
      state.messages = state.messages.map((m) =>
        m.toolCalls
          ? {
              ...m,
              toolCalls: m.toolCalls.map((tc) =>
                tc.status === "running" ? { ...tc, status: "done" as const } : tc,
              ),
            }
          : m,
      );
      state.isStreaming = false;
      state.currentAssistantId = null;
    },
    setStatusText(text: string) {
      state.statusText = text;
    },
    updateAssistantContent(text: string) {
      state.messages = state.messages.map((m) =>
        m.id === state.currentAssistantId ? { ...m, content: text } : m,
      );
    },
    updateAssistantThinking(thinking: string) {
      state.messages = state.messages.map((m) =>
        m.id === state.currentAssistantId ? { ...m, thinking } : m,
      );
    },
    addAssistantTurn() {
      const id = `asst_${++msgSeq}`;
      state.messages = [
        ...state.messages,
        { id, role: "assistant", content: "", timestamp: Date.now() },
      ];
      state.currentAssistantId = id;
    },
    addToolCallToCurrent(tc: Omit<ToolCall, "status" | "result" | "isError">) {
      const exists = state.messages.some((m) => m.toolCalls?.some((e) => e.id === tc.id));
      if (exists || !state.currentAssistantId) return;
      const toolCall: ToolCall = { ...tc, status: "running", result: undefined, isError: undefined };
      state.messages = state.messages.map((m) =>
        m.id === state.currentAssistantId
          ? { ...m, toolCalls: [...(m.toolCalls || []), toolCall] }
          : m,
      );
    },
    updateToolCall(id: string, update: Partial<ToolCall>) {
      state.messages = state.messages.map((m) =>
        m.toolCalls
          ? { ...m, toolCalls: m.toolCalls.map((tc) => (tc.id === id ? { ...tc, ...update } : tc)) }
          : m,
      );
    },
    replaceToolCallId(oldId: string, newId: string) {
      state.messages = state.messages.map((m) =>
        m.toolCalls
          ? { ...m, toolCalls: m.toolCalls.map((tc) => (tc.id === oldId ? { ...tc, id: newId } : tc)) }
          : m,
      );
    },
    finishRunningTools() {
      finishRunningToolsCalled += 1;
      state.messages = state.messages.map((m) =>
        m.id === state.currentAssistantId && m.toolCalls
          ? {
              ...m,
              toolCalls: m.toolCalls.map((tc) =>
                tc.status === "running" ? { ...tc, status: "done" as const } : tc,
              ),
            }
          : m,
      );
    },
    addCompactEvent() {},
    updateLatestCompactAfter() {},
    updateContextTokens(tokens: number) {
      state.contextTokens = tokens;
    },
    addPermissionRequest(req: PermissionRequest) {
      state.pendingPermissions.set(req.requestId, req);
    },
    removePermissionRequest(requestId: string) {
      state.pendingPermissions.delete(requestId);
    },
  };

  const processor = createWsEventProcessor({
    chatStore: {
      getState: () => state,
      setState: (p) => Object.assign(state, p),
    },
    uiStore: {
      getState: () => ({ setRightPanelOpen: () => {} }),
      setWsConnected: () => {},
    },
    agentStore: {
      getState: () => ({
        subAgentTree: [],
        addSubAgent: () => {},
        updateSubAgent: () => {},
        addBackgroundTask: () => {},
        updateBackgroundTask: () => {},
      }),
    },
    toolTimeoutMs,
  });

  return {
    state,
    processor,
    getContextMax: () => contextMax,
    getFinishRunningToolsCalls: () => finishRunningToolsCalled,
  };
}

test("mapKuroEvent forwards context_window on run_start -> session_init", () => {
  const mapped = mapKuroEvent(
    { type: "run_start", model: "deepseek-chat", context_window: 128000 },
    { sessionId: "s1", durationMs: 0 },
  );
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].event, "session_init");
  assert.equal(mapped[0].payload.contextWindow, 128000);
});

test("parallel two tools (first error, second success) preserve both cards and first error text", () => {
  const ctx = createTestDeps();
  try {
    ctx.processor.handle("session_init", {
      sessionId: "s_parallel",
      model: "deepseek-chat",
      contextWindow: 128000,
    });
    assert.equal(ctx.getContextMax(), 128000);

    // Emit two tool_use_start in the same turn
    ctx.processor.handle("tool_use_start", {
      sessionId: "s_parallel",
      toolName: "Read",
      toolCallId: "call_1",
      toolInput: { path: "missing.txt" },
    });
    ctx.processor.handle("tool_use_start", {
      sessionId: "s_parallel",
      toolName: "LS",
      toolCallId: "call_2",
      toolInput: { path: "." },
    });

    assert.equal(ctx.getFinishRunningToolsCalls(), 0, "finishRunningTools must not be called");
    const cardsMid = ctx.state.messages[0]?.toolCalls ?? [];
    assert.equal(cardsMid.length, 2);
    assert.equal(cardsMid[0].status, "running");
    assert.equal(cardsMid[1].status, "running");

    // First tool fails, second succeeds
    ctx.processor.handle("tool_use_result", {
      sessionId: "s_parallel",
      toolCallId: "call_1",
      result: "FileNotFoundError: missing.txt",
      isError: true,
    });
    ctx.processor.handle("tool_use_result", {
      sessionId: "s_parallel",
      toolCallId: "call_2",
      result: "README.md\nkuro.py",
      isError: false,
    });
    // Duplicate result with flipped status must be idempotently ignored
    ctx.processor.handle("tool_use_result", {
      sessionId: "s_parallel",
      toolCallId: "call_1",
      result: "stale overwrite",
      isError: false,
    });

    ctx.processor.handle("task_complete", { sessionId: "s_parallel" });

    const cards = ctx.state.messages[0]?.toolCalls ?? [];
    assert.equal(cards[0].status, "error");
    assert.equal(cards[0].isError, true);
    assert.equal(cards[0].result, "FileNotFoundError: missing.txt");
    assert.equal(cards[1].status, "done");
    assert.equal(cards[1].isError, false);
    assert.equal(cards[1].result, "README.md\nkuro.py");
  } finally {
    ctx.processor.dispose();
  }
});

test("tool running timeout marks orphaned running card as error instead of hanging forever", async () => {
  const ctx = createTestDeps(40);
  try {
    ctx.processor.handle("session_init", { sessionId: "s_timeout", model: "deepseek-chat" });
    ctx.processor.handle("tool_use_start", {
      sessionId: "s_timeout",
      toolName: "Bash",
      toolCallId: "call_lost",
      toolInput: { command: "echo hi" },
    });

    await new Promise((r) => setTimeout(r, 90));

    const card = ctx.state.messages[0]?.toolCalls?.[0];
    assert.equal(card?.status, "error");
    assert.equal(card?.isError, true);
    assert.match(String(card?.result ?? ""), /超时/);
  } finally {
    ctx.processor.dispose();
  }
});

test("kuroProtocol maps thinking, usage cache offset, compact, permission and runId", async () => {
  const { logger } = await import("../src/utils/logger.js");

  const mapped = [
    ...mapKuroEvent(
      { type: "run_start", run_id: "run_abc123", model: "deepseek-chat", context_window: 128000 },
      { sessionId: "s1", conversationId: "conv_1", durationMs: 0 },
    ),
    ...mapKuroEvent({ type: "thinking_delta", thinking: "思考中" }, { sessionId: "s1", durationMs: 0 }),
    ...mapKuroEvent(
      { type: "usage", usage: { input_tokens: 120, output_tokens: 10, cache_hit_tokens: 60, cache_miss_tokens: 20 } },
      { sessionId: "s1", durationMs: 0 },
    ),
    ...mapKuroEvent(
      { type: "context_compressed", before_tokens: 900, after_tokens: 300 },
      { sessionId: "s1", durationMs: 0 },
    ),
    ...mapKuroEvent(
      { type: "permission_request", id: "perm_1", name: "execute_command", input: { command: "ls" }, reason: "confirm" },
      { sessionId: "s1", durationMs: 0 },
    ),
    ...mapKuroEvent(
      { type: "tool_result", id: "call_1", result: "ok", is_error: false, duration_ms: 42 },
      { sessionId: "s1", durationMs: 0 },
    ),
    ...mapKuroEvent(
      { type: "done", run_id: "run_abc123", usage: { input_tokens: 120, output_tokens: 10 }, total_turns: 2 },
      { sessionId: "s1", durationMs: 88 },
    ),
  ];

  const init = mapped.find((e) => e.event === "session_init");
  assert.equal(init?.payload.runId, "run_abc123");
  assert.equal(init?.payload.conversationId, "conv_1");

  const usage = mapped.find((e) => e.event === "context_usage");
  assert.deepEqual(usage?.payload.usage, {
    input_tokens: 40,
    output_tokens: 10,
    cache_read_input_tokens: 60,
    cache_creation_input_tokens: 20,
  });

  const perm = mapped.find((e) => e.event === "permission_request");
  assert.equal(perm?.payload.toolName, "Bash");

  const tr = mapped.find((e) => e.event === "tool_use_result");
  assert.equal(tr?.payload.durationMs, 42);

  const done = mapped.find((e) => e.event === "task_complete");
  assert.equal(done?.payload.runId, "run_abc123");
  assert.equal(done?.payload.durationMs, 88);

  // Verify JSON logging format & secret redaction
  const origFormat = process.env.KURO_LOG_FORMAT;
  const origLog = console.log;
  const captured: string[] = [];
  process.env.KURO_LOG_FORMAT = "json";
  console.log = (...args: unknown[]) => captured.push(args.map(String).join(" "));
  try {
    logger.info("auth failed with sk-abcdef1234567890", { KURO_API_KEY: "secret-val" });
  } finally {
    console.log = origLog;
    if (origFormat === undefined) delete process.env.KURO_LOG_FORMAT;
    else process.env.KURO_LOG_FORMAT = origFormat;
  }
  const parsed = JSON.parse(captured[0]) as { level: string; msg: string; data?: { KURO_API_KEY?: string } };
  assert.equal(parsed.level, "info");
  assert.ok(!parsed.msg.includes("1234567890"));
  assert.equal(parsed.data?.KURO_API_KEY, "***");
});

test("HIL permission flow merges placeholder and ignores duplicate deny tool_use_result", () => {
  const ctx = createTestDeps();
  try {
    ctx.processor.handle("session_init", { sessionId: "s_perm", model: "deepseek-chat" });
    ctx.processor.handle("tool_use_start", {
      sessionId: "s_perm",
      toolName: "Write",
      toolCallId: "call_w1",
      toolInput: { path: "a.txt", content: "ok" },
    });
    ctx.processor.handle("permission_request", {
      sessionId: "s_perm",
      requestId: "call_w1",
      toolName: "Write",
      toolInput: { path: "a.txt", content: "ok" },
    });
    assert.equal(ctx.state.messages[0]?.toolCalls?.[0]?.status, "awaiting_permission");

    // Simulate user clicking deny in ToolCallCard
    ctx.state.updateToolCall("call_w1", {
      status: "error",
      isError: true,
      result: "用户拒绝了此操作",
      permissionRequestId: undefined,
    });
    // Backend echoes tool_use_result from ToolResult; must preserve UI deny message
    ctx.processor.handle("tool_use_result", {
      sessionId: "s_perm",
      toolCallId: "call_w1",
      result: "用户拒绝了本次操作。",
      isError: true,
    });
    assert.equal(ctx.state.messages[0]?.toolCalls?.[0]?.result, "用户拒绝了此操作");
  } finally {
    ctx.processor.dispose();
  }
});
