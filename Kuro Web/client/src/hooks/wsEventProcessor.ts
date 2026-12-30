import type {
  ChatMessage,
  PermissionRequest,
  SubAgentNode,
  TaskResult,
  ToolCall,
} from "../types/agent";

export interface WsChatStoreSnapshot {
  isStreaming: boolean;
  currentAssistantId: string | null;
  currentSessionId: string | null;
  pendingFork: { sessionId: string } | null;
  statusText: string;
  messages: ChatMessage[];
  setSessionId: (id: string) => void;
  clearPendingFork: () => void;
  updateContextMax: (max: number) => void;
  startStreaming: () => void;
  stopStreaming: (taskResult?: TaskResult) => void;
  setStatusText: (text: string) => void;
  updateAssistantContent: (text: string) => void;
  updateAssistantThinking: (thinking: string) => void;
  addAssistantTurn: () => void;
  addToolCallToCurrent: (tc: Omit<ToolCall, "status" | "result" | "isError">) => void;
  updateToolCall: (id: string, update: Partial<ToolCall>) => void;
  replaceToolCallId: (oldId: string, newId: string) => void;
  addCompactEvent: (tokensBefore: number, tokensAfter: number, summary?: string) => void;
  updateLatestCompactAfter: (tokensAfter: number) => void;
  updateContextTokens: (tokens: number) => void;
  addPermissionRequest: (req: PermissionRequest) => void;
  removePermissionRequest: (requestId: string) => void;
}

export interface WsAgentStoreSnapshot {
  subAgentTree: SubAgentNode[];
  addSubAgent: (node: SubAgentNode) => void;
  updateSubAgent: (id: string, updates: Partial<SubAgentNode>) => void;
  addBackgroundTask: (task: {
    id: string;
    agentName: string;
    description: string;
    status: "running" | "completed" | "error";
    startedAt: number;
    completedAt?: number;
    durationMs?: number;
    result?: string;
    error?: string;
    worktree?: string;
  }) => void;
  updateBackgroundTask: (
    id: string,
    updates: Partial<{
      agentName: string;
      description: string;
      status: "running" | "completed" | "error";
      completedAt: number;
      durationMs: number;
      result: string;
      error: string;
    }>,
  ) => void;
}

export interface WsProcessorDeps {
  chatStore: {
    getState: () => WsChatStoreSnapshot;
    setState: (partial: { streamingText?: string; statusText?: string }) => void;
  };
  uiStore: {
    getState: () => { setRightPanelOpen: (open: boolean) => void };
    setWsConnected: (connected: boolean) => void;
  };
  agentStore: {
    getState: () => WsAgentStoreSnapshot;
  };
  toolTimeoutMs?: number;
  flushIntervalMs?: number;
  saveCompactSummary?: (sessionId: string, summary: string) => void;
}

type ToolTrackStatus = "awaiting_permission" | "running" | "done" | "error";

interface ToolTrackEntry {
  status: ToolTrackStatus;
  toolName?: string;
  startedAt?: number;
  timeoutId?: ReturnType<typeof setTimeout>;
}

const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

const TOOL_STATUS: Record<string, string> = {
  Bash: "正在执行命令...",
  Read: "正在读取文件...",
  Write: "正在写入文件...",
  Edit: "正在编辑文件...",
  Glob: "正在搜索文件...",
  Grep: "正在搜索内容...",
  LS: "正在列出目录...",
  WebFetch: "正在获取网页...",
  WebSearch: "正在搜索网络...",
  Agent: "正在执行子任务...",
  Task: "正在派发任务...",
  TodoWrite: "正在更新任务列表...",
  NotebookEdit: "正在编辑笔记本...",
};

