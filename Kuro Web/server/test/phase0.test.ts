import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import crypto from "node:crypto";
import { WebSocket } from "ws";

import { EventEmitter } from "events";
import app from "../src/app.js";
import { setupWebSocket } from "../src/websocket/index.js";
import { handleChatConnection, type AgentBackend } from "../src/websocket/chatHandler.js";
import { registerRoot, unregisterRoot } from "../src/services/projectRoots.js";
import { TeamService } from "../src/services/teamService.js";
import { McpService } from "../src/services/mcpService.js";
import { PluginService } from "../src/services/pluginService.js";

let server: http.Server;
let baseUrl: string;
let wsBaseUrl: string;
let tmpDir: string;
let regProjectDir: string;
let unregProjectDir: string;
let mockKuroPy: string;
let origKuroEntry: string | undefined;

before(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "kuro-phase0-"));
  regProjectDir = path.join(tmpDir, "reg-project");
  unregProjectDir = path.join(tmpDir, "unreg-project");
  mkdirSync(regProjectDir, { recursive: true });
  mkdirSync(unregProjectDir, { recursive: true });
  writeFileSync(path.join(regProjectDir, "hello.txt"), "hello registered", "utf-8");
  writeFileSync(path.join(unregProjectDir, "secret.txt"), "secret unregistered", "utf-8");

  // Fake Kuro NDJSON entry for abort-resend race regression test
  mockKuroPy = path.join(tmpDir, "mock_kuro.py");
  await fs.writeFile(
    mockKuroPy,
    [
      "import sys, json, time, pathlib",
      "args = sys.argv[1:]",
      "prompt = ''",
      "if '-p' in args:",
      "    prompt = args[args.index('-p') + 1]",
      "print(json.dumps({'type': 'run_start', 'model': 'mock-model', 'context_window': 128000}), flush=True)",
      "if prompt.startswith('slow'):",
      "    print(json.dumps({'type': 'text_delta', 'text': 'slow-start'}), flush=True)",
      "    time.sleep(10)",
      "else:",
      "    # Cross window where aborted process finishes taskkill and emits close",
      "    time.sleep(0.35)",
      "    # Extract attached relative path if present and verify file was NOT deleted by aborted close",
      "    content = 'fast-ok'",
      "    if '.claude/attachments/' in prompt:",
      "        rel = [tok.rstrip(')') for tok in prompt.split() if '.claude/attachments/' in tok][-1]",
      "        rel = rel.split('：')[-1]",
      "        p = pathlib.Path(rel)",
      "        content = p.read_text(encoding='utf-8') if p.is_file() else 'MISSING_ATTACHMENT'",
      "    print(json.dumps({'type': 'text_delta', 'text': content}), flush=True)",
      "    print(json.dumps({'type': 'done', 'total_turns': 1, 'usage': {'input_tokens': 10, 'output_tokens': 5}}), flush=True)",
    ].join("\n"),
    "utf-8"
  );

  origKuroEntry = process.env.KURO_ENTRY;
  process.env.KURO_ENTRY = mockKuroPy;

  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

  registerRoot(regProjectDir);
});

