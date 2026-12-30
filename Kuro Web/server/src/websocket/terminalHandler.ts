import type { WebSocket } from "ws";
import { ptyService } from "../services/ptyService.js";
import { logger } from "../utils/logger.js";

export function handleTerminalConnection(
  ws: WebSocket,
  termId: string,
  cwd?: string
) {
  // 后端审查⑤：终端 id 字符集守卫 —— 防止任意字符串注入日志/复用顶掉他人会话
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(termId)) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ event: "error", message: "非法的终端 id" }));
      ws.close(1008, "invalid terminal id");
    }
    return;
  }
  logger.info(`Terminal WS connected: ${termId}`);

  // create() handles stale session cleanup internally with proper ordering.
  // 用 try/catch 包住——node-pty 的 pty.spawn 在 posix_spawnp 失败 / native
  // binding 缺失时会同步抛 Error。如果不接住，整个 server 进程会被
  // uncaughtException 干掉，所有其他 chat session 跟着挂。
  try {
    ptyService.create(termId, cwd);
  } catch (err) {
    const msg = (err as Error).message;
    logger.error(`PTY spawn failed for ${termId}: ${msg}`);
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ event: "error", message: `终端启动失败: ${msg}` }));
      ws.close(1011, "pty spawn failed");
    }
    return;
  }

  // Forward PTY output to WebSocket client
  // 后端审查⑤：PTY 输出回传补背压检查（cat 大文件时 ws 缓冲不再无限增长）
  const onData = (id: string, data: string) => {
    if (id === termId && ws.readyState === ws.OPEN) {
      const buffered = (ws as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0;
      if (buffered > 8 * 1024 * 1024) {
        logger.warn(`[pty:${termId}] Backpressure (${buffered}B) — dropping output chunk`);
        return;
      }
      ws.send(JSON.stringify({ event: "output", data }));
    }
  };

  const onExit = (id: string, code: number) => {
    if (id === termId && ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ event: "exit", code }));
      ws.close();
    }
  };

  ptyService.on("data", onData);
  ptyService.on("exit", onExit);

  // Handle messages from client
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString());

      switch (msg.action) {
        case "input":
          ptyService.write(termId, msg.data);
          break;
        case "resize": {
          // 后端审查⑤：NaN/负数/超大值钳制后再进 node-pty 原生层
          const cols = Math.floor(Number(msg.cols));
          const rows = Math.floor(Number(msg.rows));
          if (
            Number.isFinite(cols) && Number.isFinite(rows) &&
            cols >= 2 && cols <= 500 && rows >= 2 && rows <= 300
          ) {
            ptyService.resize(termId, cols, rows);
          }
          break;
        }
        case "close":
          ptyService.close(termId);
          break;
      }
    } catch (err) {
      logger.error("Terminal message parse error:", err);
    }
  });

  ws.on("close", () => {
    logger.info(`Terminal WS disconnected: ${termId}`);
    ptyService.removeListener("data", onData);
    ptyService.removeListener("exit", onExit);
    ptyService.close(termId);
  });
}
