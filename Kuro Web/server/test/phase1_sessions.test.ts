import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { WebSocket } from "ws";

import app from "../src/app.js";
import { setupWebSocket } from "../src/websocket/index.js";
import { registerRoot, unregisterRoot } from "../src/services/projectRoots.js";
import { SessionManager } from "../src/services/sessionManager.js";
import { closeSessionSqlite, getSessionsDbPath } from "../src/services/sessionSqlite.js";
import { killAllKuroChildren } from "../src/services/kuroAgentService.js";

let server: http.Server;
let wsBaseUrl: string;
let tmpDir: string;
let fakeHome: string;
let projectDir: string;
let origKuroHome: string | undefined;
let origKuroEntry: string | undefined;
let origKuroMock: string | undefined;

before(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "kuro-phase1-sess-"));
  fakeHome = path.join(tmpDir, "home");
  projectDir = path.join(tmpDir, "project");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  origKuroHome = process.env.KURO_HOME;
  origKuroEntry = process.env.KURO_ENTRY;
  origKuroMock = process.env.KURO_MOCK;

  process.env.KURO_HOME = fakeHome;
  process.env.KURO_ENTRY = path.resolve(process.cwd(), "..", "..", "kuro", "kuro.py");
  process.env.KURO_MOCK = "1";

  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  const restore = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  restore("KURO_HOME", origKuroHome);
  restore("KURO_ENTRY", origKuroEntry);
  restore("KURO_MOCK", origKuroMock);

  unregisterRoot(projectDir);
  killAllKuroChildren();
  closeSessionSqlite();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fs.rm(tmpDir, { recursive: true, force: true });
});

async function runWsRound(ws: WebSocket, action: string, payload: Record<string, unknown>) {
  const events: { event: string; payload: Record<string, unknown> }[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`WS round timed out on ${action}`)), 10_000);
    const onMsg = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString()) as { event: string; payload: Record<string, unknown> };
      events.push(parsed);
      if (parsed.event === "error") {
        clearTimeout(timer);
        ws.off("message", onMsg);
        reject(new Error(`WS error: ${JSON.stringify(parsed.payload)}`));
      }
      if (parsed.event === "process_close") {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve();
      }
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify({ action, payload }));
  });
  return events;
}

test("WS multi-turn resume persists JSONL readable by SessionManager and compact runs real --compact-only", async () => {
  registerRoot(projectDir);
  const ws = new WebSocket(`${wsBaseUrl}/ws/chat?project=${encodeURIComponent(projectDir)}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  try {
    // Turn 1
    const turn1 = await runWsRound(ws, "send_message", { prompt: "第一轮总结项目" });
    const init1 = turn1.find((e) => e.event === "session_init");
    assert.ok(init1, "missing session_init in turn 1");
    const conversationId = String(init1.payload.conversationId || init1.payload.sessionId || "");
    assert.ok(conversationId.length >= 8, `invalid conversationId: ${conversationId}`);

    // SessionManager lists the persisted Kuro session and reads turn 1 messages
    const mgr = new SessionManager();
    const sessions = await mgr.listSessions(projectDir);
    assert.ok(sessions.some((s) => s.id === conversationId), "persisted session missing in SessionManager.listSessions");
    const msgs1 = await mgr.getSessionMessages(conversationId);
    assert.ok(msgs1.some((m) => m.role === "user" && m.content.includes("第一轮总结项目")));
    assert.ok(msgs1.some((m) => m.role === "assistant"));

    // Turn 2 with conversationId
    const turn2 = await runWsRound(ws, "send_message", {
      prompt: "第二轮继续",
      sessionId: conversationId,
    });
    const init2 = turn2.find((e) => e.event === "session_init");
    assert.equal(init2?.payload.conversationId, conversationId);

    const msgs2 = await mgr.getSessionMessages(conversationId);
    assert.ok(msgs2.some((m) => m.role === "user" && m.content.includes("第二轮继续")));

    // Explicit compact action
    const compactEvents = await runWsRound(ws, "compact", { sessionId: conversationId });
    assert.ok(
      compactEvents.some((e) => e.event === "context_compact"),
      `expected context_compact event, got ${compactEvents.map((e) => e.event).join(",")}`,
    );

    const msgs3 = await mgr.getSessionMessages(conversationId);
    assert.ok(msgs3.some((m) => m.role === "system" && Boolean(m.compactData)));

    // Verify shared SQLite WAL+FTS5 store, search, rename, and cascading delete
    const dbPath = getSessionsDbPath();
    await fs.access(dbPath);
    const ftsHits = await mgr.searchSessions("第一轮总结", projectDir);
    assert.ok(ftsHits.some((h) => h.sessionId === conversationId), "FTS5 trigram search missed session");
    const shortHits = await mgr.searchSessions("继续", projectDir);
    assert.ok(shortHits.some((h) => h.sessionId === conversationId), "Short LIKE search missed session");

    // HTTP search endpoint (must not be shadowed by /:id route)
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const resp = await fetch(`http://127.0.0.1:${addr.port}/api/sessions/search?q=${encodeURIComponent("第一轮总结")}&project=${encodeURIComponent(projectDir)}`);
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as { hits: { sessionId: string }[] };
    assert.ok(body.hits.some((h) => h.sessionId === conversationId));

    assert.equal(await mgr.renameSession(conversationId, "重构标题"), true);
    const renamed = (await mgr.listSessions(projectDir)).find((s) => s.id === conversationId);
    assert.equal(renamed?.summary, "重构标题");

    assert.equal(await mgr.deleteSession(conversationId), true);
    const afterDelHits = await mgr.searchSessions("第一轮总结", projectDir);
    assert.equal(afterDelHits.some((h) => h.sessionId === conversationId), false);
  } finally {
    ws.close();
  }
});

test("KURO_STORAGE=jsonl rollback switch persists and searches JSONL without touching SQLite", async () => {
  const prevStorage = process.env.KURO_STORAGE;
  process.env.KURO_STORAGE = "jsonl";
  const ws = new WebSocket(`${wsBaseUrl}/ws/chat?project=${encodeURIComponent(projectDir)}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  try {
    const round = await runWsRound(ws, "send_message", { prompt: "回滚模式验证关键词 XYZ987" });
    const init = round.find((e) => e.event === "session_init");
    const conversationId = String(init?.payload.conversationId || init?.payload.sessionId || "");
    assert.ok(conversationId.length >= 8);
    const mgr = new SessionManager();
    const hits = await mgr.searchSessions("XYZ987", projectDir);
    assert.ok(hits.some((h) => h.sessionId === conversationId), "JSONL rollback search missed session");
  } finally {
    ws.close();
    if (prevStorage === undefined) delete process.env.KURO_STORAGE;
    else process.env.KURO_STORAGE = prevStorage;
  }
});