export function createWsEventProcessor(deps: WsProcessorDeps) {
  let activeRunSessionId: string | null = null;
  let terminalHandled = false;
  let accumulatedText = "";
  let accumulatedThinking = "";
  let postCompactTokens: number | null = null;
  let pendingCompactAfterUpdate = false;
  let latestUsage: Record<string, number> | null = null;

  let textDirty = false;
  let thinkingDirty = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const flushIntervalMs = deps.flushIntervalMs ?? 60;
  const toolTimeoutMs = deps.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  // Per-toolCallId tracking state machine so parallel tool calls never collide or stall.
  const toolStates = new Map<string, ToolTrackEntry>();
  const store = deps.chatStore;

  function clearToolTimer(id: string) {
    const entry = toolStates.get(id);
    if (entry?.timeoutId) {
      clearTimeout(entry.timeoutId);
      entry.timeoutId = undefined;
    }
  }

  function clearAllToolTracking() {
    for (const entry of toolStates.values()) {
      if (entry.timeoutId) clearTimeout(entry.timeoutId);
    }
    toolStates.clear();
  }

  function armToolRunning(id: string, toolName?: string) {
    const existing = toolStates.get(id);
    if (existing && (existing.status === "done" || existing.status === "error")) {
      return;
    }
    const keptName = toolName ?? existing?.toolName;
    const keptStart = existing?.startedAt ?? Date.now();
    clearToolTimer(id);
    const timeoutId =
      toolTimeoutMs > 0
        ? setTimeout(() => {
            const current = toolStates.get(id);
            if (!current || current.status !== "running") return;
            toolStates.set(id, { status: "error", toolName: current.toolName, startedAt: current.startedAt });
            store.getState().updateToolCall(id, {
              status: "error",
              isError: true,
              result: "工具执行超时（未收到结果事件）",
            });
          }, toolTimeoutMs)
        : undefined;
    toolStates.set(id, { status: "running", toolName: keptName, startedAt: keptStart, timeoutId });
  }

  function flushStreaming() {
    flushTimer = null;
    if (textDirty) {
      store.setState({ streamingText: accumulatedText, statusText: "正在生成回复..." });
      textDirty = false;
    }
    if (thinkingDirty) {
      store.getState().updateAssistantThinking(accumulatedThinking);
      thinkingDirty = false;
    }
  }

  function scheduleFlush() {
    if (!flushTimer) {
      flushTimer = setTimeout(flushStreaming, flushIntervalMs);
    }
  }

  function defaultSaveCompactSummary(sessionId: string, summary: string) {
    if (deps.saveCompactSummary) {
      deps.saveCompactSummary(sessionId, summary);
      return;
    }
    try {
      if (typeof localStorage !== "undefined") {
        // 按 sessionId 覆盖存储并淘汰旧版时间戳 key，避免 localStorage 无界增长
        const prefix = "compact_summary_";
        const legacyKeys: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(prefix)) legacyKeys.push(k);
        }
        if (legacyKeys.length >= 20) {
          legacyKeys.sort();
          for (const oldKey of legacyKeys.slice(0, legacyKeys.length - 19)) {
            localStorage.removeItem(oldKey);
          }
        }
        localStorage.setItem(`${prefix}${sessionId}`, summary);
      }
    } catch {
      /* ignore */
    }
  }

  function handle(event: string, payload: Record<string, unknown>) {
    const payloadSessionId = payload?.sessionId as string | undefined;
    const isStale = () =>
      Boolean(activeRunSessionId && payloadSessionId && payloadSessionId !== activeRunSessionId);

    switch (event) {
      case "_connected":
        deps.uiStore.setWsConnected(true);
        break;

      case "_disconnected": {
        deps.uiStore.setWsConnected(false);
        activeRunSessionId = null;
        clearAllToolTracking();
        const s = store.getState();
        if (s.isStreaming) {
          s.stopStreaming({ isError: true });
          s.setStatusText("⚠ 连接中断，任务已取消");
          setTimeout(() => {
            if (store.getState().statusText === "⚠ 连接中断，任务已取消") {
              store.getState().setStatusText("");
            }
          }, 4000);
        }
        break;
      }

      case "session_init": {
        clearAllToolTracking();
        terminalHandled = false;
        const newSessionId = payload.sessionId as string;
        activeRunSessionId = newSessionId;
        const persistentSessionId = (payload.conversationId as string) || newSessionId;
        store.getState().setSessionId(persistentSessionId);
        if (store.getState().pendingFork) {
          store.getState().clearPendingFork();
        }
        const ctxWin = Number(payload.contextWindow);
        if (Number.isFinite(ctxWin) && ctxWin > 0) {
          store.getState().updateContextMax(ctxWin);
        } else {
          const modelName = (payload.model as string) || "";
          store.getState().updateContextMax(modelName.includes("[1m]") ? 1_000_000 : 200_000);
        }
        if (!store.getState().isStreaming) {
          store.getState().startStreaming();
        }
        accumulatedText = "";
        accumulatedThinking = "";
        latestUsage = null;
        postCompactTokens = null;
        break;
      }

      case "new_turn": {
        if (isStale()) break;
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        textDirty = false;
        thinkingDirty = false;
        if (accumulatedText) {
          store.getState().updateAssistantContent(accumulatedText);
          accumulatedText = "";
        }
        if (accumulatedThinking) {
          store.getState().updateAssistantThinking(accumulatedThinking);
          accumulatedThinking = "";
        }
        store.getState().addAssistantTurn();
        store.getState().setStatusText("正在思考...");
        break;
      }

      case "assistant_thinking": {
        if (isStale()) break;
        accumulatedThinking += payload.thinking as string;
        thinkingDirty = true;
        scheduleFlush();
        break;
      }

      case "assistant_text": {
        if (isStale()) break;
        accumulatedText += payload.text as string;
        textDirty = true;
        scheduleFlush();
        break;
      }

      case "tool_use_start": {
        if (isStale()) break;
        deps.uiStore.getState().setRightPanelOpen(true);
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        textDirty = false;
        thinkingDirty = false;
        if (accumulatedText) {
          store.getState().updateAssistantContent(accumulatedText);
          accumulatedText = "";
        }
        if (accumulatedThinking) {
          store.getState().updateAssistantThinking(accumulatedThinking);
          accumulatedThinking = "";
        }
        const toolName = payload.toolName as string;
        const realId = payload.toolCallId as string;

        const state = store.getState();
        const currentMsg = state.messages.find((m) => m.id === state.currentAssistantId);
        const permPlaceholder = currentMsg?.toolCalls?.find(
          (tc) =>
            tc.id.startsWith("perm_") &&
            tc.toolName === toolName &&
            (tc.status === "awaiting_permission" ||
              tc.status === "running" ||
              tc.status === "done" ||
              tc.status === "error"),
        );
        if (permPlaceholder) {
          const prevEntry = toolStates.get(permPlaceholder.id);
          clearToolTimer(permPlaceholder.id);
          toolStates.delete(permPlaceholder.id);
          store.getState().replaceToolCallId(permPlaceholder.id, realId);
          if (prevEntry && prevEntry.status !== "running") {
            toolStates.set(realId, {
              status: prevEntry.status,
              toolName: prevEntry.toolName ?? toolName,
              startedAt: prevEntry.startedAt ?? Date.now(),
            });
          } else {
            armToolRunning(realId, toolName);
          }
        } else {
          store.getState().addToolCallToCurrent({
            id: realId,
            toolName,
            toolInput: payload.toolInput as Record<string, unknown>,
          });
          armToolRunning(realId, toolName);
        }
        const status = TOOL_STATUS[toolName] || `正在调用 ${toolName}...`;
        store.getState().setStatusText(status);

        if (toolName === "Agent" || toolName === "Task") {
          const input = (payload.toolInput as Record<string, unknown>) || {};
          const node: SubAgentNode = {
            id: realId,
            agentType: String(input.subagent_type || input.description || "unknown"),
            description: String(input.description || input.prompt || "").slice(0, 120),
            model: input.model as string | undefined,
            status: "started",
            startedAt: Date.now(),
            isBackground: !!input.run_in_background,
            worktree: input.isolation === "worktree" ? "(pending)" : undefined,
            children: [],
            toolCalls: [],
          };
          deps.agentStore.getState().addSubAgent(node);
          if (input.run_in_background) {
            deps.agentStore.getState().addBackgroundTask({
              id: realId,
              agentName: String(input.subagent_type || "Agent"),
              description: String(input.description || ""),
              status: "running",
              startedAt: Date.now(),
              worktree: input.isolation === "worktree" ? "(pending)" : undefined,
            });
          }
        }
        break;
      }

      case "tool_input_complete": {
        if (isStale()) break;
        const completeId = payload.toolCallId as string;
        const completeInput = payload.toolInput as Record<string, unknown>;
        store.getState().updateToolCall(completeId, {
          toolInput: completeInput,
        });

        const completeTcName = toolStates.get(completeId)?.toolName;
        if (completeTcName === "Agent" || completeTcName === "Task") {
          const agentType = String(completeInput.subagent_type || completeInput.description || "unknown");
          deps.agentStore.getState().updateSubAgent(completeId, {
            agentType,
            description: String(completeInput.description || completeInput.prompt || "").slice(0, 120),
            model: completeInput.model as string | undefined,
            isBackground: !!completeInput.run_in_background,
            worktree: completeInput.isolation === "worktree" ? "(pending)" : undefined,
          });
          if (completeInput.run_in_background) {
            deps.agentStore.getState().updateBackgroundTask(completeId, {
              agentName: agentType,
              description: String(completeInput.description || ""),
            });
          }
        }
        break;
      }

      case "tool_use_result": {
        if (isStale()) break;
        const toolCallId = payload.toolCallId as string;
        const tracked = toolStates.get(toolCallId);
        // Idempotent guard: already finalized (done/error via result, timeout, or HIL deny).
        if (tracked && (tracked.status === "done" || tracked.status === "error")) {
          break;
        }
        if (!tracked || tracked.status === "awaiting_permission") {
          // Unknown ID or awaiting HIL click (UI may update store directly on deny/allow).
          const existingTc = store
            .getState()
            .messages.flatMap((m) => m.toolCalls ?? [])
            .find((tc) => tc.id === toolCallId);
          if (!existingTc || existingTc.status === "done" || existingTc.status === "error") {
            clearToolTimer(toolCallId);
            if (existingTc) {
              toolStates.set(toolCallId, {
                status: existingTc.status as ToolTrackStatus,
                toolName: existingTc.toolName,
              });
            }
            break;
          }
          toolStates.set(toolCallId, { status: existingTc.status as ToolTrackStatus, toolName: existingTc.toolName });
        }

        const effectiveName = toolStates.get(toolCallId)?.toolName ?? "";
        const isErr = Boolean(payload.isError);
        const nextStatus: ToolTrackStatus = isErr ? "error" : "done";
        clearToolTimer(toolCallId);
        toolStates.set(toolCallId, { status: nextStatus, toolName: effectiveName });

        store.getState().updateToolCall(toolCallId, {
          result: payload.result as string,
          isError: isErr,
          status: nextStatus,
        });

        const isAgentTool = effectiveName === "Agent" || effectiveName === "Task";
        if (isAgentTool) {
          const now = Date.now();
          const subNode = deps.agentStore.getState().subAgentTree.find((n) => n.id === toolCallId);
          const duration = subNode ? now - subNode.startedAt : undefined;
          deps.agentStore.getState().updateSubAgent(toolCallId, {
            status: isErr ? "error" : "completed",
            completedAt: now,
            durationMs: duration,
            result: String(payload.result || "").slice(0, 200),
          });
          deps.agentStore.getState().updateBackgroundTask(toolCallId, {
            status: isErr ? "error" : "completed",
            completedAt: now,
            durationMs: duration,
            ...(isErr
              ? { error: String(payload.result || "") }
              : { result: String(payload.result || "").slice(0, 200) }),
          });
        }
        store.getState().setStatusText("正在继续...");
        break;
      }

      case "context_usage": {
        if (isStale()) break;
        const u = payload.usage as Record<string, number> | undefined;
        if (u) {
          latestUsage = u;
          const total =
            (u.input_tokens ?? 0) +
            (u.cache_creation_input_tokens ?? 0) +
            (u.cache_read_input_tokens ?? 0);
          if (pendingCompactAfterUpdate && total > 0) {
            store.getState().updateContextTokens(total);
            store.getState().updateLatestCompactAfter(total);
            postCompactTokens = total;
            pendingCompactAfterUpdate = false;
          } else if (postCompactTokens !== null) {
            // preserve post-compact estimate
          } else {
            store.getState().updateContextTokens(total);
          }
        }
        break;
      }

      case "context_compact": {
        if (isStale()) break;
        const meta = payload.compact_metadata as Record<string, unknown> | undefined;
        const before =
          Number(meta?.preTokens ?? meta?.pre_tokens ?? 0) ||
          (payload.context_before as Record<string, number> | undefined)?.used_tokens ||
          0;
        const after =
          Number(meta?.postTokens ?? meta?.post_tokens ?? 0) ||
          (payload.context_after as Record<string, number> | undefined)?.used_tokens ||
          0;
        const summary = accumulatedText.trim() || undefined;
        if (summary) {
          const sid = store.getState().currentSessionId;
          if (sid) defaultSaveCompactSummary(sid, summary);
        }
        store.getState().addCompactEvent(before, after, summary);
        if (after > 0) {
          store.getState().updateContextTokens(after);
          postCompactTokens = after;
        } else {
          const estimated = before > 0 ? Math.round(before * 0.5) : 0;
          if (estimated > 0) {
            store.getState().updateContextTokens(estimated);
            postCompactTokens = estimated;
          }
          pendingCompactAfterUpdate = true;
        }
        break;
      }

      case "task_complete": {
        if (isStale() || terminalHandled) break;
        terminalHandled = true;
        clearAllToolTracking();
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        textDirty = false;
        thinkingDirty = false;
        if (accumulatedText) {
          store.getState().updateAssistantContent(accumulatedText);
          accumulatedText = "";
        }
        if (accumulatedThinking) {
          store.getState().updateAssistantThinking(accumulatedThinking);
          accumulatedThinking = "";
        }

        const resultUsage = payload.usage as Record<string, number> | undefined;
        const u = latestUsage || resultUsage;
        const totalInput = u
          ? (u.input_tokens ?? 0) +
            (u.cache_creation_input_tokens ?? 0) +
            (u.cache_read_input_tokens ?? 0)
          : undefined;

        store.getState().stopStreaming({
          costUsd: payload.costUsd as number | undefined,
          durationMs: payload.durationMs as number | undefined,
          numTurns: payload.numTurns as number | undefined,
          inputTokens: totalInput,
          outputTokens: u?.output_tokens,
          cacheReadTokens: u?.cache_read_input_tokens,
          isError: payload.isError as boolean | undefined,
        });
        if (u) {
          const total =
            (u.input_tokens ?? 0) +
            (u.cache_creation_input_tokens ?? 0) +
            (u.cache_read_input_tokens ?? 0);
          if (postCompactTokens !== null) {
            store.getState().updateContextTokens(postCompactTokens);
          } else if (total > 0) {
            store.getState().updateContextTokens(total);
          }
        }
        break;
      }

      case "aborted": {
        if (isStale()) break;
        terminalHandled = true;
        clearAllToolTracking();
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        textDirty = false;
        thinkingDirty = false;
        if (accumulatedText) {
          store.getState().updateAssistantContent(accumulatedText);
          accumulatedText = "";
        }
        if (accumulatedThinking) {
          store.getState().updateAssistantThinking(accumulatedThinking);
          accumulatedThinking = "";
        }
        activeRunSessionId = null;
        if (store.getState().isStreaming) {
          store.getState().stopStreaming();
          store.getState().setStatusText("已中止生成");
        }
        break;
      }

      case "process_close":
        if (isStale()) break;
        clearAllToolTracking();
        activeRunSessionId = null;
        terminalHandled = false;
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        textDirty = false;
        thinkingDirty = false;
        if (accumulatedText) {
          store.getState().updateAssistantContent(accumulatedText);
          accumulatedText = "";
        }
        if (accumulatedThinking) {
          store.getState().updateAssistantThinking(accumulatedThinking);
          accumulatedThinking = "";
        }
        if (store.getState().isStreaming) {
          store.getState().stopStreaming();
        }
        if (postCompactTokens !== null) {
          store.getState().updateContextTokens(postCompactTokens);
        }
        postCompactTokens = null;
        break;

      case "error": {
        if (isStale() || (activeRunSessionId && terminalHandled)) break;
        if (activeRunSessionId) terminalHandled = true;
        clearAllToolTracking();
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        textDirty = false;
        thinkingDirty = false;
        activeRunSessionId = null;
        const msg = (payload.message as string) || "未知错误";
        const errorText = `⚠️ **错误**: ${msg}`;
        if (accumulatedText) {
          store.getState().updateAssistantContent(accumulatedText + "\n\n" + errorText);
        } else {
          store.getState().updateAssistantContent(errorText);
        }
        accumulatedText = "";
        accumulatedThinking = "";
        store.getState().stopStreaming();
        break;
      }

      case "permission_request": {
        if (isStale()) break;
        const permReq: PermissionRequest = {
          requestId: payload.requestId as string,
          sessionId: payload.sessionId as string,
          toolName: payload.toolName as string,
          toolInput: payload.toolInput as Record<string, unknown>,
          decisionReason: payload.decisionReason as string | undefined,
          blockedPath: payload.blockedPath as string | undefined,
          hasSuggestions: Array.isArray(payload.suggestions) && payload.suggestions.length > 0,
        };
        store.getState().addPermissionRequest(permReq);

        if (accumulatedText) {
          store.getState().updateAssistantContent(accumulatedText);
          accumulatedText = "";
        }
        if (accumulatedThinking) {
          store.getState().updateAssistantThinking(accumulatedThinking);
          accumulatedThinking = "";
        }

        const permState = store.getState();
        const permMsg = permState.messages.find((m) => m.id === permState.currentAssistantId);
        const existingCard = permMsg?.toolCalls?.find((tc) => tc.id === permReq.requestId);

        if (existingCard) {
          clearToolTimer(permReq.requestId);
          toolStates.set(permReq.requestId, { status: "awaiting_permission", toolName: permReq.toolName });
          store.getState().updateToolCall(permReq.requestId, {
            status: "awaiting_permission",
            permissionRequestId: permReq.requestId,
            toolInput: permReq.toolInput,
          });
        } else {
          const placeholderId = `perm_${permReq.requestId}`;
          toolStates.set(placeholderId, { status: "awaiting_permission", toolName: permReq.toolName });
          store.getState().addToolCallToCurrent({
            id: placeholderId,
            toolName: permReq.toolName,
            toolInput: permReq.toolInput,
          });
          store.getState().updateToolCall(placeholderId, {
            status: "awaiting_permission",
            permissionRequestId: permReq.requestId,
          });
        }

        store.getState().setStatusText(`等待确认: ${permReq.toolName}...`);
        break;
      }

      case "permission_timeout": {
        if (isStale()) break;
        const timedOutId = payload.requestId as string;
        store.getState().removePermissionRequest(timedOutId);
        for (const candidateId of [`perm_${timedOutId}`, timedOutId]) {
          const entry = toolStates.get(candidateId);
          if (entry && entry.status === "awaiting_permission") {
            clearToolTimer(candidateId);
            toolStates.set(candidateId, { status: "error", toolName: entry.toolName });
            store.getState().updateToolCall(candidateId, {
              status: "error",
              isError: true,
              result: "权限请求已超时（60s），已自动拒绝",
            });
          }
        }
        store.getState().setStatusText("权限请求已超时（60s），已自动拒绝");
        break;
      }

      case "process_stderr": {
        const text = payload.text as string;
        if (text?.trim()) {
          console.debug("[claude stderr]", text.trim());
        }
        break;
      }
    }
  }

  function dispose() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    clearAllToolTracking();
  }

  return { handle, dispose };
}
