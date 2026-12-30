import type { EventEmitter } from "events";
import type { WebSocket } from "ws";
import { KuroAgentService } from "../services/kuroAgentService.js";
import { unregisterAgent } from "../services/agentRegistry.js";
import { readProxy } from "../services/proxyConfig.js";
import { cleanupFiles } from "../services/attachmentService.js";
import { serverMsg } from "./protocol.js";
import { logger } from "../utils/logger.js";
import type { ClientMessage, PermissionRequest } from "../types/api.js";
import type { AgentServiceOptions } from "../types/agent.js";

/**
 * Structural contract shared by both backends. Deriving from EventEmitter
 * (not from KuroAgentService) avoids the polymorphic `this` in `on()`, which
 * would otherwise force every backend to be a full SDK instance.
 */
export type AgentBackend = Pick<EventEmitter, "on" | "removeAllListeners"> & {
  start(options: AgentServiceOptions): Promise<string>;
  abort(sessionId: string): boolean;
  abortAll(): number;
  isBusy(): boolean;
  resolvePermission(
    requestId: string,
    decision: "allow" | "deny",
    reason?: string,
    alwaysAllow?: boolean
  ): boolean;
};

/**
 * Tools that are auto-approved (read-only / low-risk).
 * P0-2：只保留纯只读工具。Task/Agent（可派生子代理执行任意工具）、
 * WebFetch（SSRF）、TodoWrite（写操作）、WebSearch（外呼）一律走 HIL 人工审批。
 */
const AUTO_APPROVE_TOOLS = new Set([
  "Read", "Glob", "Grep", "LS", "NotebookRead", "TodoRead",
]);

/** P0-3：sessionId 只允许 UUID/内部 id 字符集 —— 拦截 `../` 路径穿越与 resume 劫持 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const isSafeSessionId = (v: unknown): v is string =>
  typeof v === "string" && SESSION_ID_RE.test(v);

/** P0-3：附件路径必须是服务端发放的 `.claude/attachments/<uuid>.<ext>` 格式 */
const ATTACH_PATH_RE = /^\.claude\/attachments\/[0-9a-f-]{36}\.[A-Za-z0-9]{1,8}$/;

/** 背压保护下不可丢弃的控制事件集合（模块级常量，避免每帧分配） */
const CRITICAL_EVENTS = new Set([
  "permission_request", "permission_timeout", "task_complete",
  "process_close", "error", "session_init",
]);

