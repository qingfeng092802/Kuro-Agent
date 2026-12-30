/**
 * Stage 3 Part 2 tests: Resident daemon multiplexing (`KURO_DAEMON=1`)
 * and one-click rollback to one-shot spawn (`KURO_DAEMON=0`).
 */

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const REAL_KURO_ENTRY = path.join(REPO_ROOT, "kuro", "kuro.py");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kuro-daemon-bff-"));
const workDir = path.join(tmpRoot, "workspace");
fs.mkdirSync(workDir, { recursive: true });

process.env.KURO_HOME = path.join(tmpRoot, "kuro_home");
process.env.KURO_ENTRY = REAL_KURO_ENTRY;
process.env.KURO_MOCK = "1";

const { KuroAgentService, killAllKuroChildren } = await import("../src/services/kuroAgentService.js");
const { kuroDaemonPool } = await import("../src/services/kuroDaemonPool.js");
const { SystemService } = await import("../src/services/systemService.js");

after(() => {
  killAllKuroChildren();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function runOnce(
  service: InstanceType<typeof KuroAgentService>,
  prompt: string
): Promise<{ events: Array<Record<string, unknown>>; code: number | null }> {
  const events: Array<Record<string, unknown>> = [];
  let targetRunId = "";
  let settled = false;

  const done = new Promise<{ events: Array<Record<string, unknown>>; code: number | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`Timed out waiting for run (${prompt})`));
      }
    }, 15_000);

    const onEvent = (ev: Record<string, unknown>) => {
      if (targetRunId && ev?.sessionId === targetRunId) events.push(ev);
    };
    const onError = (err: { sessionId?: string; code?: string; message?: string }) => {
      if (targetRunId && err?.sessionId === targetRunId && !settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(new Error(`${err?.code || "ERR"}: ${err?.message || "unknown"}`));
      }
    };
    const onClose = (payload: { sessionId?: string; code?: number | null }) => {
      if (targetRunId && payload?.sessionId === targetRunId && !settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve({ events, code: payload.code ?? null });
      }
    };
    const eventNames = ["session_init", "assistant_text", "task_complete"] as const;
    const cleanup = () => {
      for (const name of eventNames) service.off(name, onEvent);
      service.off("error", onError);
      service.off("close", onClose);
    };

    for (const name of eventNames) service.on(name, onEvent);
    service.on("error", onError);
    service.on("close", onClose);
  });

  targetRunId = await service.start({
    projectPath: workDir,
    prompt,
  });

  return done;
}

test("KURO_DAEMON=1 multiplexes concurrent runs on a single resident worker", async () => {
  const prev = process.env.KURO_DAEMON;
  process.env.KURO_DAEMON = "1";
  try {
    const svc = new KuroAgentService();
    const [r1, r2] = await Promise.all([
      runOnce(svc, "hello daemon 1"),
      runOnce(svc, "hello daemon 2"),
    ]);

    assert.equal(r1.code, 0);
    assert.equal(r2.code, 0);
    assert.ok(r1.events.length > 0);
    assert.ok(r2.events.length > 0);
    assert.equal(kuroDaemonPool.activeCount(), 0);
  } finally {
    if (prev === undefined) delete process.env.KURO_DAEMON;
    else process.env.KURO_DAEMON = prev;
  }
});

test("KURO_DAEMON=0 rolls back cleanly to one-shot spawn mode", async () => {
  const prev = process.env.KURO_DAEMON;
  process.env.KURO_DAEMON = "0";
  try {
    killAllKuroChildren();
    const svc = new KuroAgentService();
    const res = await runOnce(svc, "hello oneshot");
    assert.equal(res.code, 0);
    assert.ok(res.events.length > 0);
    assert.equal(kuroDaemonPool.activeCount(), 0);
  } finally {
    if (prev === undefined) delete process.env.KURO_DAEMON;
    else process.env.KURO_DAEMON = prev;
  }
});

test("service.abort(runId) cancels inflight daemon run without affecting peer run and exposes daemon status", async () => {
  const prev = process.env.KURO_DAEMON;
  process.env.KURO_DAEMON = "1";
  try {
    const svc = new KuroAgentService();
    let runAId = "";
    let runBId = "";
    let closeACode: number | null = null;
    let closeBCode: number | null = null;
    let peerCompleted = false;

    let resolvePermA!: () => void;
    let resolveCloseA!: () => void;
    let resolveCloseB!: () => void;
    const permA = new Promise<void>((r) => { resolvePermA = r; });
    const closeA = new Promise<void>((r) => { resolveCloseA = r; });
    const closeB = new Promise<void>((r) => { resolveCloseB = r; });

    svc.on("permission_request", (payload: { sessionId?: string }) => {
      if (runAId && payload?.sessionId === runAId) resolvePermA();
    });
    svc.on("task_complete", (payload: { sessionId?: string }) => {
      if (runBId && payload?.sessionId === runBId) peerCompleted = true;
    });
    svc.on("close", (payload: { sessionId?: string; code?: number | null }) => {
      if (runAId && payload?.sessionId === runAId) {
        closeACode = payload.code ?? null;
        resolveCloseA();
      } else if (runBId && payload?.sessionId === runBId) {
        closeBCode = payload.code ?? null;
        resolveCloseB();
      }
    });

    // Run A blocks on permission_request ("写文件" triggers write_file in MockClient)
    runAId = await svc.start({ projectPath: workDir, prompt: "写文件 abort target" });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Timed out waiting for permission_request")), 8000);
      permA.then(() => { clearTimeout(t); resolve(); });
    });

    // Start concurrent peer run B on the same resident daemon
    runBId = await svc.start({ projectPath: workDir, prompt: "hello peer" });
    assert.equal(svc.abort(runAId), true);

    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Timed out waiting for closeA/closeB")), 8000);
      Promise.all([closeA, closeB]).then(() => { clearTimeout(t); resolve(); });
    });

    assert.equal(closeACode, 130);
    assert.equal(closeBCode, 0);
    assert.equal(peerCompleted, true);
    assert.equal(kuroDaemonPool.activeCount(), 0);

    const sysInfo = await new SystemService().getAgentInfo();
    assert.ok(sysInfo.daemon);
    assert.equal(sysInfo.daemon.running, true);
    assert.equal(typeof sysInfo.daemon.pid, "number");
    assert.equal(sysInfo.daemon.activeRuns, 0);
    assert.ok(sysInfo.daemon.completedRuns >= 2);
    assert.equal(sysInfo.daemon.degraded, false);
  } finally {
    if (prev === undefined) delete process.env.KURO_DAEMON;
    else process.env.KURO_DAEMON = prev;
  }
});
