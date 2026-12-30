/**
 * End-to-end contract check for the Kuro -> Kuro bridge.
 *
 * Run with Node >= 22:
 *   node --experimental-strip-types verify/bridge-check.mjs
 *
 * It spawns the real Python core in mock mode, feeds every NDJSON event
 * through the REAL TypeScript protocol adapter, and asserts the resulting
 * WebSocket vocabulary matches what useWebSocket.ts consumes.
 * No API key and no npm install required.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const kuroRoot = path.resolve(here, "..");
const protocolPath = path.resolve(
  here,
  "../../Kuro Web/server/src/services/kuroProtocol.ts"
);

const { mapKuroEvent } = await import(pathToFileURL(protocolPath).href);

function runKuro(prompt, permissionDecision = "allow") {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.env.KURO_PYTHON || "python",
      [
        path.join(kuroRoot, "kuro.py"),
        "--mock",
        "--ndjson",
        "-p",
        prompt,
        "--cwd",
        kuroRoot,
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    );

    const raw = [];
    const mapped = [];
    let replied = false;
    let stderr = "";

    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      const ev = JSON.parse(line);
      raw.push(ev);
      for (const item of mapKuroEvent(ev, { sessionId: "check", durationMs: 42 })) {
        mapped.push(item);
      }
      if (ev.type === "permission_request" && !replied) {
        replied = true;
        child.stdin.write(
          JSON.stringify({
            type: "permission_response",
            id: ev.id,
            decision: permissionDecision,
          }) + "\n"
        );
      }
    });

    child.stderr.on("data", (buf) => {
      stderr += buf.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ raw, mapped, replied, code, stderr }));
  });
}

const REQUIRED_EVENTS = [
  "session_init",
  "assistant_thinking",
  "assistant_text",
  "tool_use_start",
  "tool_input_complete",
  "tool_use_result",
  "new_turn",
  "context_usage",
  "task_complete",
];

console.log("[1/3] 标准 ReAct 链路映射");
const normal = await runKuro("总结这个项目");
assert.equal(normal.code, 0, `python 退出码异常: ${normal.stderr}`);
const names = normal.mapped.map((item) => item.event);
for (const required of REQUIRED_EVENTS) {
  assert.ok(names.includes(required), `缺少 WS 事件: ${required}`);
}
const toolStart = normal.mapped.find((item) => item.event === "tool_use_start");
assert.equal(toolStart.payload.toolName, "LS", "snake_case -> PascalCase 映射失败");
const toolResult = normal.mapped.find((item) => item.event === "tool_use_result");
assert.match(toolResult.payload.result, /kuro\.py/, "工具结果未回灌");
assert.equal(toolResult.payload.isError, false);
const usage = normal.mapped.find((item) => item.event === "context_usage");
const totalInput =
  usage.payload.usage.input_tokens +
  usage.payload.usage.cache_read_input_tokens +
  usage.payload.usage.cache_creation_input_tokens;
assert.equal(totalInput, 120, "usage 字段映射导致上下文计数不一致");
const complete = normal.mapped.find((item) => item.event === "task_complete");
assert.equal(complete.payload.numTurns, 2);
assert.equal(complete.payload.costUsd, undefined, "P0 不应编造费用数字");
console.log(`      OK: ${names.length} 个 WS 事件，工具映射 list_dir -> LS`);

console.log("[2/3] HIL 权限确认 → 允许");
const allowed = await runKuro("写文件测试权限", "allow");
assert.ok(allowed.replied, "未收到 permission_request");
assert.ok(
  allowed.mapped.some((item) => item.event === "permission_request"),
  "permission_request 未映射"
);
const allowedResult = allowed.mapped.find((item) => item.event === "tool_use_result");
assert.equal(allowedResult.payload.isError, false, "允许后工具仍报错");
assert.match(allowedResult.payload.result, /已写入/);
console.log("      OK: 前端审批回写 stdin 后工具正常执行");

console.log("[3/3] HIL 权限确认 → 拒绝");
const denied = await runKuro("写文件测试权限", "deny");
const deniedResult = denied.mapped.find((item) => item.event === "tool_use_result");
assert.equal(deniedResult.payload.isError, true, "拒绝后未回灌错误");
assert.match(deniedResult.payload.result, /拒绝/);
console.log("      OK: 拒绝决策回灌给模型，链路未中断");

const smokeFile = path.join(kuroRoot, "verify", "_kuro_smoke.txt");
if (existsSync(smokeFile)) unlinkSync(smokeFile);

console.log("\n全部通过：Python 内核 NDJSON -> TS 协议映射 -> Kuro WS 事件契约一致。");
