import * as pty from "node-pty";
import { EventEmitter } from "events";
import os from "os";
import { logger } from "../utils/logger.js";

interface PtySession {
  id: string;
  term: pty.IPty;
  cwd: string;
}

/**
 * PTY-based terminal service using node-pty.
 * Provides a real pseudo-terminal so interactive programs (like Claude Code CLI)
 * work correctly — they detect a TTY and can render their full TUI.
 *
 * Session-identity guard:
 *   onData / onExit only emit when THIS specific PTY instance is still the
 *   active session for its ID. This prevents a killed PTY's async onExit
 *   from poisoning a new connection that reuses the same session ID.
 *
 *   Rule: always call this.sessions.delete(id) BEFORE calling term.kill(),
 *   so that by the time onExit fires the guard check fails.
 *
 * 安全加固（F03/P0）：
 *  - env 白名单：不再把整个 process.env（含 KURO_API_KEY 等）灌进 shell，
 *    终端里执行 `set`/`env` 不再能读走密钥
 *  - 会话数量上限：防止无限 spawn DoS
 */
export class PtyService extends EventEmitter {
  private sessions = new Map<string, PtySession>();
  private static MAX_SESSIONS = 8;

  /** F03：PTY 子进程环境变量白名单 —— 只给 shell 正常工作所需的最小集合 */
  private buildSafeEnv(): Record<string, string> {
    const KEEP = [
      "PATH", "PATHEXT", "COMSPEC", "SystemRoot", "SYSTEMROOT", "windir",
      "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
      "LANG", "LC_ALL", "TERM", "SHELL", "USERNAME", "COMPUTERNAME",
      "NUMBER_OF_PROCESSORS", "OS", "PROCESSOR_ARCHITECTURE",
    ];
    const env: Record<string, string> = {};
    for (const key of KEEP) {
      const v = process.env[key];
      if (v !== undefined) env[key] = v;
    }
    // Windows cmd.exe 需要 SystemDrive 解析 %SystemDrive% 引用
    if (process.env.SystemDrive && !env.SystemDrive) env.SystemDrive = process.env.SystemDrive;
    return env;
  }

  create(id: string, cwd?: string): PtySession {
    // ── Close any stale session for this ID ──────────────────────────
    // Delete from map FIRST so the old term's onExit guard will fail
    // (preventing it from emitting "exit" and poisoning the new connection).
    const stale = this.sessions.get(id);
    if (stale) {
      this.sessions.delete(id);           // <── must come before kill()
      try { stale.term.kill(); } catch { /* already dead */ }
      logger.info(`PTY stale session cleaned: ${id}`);
    }

    // P0：并发上限 —— 超出直接拒绝，防无限 spawn DoS
    if (this.sessions.size >= PtyService.MAX_SESSIONS) {
      throw new Error(`Terminal session limit reached (${PtyService.MAX_SESSIONS})`);
    }

    const isWindows   = process.platform === "win32";
    const shell       = isWindows ? "cmd.exe" : (process.env.SHELL ?? "bash");
    const args: string[] = [];
    const resolvedCwd = (cwd && cwd.trim()) ? cwd : os.homedir();

    const env = this.buildSafeEnv();

    const term = pty.spawn(shell, args, {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: resolvedCwd,
      env,
      // useConpty: false — disable Windows ConPTY, use the more stable winpty backend.
      // ConPTY can emit STATUS_CONTROL_C_EXIT (0xC000013A) during shell initialization.
      ...(isWindows ? { useConpty: false } : {}),
    });

    // Store session BEFORE registering callbacks so the identity guard works.
    const session: PtySession = { id, term, cwd: resolvedCwd };
    this.sessions.set(id, session);

    term.onData((data: string) => {
      // Guard: only forward data if this PTY is still the active session.
      if (this.sessions.get(id) === session) {
        this.emit("data", id, data);
      }
    });

    term.onExit(({ exitCode }: { exitCode: number; signal?: number }) => {
      // Guard: only emit "exit" if this specific PTY instance is still active.
      // Without this guard, a killed PTY's async onExit would fire AFTER a new
      // session has been created for the same ID, poisoning the new connection.
      if (this.sessions.get(id) === session) {
        this.emit("exit", id, exitCode);
        this.sessions.delete(id);
      }
      logger.info(`PTY exited: ${id} (code=${exitCode})`);
    });

    logger.info(`PTY created: ${id} (${shell} in ${resolvedCwd})`);
    return session;
  }

  write(id: string, data: string): void {
    this.sessions.get(id)?.term.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    this.sessions.get(id)?.term.resize(cols, rows);
  }

  close(id: string): void {
    const session = this.sessions.get(id);
    if (session) {
      this.sessions.delete(id);           // <── must come before kill()
      try { session.term.kill(); } catch { /* already dead */ }
      logger.info(`PTY closed: ${id}`);
    }
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.close(id);
    }
  }
}

/** 全局单例：terminalHandler 与优雅关闭共用同一实例 */
export const ptyService = new PtyService();
