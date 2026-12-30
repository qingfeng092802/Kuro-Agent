/**
 * Kuro Agent Service — drop-in replacement for KuroAgentService.
 *
 * Spawns the Python Kuro core with `--ndjson`, translates each event into the
 * exact EventEmitter vocabulary chatHandler already consumes, and writes HIL
 * decisions back to the child's stdin. No Claude Agent SDK is involved.
 *
 * Enable with KURO_ENGINE=1. Without it the original Claude path is untouched.
 *
 * P0-3b 安全加固：
 *  - sessionId 一律由服务端生成（crypto.randomUUID），不再采用客户端可传的
 *    `kuro_${Date.now()}`（同毫秒碰撞会覆盖 children Map，使会话永远无法 abort）
 *  - env 白名单：只传 shell/Python 运行所需 + 显式凭据，不再透传整个 process.env
 *  - KURO_BASE_URL 由服务端强制注入（环境变量优先级最高，压过项目级
 *    .kuro/config.json 投毒），默认 https://api.deepseek.com
 *  - requestId → sessionId 路由表：多会话并发时审批写回正确的子进程（不再 .at(-1)）
 *  - 进程组终止：abort 杀整棵进程树（Python + shell 孙进程），不留孤儿
 *  - 并发子进程上限
 */

import { EventEmitter } from "events";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import crypto from "crypto";
import path from "path";
import { existsSync } from "fs";
import type { AgentServiceOptions } from "../types/agent.js";
import { logger } from "../utils/logger.js";
import { validateAllowedBaseUrl } from "../utils/llmClient.js";
import { readKuroConfigSafe } from "./kuroConfigService.js";
import { attachBoundedLineReader, kuroDaemonPool } from "./kuroDaemonPool.js";
import { mapKuroEvent, type KuroEvent, type MappedEvent } from "./kuroProtocol.js";

/** Claude model aliases from the Web ModelSelector must not leak to DeepSeek. */
const CLAUDE_MODEL_ALIASES = new Set([
  "opus",
  "sonnet",
  "haiku",
  "default",
  "claude",
]);

const MAX_CONCURRENT_CHILDREN = 4;
/** 后端审查⑤：全进程子进程总量上限（多开标签页不再叠加出无上限的 python） */
const MAX_GLOBAL_CHILDREN = 8;
/** 后端审查⑤：单行 stdout / 单会话累计输出上限 */
const MAX_LINE_CHARS = 2_000_000;
const MAX_SESSION_OUTPUT_BYTES = 64 * 1024 * 1024;

/** 后端审查⑤：全局子进程登记表 —— SIGTERM/崩溃兜底可遍历 killAll */
const GLOBAL_CHILDREN = new Map<string, ChildProcessWithoutNullStreams>();

/** F03：Python 子进程环境变量白名单 */
function buildKuroEnv(overrides: {
  apiKey?: string;
  baseUrl?: string;
  effectiveApiKey?: string;
}): Record<string, string> {
  const KEEP = [
    "PATH", "PATHEXT", "COMSPEC", "SystemRoot", "SYSTEMROOT", "windir",
    "TEMP", "TMP", "HOME", "USERPROFILE", "KURO_HOME", "APPDATA", "LOCALAPPDATA",
    "LANG", "LC_ALL", "PYTHONIOENCODING", "PYTHONUTF8", "SYSTEMDRIVE",
    "KURO_MOCK", "KURO_MAX_TURNS", "KURO_CONTEXT_WINDOW", "KURO_STORAGE",
    // 后端审查接入：运营配置透传（非敏感）—— base_url 白名单扩展 + 默认模型
    "KURO_ALLOWED_BASE_URLS", "KURO_MODEL",
  ];
  const env: Record<string, string> = {};
  for (const key of KEEP) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }

  // P1（配置真源矩阵）：显式传参 > 环境变量 > ~/.kuro/config.json；
  // 未指定时不往子进程注入硬编码默认值或空串，防止环境变量覆盖配置文件真源。
  if (overrides.baseUrl) {
    env.KURO_BASE_URL = overrides.baseUrl;
  } else if (process.env.KURO_BASE_URL) {
    env.KURO_BASE_URL = process.env.KURO_BASE_URL;
  }

  if (overrides.apiKey) {
    env.KURO_API_KEY = overrides.apiKey;
  } else if (process.env.KURO_API_KEY) {
    env.KURO_API_KEY = process.env.KURO_API_KEY;
  } else if (process.env.DEEPSEEK_API_KEY) {
    env.KURO_API_KEY = process.env.DEEPSEEK_API_KEY;
  }

  // 当存在任意有效 API Key（显式 / 环境变量 / ~/.kuro/config.json）时，强制退出 Mock 粘滞状态
  if (overrides.effectiveApiKey) {
    env.KURO_MOCK = "0";
  }

  // Force UTF-8 stdio in Python child processes (prevents Windows cp936/GBK mojibake)
  if (!env.PYTHONIOENCODING) env.PYTHONIOENCODING = "utf-8";
  if (!env.PYTHONUTF8) env.PYTHONUTF8 = "1";

  return env;
}