export function handleChatConnection(
  ws: WebSocket,
  projectPath: string,
  backendFactory: () => AgentBackend = () => new KuroAgentService()
) {
  // 引擎固定为自研 Kuro 内核：Claude Agent SDK 已从本工程摘除。
  const claude: AgentBackend = backendFactory();
  let activeSessionId: string | null = null;
  let isStarting = false;
  let wsClosed = false;
  const abortedSessions = new Set<string>();
  const pendingAttachmentsBySession = new Map<string, string[]>();

  const isActiveEvent = (d: Record<string, unknown>): boolean => {
    const sid = typeof d?.sessionId === "string" ? d.sessionId : undefined;
    if (!sid) return true;
    if (abortedSessions.has(sid)) return false;
    return sid === activeSessionId;
  };

  const forwardIfActive = (event: string, d: Record<string, unknown>) => {
    if (!isActiveEvent(d)) return;
    forward(event, d);
  };

  const forward = (event: string, data: Record<string, unknown>) => {
    if (ws.readyState !== ws.OPEN) {
      logger.warn(`[forward] Socket not open (state=${ws.readyState}), dropping event: ${event}`);
      return;
    }
    // P1：背压保护 —— 缓冲区积压时丢弃流式增量帧，控制帧不可丢。
    const buffered = (ws as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0;
    if (buffered > 8 * 1024 * 1024 && !CRITICAL_EVENTS.has(event)) {
      logger.warn(`[forward] Backpressure (${buffered}B), dropping event: ${event}`);
      return;
    }
    if (buffered > 8 * 1024 * 1024) {
      logger.error(`[forward] Backpressure (${buffered}B) but ${event} is critical — sending anyway`);
    }
    ws.send(serverMsg(event, data));
  };

  claude.on("session_init", (d) => {
    const sid = typeof d?.sessionId === "string" ? d.sessionId : "";
    if (sid && abortedSessions.has(sid)) return;
    if (sid) activeSessionId = sid;
    forward("session_init", d);
  });

  claude.on("assistant_text", (d) => forwardIfActive("assistant_text", d));
  claude.on("assistant_thinking", (d) => forwardIfActive("assistant_thinking", d));
  claude.on("new_turn", (d) => forwardIfActive("new_turn", d));
  claude.on("tool_use_start", (d) => forwardIfActive("tool_use_start", d));
  claude.on("tool_input_complete", (d) => forwardIfActive("tool_input_complete", d));
  claude.on("tool_use_result", (d) => forwardIfActive("tool_use_result", d));
  claude.on("context_compact", (d) => forwardIfActive("context_compact", d));
  claude.on("context_usage", (d) => forwardIfActive("context_usage", d));

  claude.on("task_complete", (d) => {
    forwardIfActive("task_complete", d);
    // Do NOT reset activeSessionId here — it breaks session resume for
    // the next message.  The session stays valid until the process closes.
  });

  claude.on("close", (d) => {
    const closedSid = typeof d?.sessionId === "string" ? d.sessionId : undefined;
    const wasAborted = closedSid ? abortedSessions.delete(closedSid) : false;

    if (closedSid) {
      const attachIds = pendingAttachmentsBySession.get(closedSid);
      if (attachIds && attachIds.length > 0) {
        cleanupFiles(attachIds, projectPath);
        pendingAttachmentsBySession.delete(closedSid);
      }
      unregisterAgent(closedSid);
    }

    if (closedSid) {
      if (closedSid === activeSessionId && !wasAborted) {
        forward("process_close", d);
        activeSessionId = null;
      }
    } else if (!activeSessionId) {
      forward("process_close", d);
    }
  });

  claude.on("error", (d) => forwardIfActive("error", d));
  claude.on("process_stderr", (d) => forwardIfActive("process_stderr", d));

  // ── HIL 权限请求处理 ──
  claude.on("permission_request", (d: PermissionRequest) => {
    if (!isActiveEvent(d as unknown as Record<string, unknown>)) return;
    if (AUTO_APPROVE_TOOLS.has(d.toolName)) {
      // 安全工具自动批准
      claude.resolvePermission(d.requestId, "allow");
      logger.debug(`Auto-approved tool: ${d.toolName} (${d.requestId})`);
    } else {
      // 危险工具转发给前端等待用户确认
      forward("permission_request", d as unknown as Record<string, unknown>);
      logger.info(`Permission requested for ${d.toolName} (${d.requestId})`);
    }
  });

  // P0-3（裁决③）：超时自动拒绝目前被 tools.py 渲染成"用户拒绝"，
  // 且 ndjson 的 permission_timeout 事件此前无监听 —— 转发给前端让 UI 可提示
  claude.on("permission_timeout", (d) => forwardIfActive("permission_timeout", d));

  ws.on("error", (err) => {
    logger.error(`WS chat error: ${err.message}`);
  });

  ws.on("message", async (raw) => {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      forward("error", { code: "INVALID_JSON", message: "Invalid JSON" });
      return;
    }

    // P1：payload 守卫 —— permission_response / compact 在 try 之外取 payload，
    // 缺失 payload 会抛 TypeError → unhandledRejection
    const payload = (msg.payload ?? {}) as Record<string, unknown>;

    logger.info(`WS action: ${msg.action}`);

    try {
    switch (msg.action) {
      case "send_message": {
        const p = payload;
        if (!projectPath || !projectPath.trim()) {
          forward("error", { code: "NO_PROJECT", message: "请先在侧栏选择项目文件夹，再开始对话" });
          break;
        }
        // 后端审查③ + TOCTOU 锁：同连接单任务守卫，覆盖 async readProxy/start 窗口
        if (isStarting || claude.isBusy() || activeSessionId) {
          forward("error", {
            code: "TASK_IN_PROGRESS",
            message: "当前已有任务在运行，请先中止（ESC）或等待完成后再发送",
          });
          break;
        }
        // P0-3：客户端传入的 sessionId 仅用于 resume，必须满足安全字符集
        const resumeId = p.sessionId;
        if (resumeId !== undefined && resumeId !== null && resumeId !== "" && !isSafeSessionId(resumeId)) {
          forward("error", { code: "INVALID_SESSION_ID", message: "非法的 sessionId" });
          break;
        }
        // P0-3：附件路径必须是服务端发放的受控格式
        const rawAttachmentPaths = (p.attachmentPaths as unknown) || [];
        const attachmentPaths = Array.isArray(rawAttachmentPaths)
          ? (rawAttachmentPaths as unknown[]).filter(
              (fp): fp is string => typeof fp === "string" && ATTACH_PATH_RE.test(fp)
            )
          : [];
        let prompt = typeof p.prompt === "string" ? p.prompt : "";
        if (!prompt.trim()) {
          forward("error", { code: "EMPTY_PROMPT", message: "消息内容为空" });
          break;
        }
        isStarting = true;
        try {
          const proxy = await readProxy();
          if (wsClosed) break;
          // Adjust prompt based on run mode
          const runMode = (p.runMode as string) || "default";
          if (runMode === "plan") {
            prompt =
              "【PLAN MODE】请先分析需求并制定详细的执行计划，" +
              "不要修改任何文件，不要执行任何命令，只输出计划。  " +
              prompt;
          }

          // Handle attachments — append relative file paths to the prompt.
          // Claude will use its built-in Read tool to read these files
          // (images are auto-base64-encoded for vision analysis).
          // Paths are relative to projectPath (the spawn cwd), using UUID
          // filenames with no spaces to avoid cmd.exe truncation.
          let msgAttachmentIds: string[] = [];
          if (attachmentPaths.length > 0) {
            // Extract IDs from relative path for cleanup later
            msgAttachmentIds = attachmentPaths
              .map((fp) => {
                const basename = fp.split("/").pop() || "";
                return basename.replace(/\.[^.]+$/, "");
              })
              .filter(Boolean);
            const refs = attachmentPaths.join(" ");
            prompt += " (附件：" + refs + ")";
          }
          try {
            const sid = await claude.start({
              prompt,
              projectPath,
              sessionId: (typeof resumeId === "string" && resumeId) || undefined,
              forkSession: (p.forkSession as boolean) || undefined,
              model: (p.model as string) || undefined,
              effort: (p.effort as "low" | "medium" | "high") || undefined,
              maxBudget: (p.maxBudget as number) || undefined,
              maxBudgetTokens: typeof p.maxBudgetTokens === "number" ? p.maxBudgetTokens : undefined,
              apiKey: (p.apiKey as string) || undefined,
              baseUrl: (typeof p.baseUrl === "string" && p.baseUrl.trim()) || undefined,
              httpProxy: proxy.httpProxy || undefined,
              httpsProxy: proxy.httpsProxy || undefined,
              socksProxy: proxy.socksProxy || undefined,
            });
            if (wsClosed) {
              claude.abort(sid);
              if (msgAttachmentIds.length > 0) cleanupFiles(msgAttachmentIds, projectPath);
              break;
            }
            activeSessionId = sid;
            if (msgAttachmentIds.length > 0) {
              pendingAttachmentsBySession.set(sid, msgAttachmentIds);
            }
          } catch (startErr) {
            if (msgAttachmentIds.length > 0) {
              cleanupFiles(msgAttachmentIds, projectPath);
            }
            throw startErr;
          }
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          forward("error", { code: "START_FAILED", message });
        } finally {
          isStarting = false;
        }
        break;
      }

      case "abort": {
        if (activeSessionId) {
          const abortedSid = activeSessionId;
          abortedSessions.add(abortedSid);
          claude.abort(abortedSid);
          forward("aborted", { sessionId: abortedSid });
          activeSessionId = null;
        }
        break;
      }

      case "permission_response": {
        const reqId = payload.requestId;
        const decision = payload.decision as "allow" | "deny" | undefined;
        const reason = payload.reason as string | undefined;
        const alwaysAllow = payload.alwaysAllow as boolean | undefined;
        if (typeof reqId === "string" && reqId && (decision === "allow" || decision === "deny")) {
          const resolved = claude.resolvePermission(reqId, decision, reason, !!alwaysAllow);
          if (!resolved) {
            logger.warn(`Permission response for unknown request: ${reqId}`);
          }
        }
        break;
      }

      case "compact": {
        // 后端审查③ + TOCTOU 锁：compact 同样 spawn 子进程，纳入单任务守卫
        if (isStarting || claude.isBusy() || activeSessionId) {
          forward("error", {
            code: "TASK_IN_PROGRESS",
            message: "当前已有任务在运行，请先中止（ESC）后再压缩上下文",
          });
          break;
        }
        const instructions = typeof payload.instructions === "string" ? payload.instructions.trim() : "";
        const clientSessionId = isSafeSessionId(payload.sessionId) ? payload.sessionId : undefined;
        if (!clientSessionId) {
          forward("error", {
            code: "NO_SESSION",
            message: "当前没有可压缩的历史会话",
          });
          break;
        }
        isStarting = true;
        try {
          const proxy = await readProxy();
          if (wsClosed) break;
          const sid = await claude.start({
            prompt: "",
            projectPath,
            sessionId: clientSessionId,
            compactOnly: true,
            compactInstructions: instructions || undefined,
            apiKey: (typeof payload.apiKey === "string" && payload.apiKey) || undefined,
            baseUrl: (typeof payload.baseUrl === "string" && payload.baseUrl.trim()) || undefined,
            httpProxy: proxy.httpProxy || undefined,
            httpsProxy: proxy.httpsProxy || undefined,
            socksProxy: proxy.socksProxy || undefined,
          });
          if (wsClosed) {
            claude.abort(sid);
            break;
          }
          activeSessionId = sid;
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          forward("error", { code: "COMPACT_FAILED", message });
        } finally {
          isStarting = false;
        }
        break;
      }

      default:
        forward("error", {
          code: "UNKNOWN_ACTION",
          message: `Unknown action: ${msg.action}`,
        });
    }
    } catch (err) {
      // P1：消息处理器顶层兜底 —— 单条消息异常不再触发 unhandledRejection
      logger.error(`[ws-message] unhandled: ${err instanceof Error ? err.message : String(err)}`);
      forward("error", { code: "HANDLER_ERROR", message: "Internal message handler error" });
    }
  });

  ws.on("close", () => {
    wsClosed = true;
    // 后端审查③：终止本连接的全部子进程 —— 旧实现只 abort 最后一个活跃
    // 会话，同一连接历史上 spawn 的其余进程成为孤儿继续烧 API 额度
    const killed = claude.abortAll();
    if (killed > 0) {
      logger.info(`WS chat closed — aborted ${killed} running task(s)`);
    }
    // 后端审查⑤：未发送/中途断开的附件也清理（按会话遍历清理）
    for (const [sid, ids] of pendingAttachmentsBySession.entries()) {
      if (ids.length > 0) cleanupFiles(ids, projectPath);
      pendingAttachmentsBySession.delete(sid);
    }
    abortedSessions.clear();
    activeSessionId = null;
    claude.removeAllListeners();
    logger.info("WS chat connection closed");
  });
}
