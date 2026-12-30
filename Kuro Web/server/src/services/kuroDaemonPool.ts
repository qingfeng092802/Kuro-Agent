/**
 * Resident multiplexed Python daemon pool for Kuro (`kuro.py --daemon`).
 *
 * Eliminates per-turn Python cold starts and TLS handshakes by keeping a warm
 * Python worker process alive and multiplexing concurrent runs by `run_id`
 * over stdio NDJSON. Set `KURO_DAEMON=0` to fall back to one-shot `spawn`.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import crypto from "crypto";
import type { Readable } from "stream";
import { logger } from "../utils/logger.js";
import type { KuroEvent } from "./kuroProtocol.js";

/**
 * Memory-bounded streaming NDJSON line decoder.
 * Unlike `readline`, oversized lines without `\n` are dropped incrementally
 * instead of buffering unbounded megabytes into V8 heap first.
 */
export function attachBoundedLineReader(
  stream: Readable,
  maxLineBytes: number,
  onLine: (line: string, rawBytes: number) => void,
  onDrop?: (bytes: number) => void
): () => void {
  const chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let dropping = false;
  let droppedBytes = 0;

  const onData = (data: Buffer | string) => {
    const buf = typeof data === "string" ? Buffer.from(data, "utf-8") : data;
    let offset = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) {
        const sliceLen = buf.length - offset;
        if (!dropping) {
          if (bufferedBytes + sliceLen > maxLineBytes) {
            dropping = true;
            droppedBytes = bufferedBytes + sliceLen;
            chunks.length = 0;
            bufferedBytes = 0;
          } else {
            chunks.push(buf.subarray(offset));
            bufferedBytes += sliceLen;
          }
        } else {
          droppedBytes += sliceLen;
        }
        break;
      }

      const part = buf.subarray(offset, nl);
      if (dropping) {
        onDrop?.(droppedBytes + part.length);
        dropping = false;
        droppedBytes = 0;
      } else if (bufferedBytes + part.length > maxLineBytes) {
        onDrop?.(bufferedBytes + part.length);
        chunks.length = 0;
        bufferedBytes = 0;
      } else {
        const full = chunks.length === 0 ? part : Buffer.concat([...chunks, part], bufferedBytes + part.length);
        chunks.length = 0;
        bufferedBytes = 0;
        let end = full.length;
        if (end > 0 && full[end - 1] === 0x0d) end -= 1;
        if (end > 0) {
          onLine(full.subarray(0, end).toString("utf-8"), full.length);
        }
      }
      offset = nl + 1;
    }
  };

  stream.on("data", onData);
  return () => stream.off("data", onData);
}

export const MAX_GLOBAL_DAEMON_RUNS = 64;
const MAX_LINE_CHARS = 2_000_000;
const CRASH_WINDOW_MS = 10_000;
const CRASH_THRESHOLD = 3;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

export interface DaemonStatus {
  running: boolean;
  pid: number | null;
  activeRuns: number;
  completedRuns: number;
  degraded: boolean;
  startedAt: number | null;
  lastError: string | null;
}

export interface DaemonRunCallbacks {
  onEvent: (ev: KuroEvent) => void;
  onError: (code: string, message: string) => void;
  onClose: (code: number | null) => void;
}

export interface DaemonRunCommand {
  cmd: "run" | "compact";
  run_id: string;
  session_id: string;
  cwd: string;
  prompt?: string;
  resume?: boolean;
  compact_instructions?: string;
  model?: string;
  base_url?: string;
  api_key?: string;
  max_budget_tokens?: number;
  mock?: boolean;
}

function killDaemonTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        detached: true,
      }).on("error", () => {});
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // already dead
  }
}

class KuroDaemonPool {
  private child: ChildProcessWithoutNullStreams | null = null;
  private spawnKey = "";
  private activeRuns = new Map<string, DaemonRunCallbacks>();
  private pendingPings = new Map<string, () => void>();
  private exitHookRegistered = false;
  private startedAt: number | null = null;
  private completedRuns = 0;
  private lastError: string | null = null;
  private crashTimestamps: number[] = [];
  private intentionalShutdowns = new WeakSet<ChildProcessWithoutNullStreams>();
  private countedCrashes = new WeakSet<ChildProcessWithoutNullStreams>();
  private idleTimer: NodeJS.Timeout | null = null;

  activeCount(): number {
    return this.activeRuns.size;
  }

  private getIdleTimeoutMs(): number {
    const raw = process.env.KURO_DAEMON_IDLE_MS;
    if (raw === undefined || raw.trim() === "") return DEFAULT_IDLE_TIMEOUT_MS;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_IDLE_TIMEOUT_MS;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private pruneCrashes(now = Date.now()): void {
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts <= CRASH_WINDOW_MS);
  }