/** P0-3b：整树终止 —— Windows 用 taskkill /T，POSIX 杀进程组
 *  后端审查⑤：execSync → spawn 分离进程（不再阻塞事件循环数秒） */
function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        detached: true,
      }).on("error", () => {});
    } else {
      process.kill(-pid, "SIGKILL"); // detached spawn → 负 pid 即进程组
    }
  } catch {
    // 进程可能已退出
  }
}

/** 后端审查⑤：SIGTERM/关停兜底 —— 杀掉登记表里全部 python 子进程与常驻 Daemon */
export function killAllKuroChildren(): number {
  let count = GLOBAL_CHILDREN.size;
  for (const [id, child] of [...GLOBAL_CHILDREN.entries()]) {
    try {
      killProcessTree(child.pid);
      try { child.stdin.end(); } catch { /* ignore */ }
      GLOBAL_CHILDREN.delete(id);
    } catch { /* ignore */ }
  }
  count += kuroDaemonPool.shutdownAll();
  return count;
}

function shouldUseDaemon(entry: string, options: AgentServiceOptions): boolean {
  if (process.env.KURO_DAEMON === "0") return false;
  if (options.httpProxy || options.httpsProxy) return false;
  if (kuroDaemonPool.isDegraded()) {
    logger.warn("[KuroDaemon] pool degraded after repeated crashes, falling back to one-shot spawn");
    return false;
  }
  if (process.env.KURO_DAEMON === "1") return true;
  return path.basename(entry) === "kuro.py";
}

