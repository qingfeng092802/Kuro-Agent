import { WebSocketServer, type WebSocket } from "ws";
import type { Server } from "http";
import { handleChatConnection } from "./chatHandler.js";
import { handleTerminalConnection } from "./terminalHandler.js";
import { logger } from "../utils/logger.js";
import { registerRoot, isInRegisteredRoot } from "../services/projectRoots.js";
import { isInsideRootReal } from "../utils/pathUtils.js";
import { realpathSync } from "fs";
import fs from "fs/promises";
import os from "os";
import path from "path";

// Track liveness per socket without mutating the WebSocket object
const aliveMap = new WeakMap<WebSocket, boolean>();

const PING_INTERVAL = 30_000; // 30 s — keeps idle connections alive

/** P0-1b：WS 握手 Origin 白名单 —— 恶意网页无法从用户浏览器发起跨站 WS 连接 */
const ALLOWED_WS_ORIGINS = new Set<string>([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
  ...(process.env.KURO_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
]);

function verifyOrigin(req: { headers: Record<string, string | string[] | undefined> }): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== "string") return true; // 非浏览器客户端（无 Origin）
  return ALLOWED_WS_ORIGINS.has(origin);
}

function isInsideHome(target: string): boolean {
  return isInsideRootReal(os.homedir(), target);
}

const SENSITIVE_HOME_DIRS = new Set([
  ".ssh", ".kuro", ".aws", ".gnupg", ".kube", ".docker", ".config", ".claude",
]);

function isSensitiveHomeSubdir(target: string): boolean {
  const home = (() => {
    const resolved = path.resolve(os.homedir());
    try { return realpathSync(resolved); } catch { return resolved; }
  })();
  const realTarget = (() => {
    const resolved = path.resolve(target);
    try { return realpathSync(resolved); } catch { return resolved; }
  })();
  const rel = path.relative(
    process.platform === "win32" ? home.toLowerCase() : home,
    process.platform === "win32" ? realTarget.toLowerCase() : realTarget
  );
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const firstSeg = rel.split(path.sep)[0].toLowerCase();
  return SENSITIVE_HOME_DIRS.has(firstSeg);
}

export function setupWebSocket(server: Server) {
  const wss = new WebSocketServer({
    server,
    // P1：显式帧上限（ws 默认 100MiB，超大帧可打爆内存）
    maxPayload: 1 * 1024 * 1024,
  });

  // ── Heartbeat: ping every 30 s, terminate if no pong received ──
  const heartbeatTimer = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (aliveMap.get(ws) === false) {
        ws.terminate();
        return;
      }
      aliveMap.set(ws, false);
      ws.ping();
    });
  }, PING_INTERVAL);
  heartbeatTimer.unref();

  wss.on("close", () => clearInterval(heartbeatTimer));
  server.on("close", () => wss.close());

  // Prevent unhandled 'error' event from crashing the process when the HTTP
  // server fails to bind (e.g. EADDRINUSE). The real error is handled in index.ts.
  wss.on("error", (err) => {
    logger.error(`WebSocket server error: ${err.message}`);
  });

  wss.on("connection", async (ws: WebSocket, req) => {
    // P0-1b：握手后 Origin 复核 —— 非白名单来源直接拒绝
    if (!verifyOrigin(req)) {
      logger.warn(`WS connection rejected (bad origin): ${req.headers.origin ?? "none"}`);
      ws.close(4403, "Origin not allowed");
      return;
    }

    // Mark as alive; pong handler refreshes it
    aliveMap.set(ws, true);
    ws.on("pong", () => aliveMap.set(ws, true));

    const parsed = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsed.pathname || "";

    logger.info(`WS connection: ${pathname}`);

    if (pathname === "/ws/chat") {
      const project = parsed.searchParams.get("project") || "";
      // P0-1c：打开的项目注册为可访问根（content/attachments 校验基准）
      // 后端审查⑤：注册前异步校验目录真实存在且为目录
      if (project) {
        const st = await fs.stat(project).catch(() => null);
        if (!st || !st.isDirectory()) {
          logger.warn(`WS chat project not found on disk: ${project}`);
          ws.close(4404, "project directory not found");
          return;
        }
        try {
          registerRoot(project);
        } catch {
          logger.warn(`WS chat project forbidden as root: ${project}`);
          ws.close(4403, "forbidden project root");
          return;
        }
      }
      handleChatConnection(ws, project);
    } else if (pathname === "/ws/terminal") {
      const id = parsed.searchParams.get("id") || `term_${Date.now()}`;
      const cwd = parsed.searchParams.get("cwd") || process.cwd();
      // P0-1c：终端 cwd 必须位于已注册根或非敏感用户子目录（防止 ~/.ssh / ~/.kuro 被注册）
      const alreadyRegistered = isInRegisteredRoot(cwd);
      const cwdAllowed = alreadyRegistered || (isInsideHome(cwd) && !isSensitiveHomeSubdir(cwd));
      if (!cwdAllowed) {
        logger.warn(`Terminal cwd not allowed: ${cwd}`);
        ws.close(4403, "cwd not registered");
        return;
      }
      if (!alreadyRegistered) {
        try {
          registerRoot(cwd);
        } catch {
          logger.warn(`Terminal cwd forbidden as root: ${cwd}`);
          ws.close(4403, "forbidden project root");
          return;
        }
      }
      handleTerminalConnection(ws, id, cwd);
    } else {
      ws.close(4004, "Unknown endpoint");
    }
  });

  logger.info("WebSocket server ready");
  return wss;
}