  private recordCrash(child: ChildProcessWithoutNullStreams, reason: string): void {
    if (this.intentionalShutdowns.has(child) || this.countedCrashes.has(child)) return;
    this.countedCrashes.add(child);
    this.lastError = reason;
    this.pruneCrashes();
    this.crashTimestamps.push(Date.now());
    if (this.crashTimestamps.length >= CRASH_THRESHOLD) {
      logger.warn(
        `[KuroDaemon] detected ${this.crashTimestamps.length} abnormal exits within ${CRASH_WINDOW_MS}ms; degrading to one-shot spawn`
      );
    }
  }

  isDegraded(): boolean {
    this.pruneCrashes();
    return this.crashTimestamps.length >= CRASH_THRESHOLD;
  }

  getStatus(): DaemonStatus {
    const running = Boolean(this.child && !this.child.killed && this.child.exitCode === null);
    return {
      running,
      pid: running ? (this.child?.pid ?? null) : null,
      activeRuns: this.activeRuns.size,
      completedRuns: this.completedRuns,
      degraded: this.isDegraded(),
      startedAt: running ? this.startedAt : null,
      lastError: this.lastError,
    };
  }

  private updateRefState(): void {
    const child = this.child;
    if (!child) {
      this.clearIdleTimer();
      return;
    }
    const busy = this.activeRuns.size > 0 || this.pendingPings.size > 0;
    const streams = [child.stdin, child.stdout, child.stderr] as Array<{ ref?: () => void; unref?: () => void }>;
    if (busy) {
      this.clearIdleTimer();
      child.ref?.();
      for (const s of streams) s?.ref?.();
      child.stdout.resume();
      child.stderr.resume();
    } else {
      child.stdout.pause();
      child.stderr.pause();
      child.unref?.();
      for (const s of streams) s?.unref?.();
      this.clearIdleTimer();
      const idleMs = this.getIdleTimeoutMs();
      if (idleMs > 0) {
        this.idleTimer = setTimeout(() => {
          if (this.child === child && this.activeRuns.size === 0 && this.pendingPings.size === 0) {
            logger.info(`[KuroDaemon] idle for ${idleMs}ms, recycling worker`);
            this.shutdownAll();
          }
        }, idleMs);
        this.idleTimer.unref?.();
      }
    }
  }

  private ensureExitHook(): void {
    if (this.exitHookRegistered) return;
    this.exitHookRegistered = true;
    process.once("exit", () => {
      this.shutdownAll();
    });
  }

  private ensureStarted(python: string, entry: string, env: Record<string, string>): ChildProcessWithoutNullStreams {
    this.ensureExitHook();
    const envHash = crypto
      .createHash("sha256")
      .update(`${env.KURO_HOME || ""}\0${env.KURO_STORAGE || ""}\0${env.KURO_ALLOWED_BASE_URLS || ""}\0${env.KURO_API_KEY || ""}\0${env.KURO_BASE_URL || ""}\0${env.KURO_MODEL || ""}\0${env.KURO_MOCK || ""}`)
      .digest("hex")
      .slice(0, 12);
    const key = `${python}::${entry}::${envHash}`;
    if (this.child && !this.child.killed && this.child.exitCode === null && this.spawnKey === key) {
      return this.child;
    }
    if (this.child) {
      this.shutdownAll();
    }

    const child = spawn(python, [entry, "--daemon"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    }) as ChildProcessWithoutNullStreams;

    this.child = child;
    this.spawnKey = key;
    this.startedAt = Date.now();

    attachBoundedLineReader(
      child.stdout,
      MAX_LINE_CHARS,
      (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let ev: KuroEvent;
        try {
          ev = JSON.parse(trimmed) as KuroEvent;
        } catch {
          logger.warn(`[KuroDaemon] non-JSON stdout: ${trimmed.slice(0, 120)}`);
          return;
        }
        if (ev.type === "daemon_ready") {
          logger.info("[KuroDaemon] resident worker ready");
          return;
        }
        if (ev.type === "pong") {
          const pid = typeof ev.id === "string" ? ev.id : "";
          const resolver = this.pendingPings.get(pid);
          if (resolver) {
            this.pendingPings.delete(pid);
            this.updateRefState();
            resolver();
          }
          return;
        }
        const runId = typeof ev.run_id === "string" ? ev.run_id : "";
        if (!runId) return;
        const callbacks = this.activeRuns.get(runId);
        if (!callbacks) return;

        if (ev.type === "run_closed") {
          this.activeRuns.delete(runId);
          this.completedRuns += 1;
          this.updateRefState();
          const code = typeof ev.code === "number" ? ev.code : 0;
          callbacks.onClose(code);
          return;
        }
        callbacks.onEvent(ev);
      },
      (droppedBytes) => {
        logger.warn(`[KuroDaemon] oversized stdout line dropped (${droppedBytes}B > ${MAX_LINE_CHARS}B)`);
      }
    );

    child.stderr.on("data", (buf: Buffer) => {
      const text = buf.toString().trim();
      if (text) logger.warn(`[KuroDaemon stderr] ${text.slice(0, 300)}`);
    });

    child.on("error", (err: Error) => {
      if (this.child !== child) return;
      logger.error(`[KuroDaemon] spawn error: ${err.message}`);
      this.recordCrash(child, err.message);
      this.failAllActive("KURO_DAEMON_SPAWN_FAILED", err.message, 1);
    });

    child.on("close", (code: number | null) => {
      if (this.child !== child) return;
      this.child = null;
      this.spawnKey = "";
      this.startedAt = null;
      this.clearIdleTimer();
      if (code !== 0) {
        this.recordCrash(child, `Kuro daemon exited (code=${code ?? "null"})`);
      }
      this.failAllActive("KURO_DAEMON_EXITED", `Kuro daemon exited (code=${code ?? "null"})`, code);
    });

    return child;
  }