function resolveKuroEntry(): string | null {
  const candidates = [
    process.env.KURO_ENTRY,
    path.resolve(process.cwd(), "..", "..", "kuro", "kuro.py"),
    path.resolve(process.cwd(), "..", "kuro", "kuro.py"),
  ].filter((value): value is string => Boolean(value));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export class KuroAgentService extends EventEmitter {
  private children = new Map<string, ChildProcessWithoutNullStreams>();
  private daemonRuns = new Set<string>();
  private abortingDaemonRuns = new Set<string>();
  private terminalEmitted = new Set<string>();

  private emitMappedEvent(sessionId: string, item: MappedEvent): void {
    if (item.event === "task_complete" || item.event === "error") {
      if (this.terminalEmitted.has(sessionId)) return;
      this.terminalEmitted.add(sessionId);
    }
    if (item.event === "permission_request") {
      const requestId = (item.payload as { requestId?: string }).requestId;
      if (requestId) this.permissionRoutes.set(requestId, sessionId);
    }
    this.emit(item.event, item.payload);
  }

  private emitTerminalError(sessionId: string, code: string, message: string): void {
    if (this.terminalEmitted.has(sessionId)) return;
    this.terminalEmitted.add(sessionId);
    this.emit("error", { sessionId, code, message });
  }
  private startedAt = new Map<string, number>();
  /** requestId → sessionId：HIL 审批按请求路由，不再 .at(-1) 串扰 */
  private permissionRoutes = new Map<string, string>();

  async start(options: AgentServiceOptions): Promise<string> {
    if (!options.projectPath?.trim()) {
      throw new Error("projectPath 不能为空，请先选择项目文件夹");
    }
    if (this.children.size + this.daemonRuns.size >= MAX_CONCURRENT_CHILDREN) {
      throw new Error(`并发任务数已达上限（${MAX_CONCURRENT_CHILDREN}），请稍候或中止现有任务`);
    }
    const entry = resolveKuroEntry();
    if (!entry) {
      throw new Error(
        "找不到 Kuro 内核 kuro.py。请设置 KURO_ENTRY 指向 kuro/kuro.py 的绝对路径。"
      );
    }

    // 每次进程运行的唯一句柄（用于 Map 追踪、abort 与 WS 事件流隔离，绝不与旧中止会话碰撞）
    const sessionId = `kuro_${crypto.randomUUID()}`;
    // 跨轮次持久化会话 ID（写入 ~/.kuro/sessions 与 --resume）
    const hasResumeSession = Boolean(options.sessionId && !options.forkSession);
    const conversationId = hasResumeSession
      ? options.sessionId!
      : `kuro_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

    const python = process.env.KURO_PYTHON || "python";
    const args = options.compactOnly
      ? [
          entry,
          "--ndjson",
          "--session-id",
          conversationId,
          "--resume",
          "--compact-only",
          ...(options.compactInstructions
            ? ["--compact-instructions", options.compactInstructions]
            : []),
          "--cwd",
          options.projectPath,
        ]
      : [
          entry,
          "--ndjson",
          "-p",
          options.prompt,
          "--cwd",
          options.projectPath,
          "--session-id",
          conversationId,
          ...(hasResumeSession ? ["--resume"] : []),
        ];

    const model = (options.model || "").trim();
    if (
      model &&
      !CLAUDE_MODEL_ALIASES.has(model.toLowerCase()) &&
      !model.toLowerCase().startsWith("claude-")
    ) {
      args.push("--model", model);
    }
    if (typeof options.maxBudgetTokens === "number" && options.maxBudgetTokens > 0) {
      args.push("--max-budget-tokens", String(Math.round(options.maxBudgetTokens)));
    } else if (typeof options.maxBudget === "number" && options.maxBudget > 0) {
      const tokensPerUsd = Number(process.env.KURO_TOKENS_PER_USD || 500_000);
      const budgetTokens = Math.max(
        10_000,
        Math.round(options.maxBudget * (Number.isFinite(tokensPerUsd) && tokensPerUsd > 0 ? tokensPerUsd : 500_000)),
      );
      args.push("--max-budget-tokens", String(budgetTokens));
    }

    const validatedBaseUrl = options.baseUrl?.trim()
      ? validateAllowedBaseUrl(options.baseUrl)
      : undefined;
    const fileCfg = await readKuroConfigSafe();
    const explicitApiKey = (options.apiKey || "").trim();
    const fileApiKey = typeof fileCfg.api_key === "string" ? fileCfg.api_key.trim() : "";
    const effectiveApiKey =
      explicitApiKey || process.env.KURO_API_KEY || process.env.DEEPSEEK_API_KEY || fileApiKey || "";

    const env = buildKuroEnv({
      apiKey: explicitApiKey || undefined,
      baseUrl: validatedBaseUrl,
      effectiveApiKey: effectiveApiKey || undefined,
    });
    if (options.httpProxy) {
      env.HTTP_PROXY = options.httpProxy;
      env.http_proxy = options.httpProxy;
    }
    if (options.httpsProxy) {
      env.HTTPS_PROXY = options.httpsProxy;
      env.https_proxy = options.httpsProxy;
    }

    const useDaemon = shouldUseDaemon(entry, options);
    const isMock = !effectiveApiKey && env.KURO_MOCK === "1";
    const effectiveModel =
      model && !CLAUDE_MODEL_ALIASES.has(model.toLowerCase()) && !model.toLowerCase().startsWith("claude-")
        ? model
        : undefined;
    let budgetTokens: number | undefined;
    if (typeof options.maxBudgetTokens === "number" && options.maxBudgetTokens > 0) {
      budgetTokens = Math.round(options.maxBudgetTokens);
    } else if (typeof options.maxBudget === "number" && options.maxBudget > 0) {
      const tokensPerUsd = Number(process.env.KURO_TOKENS_PER_USD || 500_000);
      budgetTokens = Math.max(
        10_000,
        Math.round(options.maxBudget * (Number.isFinite(tokensPerUsd) && tokensPerUsd > 0 ? tokensPerUsd : 500_000)),
      );
    }

    logger.info(`Starting Kuro core [${sessionId}]`, {
      runId: sessionId,
      conversationId,
      entry,
      mode: useDaemon ? "daemon" : "spawn",
      model: effectiveModel || (typeof fileCfg.model === "string" && fileCfg.model) || "(env default)",
      cwd: options.projectPath,
      mock: isMock,
    });

    if (useDaemon) {
      this.daemonRuns.add(sessionId);
      this.startedAt.set(sessionId, Date.now());
      try {
        kuroDaemonPool.dispatchRun(
          python,
          entry,
          env,
          {
            cmd: options.compactOnly ? "compact" : "run",
            run_id: sessionId,
            session_id: conversationId,
            cwd: options.projectPath,
            prompt: options.compactOnly ? undefined : options.prompt,
            resume: options.compactOnly ? true : hasResumeSession,
            compact_instructions: options.compactInstructions || undefined,
            model: effectiveModel,
            base_url: validatedBaseUrl,
            api_key: explicitApiKey || undefined,
            max_budget_tokens: budgetTokens,
            mock: isMock,
          },
          {
            onEvent: (event: KuroEvent) => {
              const started = this.startedAt.get(sessionId) ?? Date.now();
              const mapped = mapKuroEvent(event, {
                sessionId,
                conversationId,
                runId: typeof event.run_id === "string" ? event.run_id : sessionId,
                durationMs: Date.now() - started,
              });
              for (const item of mapped) {
                this.emitMappedEvent(sessionId, item);
              }
            },
            onError: (code: string, message: string) => {
              this.emitTerminalError(sessionId, code, message);
            },
            onClose: (code: number | null) => {
              this.daemonRuns.delete(sessionId);
              this.abortingDaemonRuns.delete(sessionId);
              this.terminalEmitted.delete(sessionId);
              this.startedAt.delete(sessionId);
              for (const [rid, sid] of [...this.permissionRoutes.entries()]) {
                if (sid === sessionId) this.permissionRoutes.delete(rid);
              }
              this.emit("close", { sessionId, code });
            },
          }
        );
      } catch (err) {
        this.daemonRuns.delete(sessionId);
        this.terminalEmitted.delete(sessionId);
        this.startedAt.delete(sessionId);
        throw err;
      }
      return sessionId;
    }

    if (GLOBAL_CHILDREN.size >= MAX_GLOBAL_CHILDREN) {
      throw new Error(`全局并发任务数已达上限（${MAX_GLOBAL_CHILDREN}），请关闭空闲的会话标签页`);
    }

    // detached：POSIX 下创建独立进程组（负 pid 可整组终止）
    const child = spawn(python, args, {
      cwd: options.projectPath,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    }) as ChildProcessWithoutNullStreams;

    this.children.set(sessionId, child);
    this.startedAt.set(sessionId, Date.now());
    GLOBAL_CHILDREN.set(sessionId, child);

    // 后端审查⑤：单会话累计输出熔断（64MB）—— 防失控进程撑爆内存
    let sessionOutputBytes = 0;

    const detachReader = attachBoundedLineReader(
      child.stdout,
      MAX_LINE_CHARS,
      (line: string, rawBytes: number) => {
        sessionOutputBytes += rawBytes;
        if (sessionOutputBytes > MAX_SESSION_OUTPUT_BYTES) {
          logger.error(`[Kuro ${sessionId}] output exceeded 64MB — killing runaway process`);
          this.abort(sessionId);
          return;
        }
        const trimmed = line.trim();
        if (!trimmed) return;
        let event: KuroEvent;
        try {
          event = JSON.parse(trimmed) as KuroEvent;
        } catch {
          logger.warn(`[Kuro] non-JSON stdout line: ${trimmed.slice(0, 120)}`);
          return;
        }
        const started = this.startedAt.get(sessionId) ?? Date.now();
        const mapped = mapKuroEvent(event, {
          sessionId,
          conversationId,
          runId: typeof event.run_id === "string" ? event.run_id : sessionId,
          durationMs: Date.now() - started,
        });
        for (const item of mapped) {
          this.emitMappedEvent(sessionId, item);
        }
      },
      (droppedBytes) => {
        sessionOutputBytes += droppedBytes;
        logger.warn(`[Kuro ${sessionId}] stdout line dropped (${droppedBytes}B > ${MAX_LINE_CHARS}B)`);
        if (sessionOutputBytes > MAX_SESSION_OUTPUT_BYTES) {
          this.abort(sessionId);
        }
      }
    );

    child.stderr.on("data", (buffer: Buffer) => {
      const text = buffer.toString().trim();
      if (text) {
        logger.warn(`[Kuro stderr] ${text.slice(0, 300)}`);
        this.emit("process_stderr", { sessionId, text });
      }
    });

    child.on("error", (error: Error) => {
      this.emitTerminalError(sessionId, "KURO_SPAWN_FAILED", error.message);
    });

    child.on("close", (code: number | null) => {
      detachReader();
      this.children.delete(sessionId);
      this.terminalEmitted.delete(sessionId);
      this.startedAt.delete(sessionId);
      GLOBAL_CHILDREN.delete(sessionId);
      // 清理该会话的全部审批路由
      for (const [rid, sid] of [...this.permissionRoutes.entries()]) {
        if (sid === sessionId) this.permissionRoutes.delete(rid);
      }
      this.emit("close", { sessionId, code });
    });

    return sessionId;
  }

  abort(sessionId: string): boolean {
    if (this.daemonRuns.has(sessionId)) {
      this.abortingDaemonRuns.add(sessionId);
      for (const [rid, sid] of [...this.permissionRoutes.entries()]) {
        if (sid === sessionId) this.permissionRoutes.delete(rid);
      }
      const ok = kuroDaemonPool.abortRun(sessionId);
      logger.info(`Kuro daemon run abort requested [${sessionId}] (sent=${ok})`);
      return ok;
    }
    const child = this.children.get(sessionId);
    if (!child) return false;
    this.children.delete(sessionId);
    GLOBAL_CHILDREN.delete(sessionId);
    // P0-3b：整树终止（C7 升级项 —— 只 child.kill() 会留下 shell 孤儿继续落盘）
    killProcessTree(child.pid);
    try { child.stdin.end(); } catch { /* ignore */ }
    logger.info(`Kuro core aborted [${sessionId}]`);
    return true;
  }

  /** 后端审查③：终止本实例全部子进程与常驻任务（ws 断开时防孤儿烧 token） */
  abortAll(): number {
    const ids = [...this.children.keys(), ...this.daemonRuns.values()];
    for (const id of ids) {
      this.abort(id);
    }
    return ids.length;
  }

  /** 后端审查③：是否存在运行中的任务（同连接并发守卫用；忽略正在中止的 daemon 任务） */
  isBusy(): boolean {
    if (this.children.size > 0) return true;
    for (const id of this.daemonRuns) {
      if (!this.abortingDaemonRuns.has(id)) return true;
    }
    return false;
  }

  resolvePermission(
    requestId: string,
    decision: "allow" | "deny",
    reason?: string,
    _alwaysAllow?: boolean
  ): boolean {
    // P0-3b：按 requestId 路由到正确的子进程或常驻 Daemon
    const sessionId = this.permissionRoutes.get(requestId);
    if (sessionId && this.daemonRuns.has(sessionId)) {
      const ok = kuroDaemonPool.resolvePermission(requestId, decision, sessionId);
      if (ok) {
        this.permissionRoutes.delete(requestId);
        logger.info(`Kuro daemon permission resolved: ${requestId} -> ${decision}`);
      }
      return ok;
    }
    const child = sessionId ? this.children.get(sessionId) : undefined;
    if (!child || !child.stdin.writable) {
      logger.warn(`Kuro permission reply dropped, no live child: ${requestId}`);
      return false;
    }
    child.stdin.write(
      JSON.stringify({
        type: "permission_response",
        id: requestId,
        decision,
        reason: reason || "",
      }) + "\n"
    );
    this.permissionRoutes.delete(requestId);
    logger.info(`Kuro permission resolved: ${requestId} -> ${decision}`);
    return true;
  }
}