after(async () => {
  if (origKuroEntry === undefined) delete process.env.KURO_ENTRY;
  else process.env.KURO_ENTRY = origKuroEntry;
  unregisterRoot(regProjectDir);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("attachments: POST /upload & DELETE /:id properly await async FS and return metadata", async () => {
  const form = new FormData();
  form.append("file", new Blob(["attachment body"], { type: "text/plain" }), "note.txt");

  const uploadRes = await fetch(
    `${baseUrl}/api/attachments/upload?project=${encodeURIComponent(regProjectDir)}`,
    { method: "POST", body: form }
  );
  assert.equal(uploadRes.status, 200);
  const meta = (await uploadRes.json()) as Record<string, unknown>;
  assert.equal(typeof meta.id, "string", "Expected AttachmentMeta.id (not empty {} from missing await)");
  assert.match(String(meta.serverPath), /^\.claude\/attachments\/.+\.txt$/);

  const diskPath = path.join(regProjectDir, String(meta.serverPath));
  assert.equal(existsSync(diskPath), true, "Uploaded attachment must exist on disk");

  const delRes = await fetch(
    `${baseUrl}/api/attachments/${encodeURIComponent(String(meta.id))}?project=${encodeURIComponent(regProjectDir)}`,
    { method: "DELETE" }
  );
  assert.equal(delRes.status, 200);
  assert.equal(existsSync(diskPath), false, "Deleted attachment must be removed from disk");
});

test("projectRoots: rejects drive root & os.homedir(), allows normal subdirectories", async () => {
  const home = os.homedir();
  const root = path.parse(home).root;

  assert.throws(() => registerRoot(home), /forbidden|禁止|root/i);
  assert.throws(() => registerRoot(root), /forbidden|禁止|root/i);

  const treeHome = await fetch(`${baseUrl}/api/files/tree?path=${encodeURIComponent(home)}`);
  assert.equal(treeHome.status, 403);

  const normalSub = path.join(tmpDir, "normal-sub-root");
  mkdirSync(normalSub, { recursive: true });
  registerRoot(normalSub);
  unregisterRoot(normalSub);
});

test("routes: /files/search and project-scoped endpoints reject unregistered or missing project", async () => {
  const searchUnreg = await fetch(
    `${baseUrl}/api/files/search?path=${encodeURIComponent(unregProjectDir)}&query=secret`
  );
  assert.equal(searchUnreg.status, 403);

  const searchMissing = await fetch(`${baseUrl}/api/files/search?query=secret`);
  assert.equal(searchMissing.status, 400);

  for (const endpoint of [
    `/api/memory/auto?project=${encodeURIComponent(unregProjectDir)}`,
    `/api/skills?project=${encodeURIComponent(unregProjectDir)}`,
    `/api/agents?project=${encodeURIComponent(unregProjectDir)}`,
    `/api/workflows?project=${encodeURIComponent(unregProjectDir)}`,
    `/api/hooks?scope=project&project=${encodeURIComponent(unregProjectDir)}`,
  ]) {
    const res = await fetch(`${baseUrl}${endpoint}`);
    assert.equal(res.status, 403, `Expected 403 for ${endpoint}, got ${res.status}`);
  }

  for (const endpoint of [
    "/api/memory/auto",
    "/api/workflows",
    "/api/hooks?scope=project",
  ]) {
    const res = await fetch(`${baseUrl}${endpoint}`);
    assert.equal(res.status, 400, `Expected 400 when project omitted on ${endpoint}, got ${res.status}`);
  }

  const userHooks = await fetch(`${baseUrl}/api/hooks?scope=user`);
  assert.equal(userHooks.status, 200);
});

test("teamService: getMessages blocks sibling directory prefix bypass", async () => {
  const svc = new TeamService();
  await assert.rejects(
    () => svc.getMessages("valid-team", "../inboxes-backup/secret"),
    (err: Error & { statusCode?: number }) => err.statusCode === 400 || /Invalid|非法/i.test(err.message)
  );
});

test("mcpService & pluginService: reject CLI --flag injection before spawning", async () => {
  const mcp = new McpService();
  const plugin = new PluginService();

  await assert.rejects(() => mcp.addServerJson("--help", "{}"), (e: Error & { code?: string }) => e.code === "INVALID_NAME");
  await assert.rejects(() => mcp.addServerJson("valid", "{}", "--evil"), (e: Error & { code?: string }) => e.code === "INVALID_NAME");
  await assert.rejects(() => mcp.removeServer("--version"), (e: Error & { code?: string }) => e.code === "INVALID_NAME");
  await assert.rejects(() => plugin.installPlugin("--help"), (e: Error & { code?: string }) => e.code === "INVALID_NAME");
  await assert.rejects(() => plugin.installPlugin("valid", "--evil"), (e: Error & { code?: string }) => e.code === "INVALID_NAME");
  await assert.rejects(() => plugin.uninstallPlugin("--all"), (e: Error & { code?: string }) => e.code === "INVALID_NAME");
  await assert.rejects(() => plugin.togglePlugin("-x", true), (e: Error & { code?: string }) => e.code === "INVALID_NAME");
});

test("chatHandler deterministic race: stale aborted close/text does not touch session 2 or its attachments", async () => {
  const attachDir = path.join(regProjectDir, ".claude", "attachments");
  mkdirSync(attachDir, { recursive: true });
  const id1 = crypto.randomUUID();
  const id2 = crypto.randomUUID();
  const file1 = `.claude/attachments/${id1}.txt`;
  const file2 = `.claude/attachments/${id2}.txt`;
  const abs1 = path.join(regProjectDir, file1);
  const abs2 = path.join(regProjectDir, file2);
  await fs.writeFile(abs1, "ATT1", "utf-8");
  await fs.writeFile(abs2, "ATT2", "utf-8");

  class FakeBackend extends EventEmitter implements AgentBackend {
    active = new Set<string>();
    seq = 0;
    async start(): Promise<string> {
      const sid = `kuro_fake_${++this.seq}_${crypto.randomUUID().slice(0, 8)}`;
      this.active.add(sid);
      queueMicrotask(() => this.emit("session_init", { sessionId: sid, model: "fake" }));
      return sid;
    }
    abort(sid: string): boolean {
      const existed = this.active.delete(sid);
      return existed;
    }
    abortAll(): number {
      const n = this.active.size;
      this.active.clear();
      return n;
    }
    isBusy(): boolean {
      return this.active.size > 0;
    }
    resolvePermission(): boolean {
      return true;
    }
  }

  class FakeWs extends EventEmitter {
    OPEN = 1;
    readyState = 1;
    sent: Array<{ event: string; payload: Record<string, unknown> }> = [];
    send(raw: string) {
      this.sent.push(JSON.parse(raw));
    }
  }

  const fakeBackend = new FakeBackend();
  const fakeWs = new FakeWs();
  handleChatConnection(fakeWs as unknown as WebSocket, regProjectDir, () => fakeBackend);

  // 1. Start Turn 1 with att1
  fakeWs.emit("message", Buffer.from(JSON.stringify({
    action: "send_message",
    payload: { prompt: "first", attachmentPaths: [file1] },
  })));
  await new Promise((r) => setTimeout(r, 20));
  const init1 = fakeWs.sent.find((m) => m.event === "session_init");
  assert.ok(init1);
  const sid1 = String(init1.payload.sessionId);

  // 2. Abort Turn 1 (process still finishing async kill, close hasn't arrived yet)
  fakeWs.emit("message", Buffer.from(JSON.stringify({ action: "abort", payload: {} })));
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(fakeWs.sent.some((m) => m.event === "aborted" && m.payload.sessionId === sid1));

  // 3. Immediately start Turn 2 with att2
  fakeWs.emit("message", Buffer.from(JSON.stringify({
    action: "send_message",
    payload: { prompt: "second", attachmentPaths: [file2] },
  })));
  await new Promise((r) => setTimeout(r, 20));
  const init2 = fakeWs.sent.find((m) => m.event === "session_init" && m.payload.sessionId !== sid1);
  assert.ok(init2);
  const sid2 = String(init2.payload.sessionId);

  // 4. Old process emits late stale stdout/error/close while Turn 2 is running
  fakeBackend.emit("assistant_text", { sessionId: sid1, text: "STALE_TEXT" });
  fakeBackend.emit("error", { sessionId: sid1, code: "STALE", message: "STALE_ERR" });
  fakeBackend.emit("close", { sessionId: sid1, code: 1 });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(fakeWs.sent.some((m) => m.payload.sessionId === sid1 && m.event === "assistant_text"), false, "Stale assistant_text must be dropped");
  assert.equal(fakeWs.sent.some((m) => m.payload.sessionId === sid1 && m.event === "error"), false, "Stale error must be dropped");
  assert.equal(fakeWs.sent.some((m) => m.payload.sessionId === sid1 && m.event === "process_close"), false, "Stale process_close must be dropped");
  assert.equal(existsSync(abs1), false, "Aborted Turn 1 attachment must still be cleaned up on sid1 close");
  assert.equal(existsSync(abs2), true, "Turn 2 attachment MUST NOT be deleted by Turn 1 close");

  // 5. Turn 2 continues normally and finishes cleanly
  fakeBackend.emit("assistant_text", { sessionId: sid2, text: "TURN2_OK" });
  fakeBackend.emit("task_complete", { sessionId: sid2, numTurns: 1, durationMs: 5 });
  fakeBackend.emit("close", { sessionId: sid2, code: 0 });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(fakeWs.sent.some((m) => m.event === "assistant_text" && m.payload.text === "TURN2_OK"), true);
  assert.equal(fakeWs.sent.some((m) => m.event === "task_complete" && m.payload.sessionId === sid2), true);
  assert.equal(fakeWs.sent.some((m) => m.event === "process_close" && m.payload.sessionId === sid2), true);
  assert.equal(existsSync(abs2), false, "Turn 2 attachment cleaned up after Turn 2 close");
  fakeWs.emit("close");
});

test("chatHandler race: abort then immediate send_message does not lose attachments or abort turn 2", async () => {
  const attachDir = path.join(regProjectDir, ".claude", "attachments");
  mkdirSync(attachDir, { recursive: true });
  const id1 = crypto.randomUUID();
  const id2 = crypto.randomUUID();
  const file1 = `.claude/attachments/${id1}.txt`;
  const file2 = `.claude/attachments/${id2}.txt`;
  await fs.writeFile(path.join(regProjectDir, file1), "FIRST_ATT", "utf-8");
  await fs.writeFile(path.join(regProjectDir, file2), "SECOND_ATT_SURVIVED", "utf-8");

  const ws = new WebSocket(`${wsBaseUrl}/ws/chat?project=${encodeURIComponent(regProjectDir)}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
  ws.on("message", (raw) => {
    events.push(JSON.parse(raw.toString()));
  });

  const waitFor = async (pred: (ev: { event: string; payload: Record<string, unknown> }) => boolean, timeoutMs = 5000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = events.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for WS event; seen=${JSON.stringify(events)}`);
  };

  // Turn 1: slow task with att1
  ws.send(JSON.stringify({
    action: "send_message",
    payload: { prompt: "slow task 1", attachmentPaths: [file1] },
  }));
  const init1 = await waitFor((e) => e.event === "session_init");
  const sid1 = String(init1.payload.sessionId);

  // Abort turn 1 and IMMEDIATELY send turn 2 with att2 before old process emits close
  ws.send(JSON.stringify({ action: "abort", payload: {} }));
  await waitFor((e) => e.event === "aborted");
  ws.send(JSON.stringify({
    action: "send_message",
    payload: { prompt: "fast task 2", attachmentPaths: [file2] },
  }));

  const init2 = await waitFor((e) => e.event === "session_init" && e.payload.sessionId !== sid1);
  const sid2 = String(init2.payload.sessionId);

  const done2 = await waitFor((e) => e.event === "task_complete" && e.payload.sessionId === sid2, 6000);
  assert.ok(done2, "Turn 2 must emit task_complete");

  // Turn 1's close must NOT be forwarded as process_close interrupting turn 2
  const staleCloseIndex = events.findIndex(
    (e) => e.event === "process_close" && e.payload.sessionId === sid1
  );
  assert.equal(staleCloseIndex, -1, "Stale aborted process_close must not be forwarded");

  const textsForSid2 = events
    .filter((e) => e.event === "assistant_text" && e.payload.sessionId === sid2)
    .map((e) => String(e.payload.text))
    .join("");
  assert.equal(textsForSid2, "SECOND_ATT_SURVIVED", "Turn 2 attachment must survive Turn 1 close cleanup");

  // Wait for turn 2 to exit normally and clean att2
  await waitFor((e) => e.event === "process_close" && e.payload.sessionId === sid2, 4000);
  ws.close();
});