  private failAllActive(code: string, message: string, exitCode: number | null): void {
    for (const [runId, callbacks] of [...this.activeRuns.entries()]) {
      this.activeRuns.delete(runId);
      callbacks.onError(code, message);
      callbacks.onClose(exitCode);
    }
    for (const [, resolve] of [...this.pendingPings.entries()]) {
      resolve();
    }
    this.pendingPings.clear();
    this.updateRefState();
  }

  private writeJson(payload: Record<string, unknown>): boolean {
    if (!this.child || !this.child.stdin.writable) return false;
    try {
      this.child.stdin.write(JSON.stringify(payload) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  dispatchRun(
    python: string,
    entry: string,
    env: Record<string, string>,
    command: DaemonRunCommand,
    callbacks: DaemonRunCallbacks
  ): void {
    if (this.activeRuns.size >= MAX_GLOBAL_DAEMON_RUNS) {
      throw new Error(`全局并发任务数已达上限（${MAX_GLOBAL_DAEMON_RUNS}），请稍候或中止空闲任务`);
    }
    this.ensureStarted(python, entry, env);
    this.activeRuns.set(command.run_id, callbacks);
    this.updateRefState();
    const ok = this.writeJson(command as unknown as Record<string, unknown>);
    if (!ok) {
      this.activeRuns.delete(command.run_id);
      this.updateRefState();
      throw new Error("Kuro daemon stdin 不可写，无法派发任务");
    }
  }

  abortRun(runId: string): boolean {
    if (!this.activeRuns.has(runId)) return false;
    return this.writeJson({ cmd: "abort", run_id: runId });
  }

  resolvePermission(requestId: string, decision: "allow" | "deny", runId?: string): boolean {
    return this.writeJson({
      cmd: "permission_response",
      id: requestId,
      ...(runId ? { run_id: runId } : {}),
      decision,
    });
  }

  async ping(python: string, entry: string, env: Record<string, string>, timeoutMs = 5000): Promise<boolean> {
    this.ensureStarted(python, entry, env);
    const id = crypto.randomUUID();
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(id);
        this.updateRefState();
        resolve(false);
      }, timeoutMs);
      this.pendingPings.set(id, () => {
        clearTimeout(timer);
        resolve(true);
      });
      this.updateRefState();
      if (!this.writeJson({ cmd: "ping", id })) {
        clearTimeout(timer);
        this.pendingPings.delete(id);
        this.updateRefState();
        resolve(false);
      }
    });
  }

  shutdownAll(): number {
    this.clearIdleTimer();
    const killed = this.child ? 1 : 0;
    const target = this.child;
    this.child = null;
    this.spawnKey = "";
    this.startedAt = null;
    if (target) {
      this.intentionalShutdowns.add(target);
      try {
        if (target.stdin.writable) {
          target.stdin.write(JSON.stringify({ cmd: "shutdown" }) + "\n");
          target.stdin.end();
        }
      } catch { /* ignore */ }
      killDaemonTree(target.pid);
    }
    this.failAllActive("KURO_DAEMON_SHUTDOWN", "Kuro daemon shutdown", 130);
    return killed;
  }
}

export const kuroDaemonPool = new KuroDaemonPool();
