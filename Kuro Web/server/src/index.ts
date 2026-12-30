import http from "http";
import app from "./app.js";
import { setupWebSocket } from "./websocket/index.js";
import { logger } from "./utils/logger.js";
import { ptyService } from "./services/ptyService.js";
import { killAllKuroChildren } from "./services/kuroAgentService.js";

const PORT = Number(process.env.PORT) || 3001;
// P0-1a：只绑回环 —— 本地工具不暴露到局域网/公网（KURO_BIND=0.0.0.0 可显式放开）
const HOST = process.env.KURO_BIND || "127.0.0.1";

const server = http.createServer(app);
setupWebSocket(server);

// Handle startup errors gracefully — prevents unhandled 'error' event crash
server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    logger.error(`Port ${PORT} is already in use.`);
    logger.error(`To free it on Windows: netstat -ano | findstr :${PORT}  then: taskkill /F /PID <pid>`);
    logger.error(`Or restart with: pnpm dev  (dev script auto-kills the port)`);
    process.exit(1);
  } else {
    logger.error(`Server error: ${err.message}`);
    process.exit(1);
  }
});

// P1：进程级兜底 —— 未处理的 Promise 拒绝只记日志（业务层已尽量就地捕获）
process.on("unhandledRejection", (reason) => {
  logger.error(`[unhandledRejection] ${reason instanceof Error ? reason.message : String(reason)}`);
});

// 后端审查⑤：uncaughtException 受控退出 —— 事件循环/原生句柄（node-pty）
// 抛出未捕获异常后进程状态不可信，继续运行会以半死状态服务请求。
// 受 KURO_EXIT_ON_UNCAUGHT=0 关闭（默认开启）：清理子进程/PTY 后退出，
// 由外层守护（start-web.mjs / 手动重启）拉起新进程。
let uncaughtCount = 0;
process.on("uncaughtException", (err) => {
  uncaughtCount += 1;
  logger.error(`[uncaughtException] ${err.message}${err.stack ? "\n" + err.stack.split("\n").slice(0, 4).join("\n") : ""}`);
  if (process.env.KURO_EXIT_ON_UNCAUGHT === "0") return;
  if (uncaughtCount > 1) {
    // 已经在退出流程中又抛 —— 直接硬退，避免递归
    process.exit(1);
  }
  logger.error("[uncaughtException] 进程状态不可信，执行受控退出（KURO_EXIT_ON_UNCAUGHT=0 可关闭）");
  try {
    killAllKuroChildren();
    ptyService.closeAll();
  } catch { /* 尽力清理 */ }
  server.close(() => process.exit(1));
  setTimeout(() => process.exit(1), 2000).unref();
});

// P1：SIGTERM 优雅关闭 —— 回收 PTY、Kuro python 子进程与 WS 连接
function shutdown() {
  logger.info("Shutting down — closing PTY sessions...");
  try {
    ptyService.closeAll();
  } catch (err) {
    logger.error(`pty closeAll failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    // 后端审查⑤：杀掉全部 Kuro python 子进程（不再孤儿烧 token）
    const killed = killAllKuroChildren();
    if (killed > 0) logger.info(`Killed ${killed} running Kuro task(s)`);
  } catch (err) {
    logger.error(`kuro killAll failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(PORT, HOST, () => {
  logger.info(`Kuro server running on http://${HOST}:${PORT}（仅本机可达）`);
  logger.info("WebSocket endpoints: /ws/chat, /ws/terminal");
});
