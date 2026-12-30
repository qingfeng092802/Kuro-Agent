/**
 * Live WebSocket check against the running Kuro dev server with KURO_ENGINE=1.
 *
 *   node kuro/verify/ws-check.cjs
 *
 * Requires: `node kuro/start-web.mjs` (or `KURO_ENGINE=1 KURO_MOCK=1 pnpm dev`).
 * Verifies the full path: browser-shaped WS message -> chatHandler ->
 * KuroAgentService -> Python core -> NDJSON -> protocol mapping -> WS events.
 */

const assert = require("node:assert/strict");
const path = require("node:path");

const kuroRoot = path.resolve(__dirname, "..");
const webRoot = path.resolve(
  __dirname,
  "../../Kuro Web"
);
const WebSocket = require(path.join(webRoot, "server", "node_modules", "ws"));

function session(prompt, permissionDecision = "allow") {
  return new Promise((resolve, reject) => {
    const url = `ws://localhost:3001/ws/chat?project=${encodeURIComponent(kuroRoot)}`;
    const ws = new WebSocket(url);
    const events = [];
    let answered = false;
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`WS 会话超时，已收到事件: ${events.map((e) => e.event).join(",")}`));
    }, 25000);

    ws.on("open", () => {
      ws.send(
        JSON.stringify({
          action: "send_message",
          payload: { prompt, runMode: "default" },
        })
      );
    });

    ws.on("message", (buffer) => {
      const msg = JSON.parse(buffer.toString());
      events.push(msg);

      if (msg.event === "permission_request" && !answered) {
        answered = true;
        ws.send(
          JSON.stringify({
            action: "permission_response",
            payload: {
              requestId: msg.payload.requestId,
              decision: permissionDecision,
            },
          })
        );
      }

      if (msg.event === "process_close") {
        clearTimeout(timer);
        ws.close();
        resolve({ events, answered });
      }
      if (msg.event === "error") {
        clearTimeout(timer);
        ws.close();
        reject(new Error(`后端返回错误: ${JSON.stringify(msg.payload)}`));
      }
    });

    ws.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

(async () => {
  console.log("[1/3] 真实 WS：标准 ReAct 链路");
  const normal = await session("总结这个项目");
  const names = normal.events.map((item) => item.event);
  for (const required of [
    "session_init",
    "assistant_thinking",
    "assistant_text",
    "tool_use_start",
    "tool_use_result",
    "new_turn",
    "context_usage",
    "task_complete",
    "process_close",
  ]) {
    assert.ok(names.includes(required), `缺少 WS 事件: ${required}`);
  }
  const start = normal.events.find((item) => item.event === "tool_use_start");
  assert.equal(start.payload.toolName, "LS", "工具名映射未生效");
  const result = normal.events.find((item) => item.event === "tool_use_result");
  assert.match(result.payload.result, /kuro\.py/, "工具结果未回灌");
  console.log(`      OK: ${names.length} 个事件，list_dir -> LS`);

  console.log("[2/3] 真实 WS：HIL 允许");
  const allowed = await session("写文件测试权限", "allow");
  assert.ok(allowed.answered, "未收到 permission_request");
  const allowedResult = allowed.events.find(
    (item) => item.event === "tool_use_result"
  );
  assert.equal(allowedResult.payload.isError, false);
  console.log("      OK: 审批确认后工具执行成功");

  console.log("[3/3] 真实 WS：HIL 拒绝");
  const denied = await session("写文件测试权限", "deny");
  const deniedResult = denied.events.find(
    (item) => item.event === "tool_use_result"
  );
  assert.equal(deniedResult.payload.isError, true);
  assert.match(deniedResult.payload.result, /拒绝/);
  console.log("      OK: 拒绝后错误回灌，会话正常收尾");

  const fs = require("node:fs");
  const smoke = path.join(kuroRoot, "verify", "_kuro_smoke.txt");
  if (fs.existsSync(smoke)) fs.unlinkSync(smoke);

  console.log("\n全部通过：Web 端 -> Kuro 内核 -> Web 端 全链路可用。");
})().catch((error) => {
  console.error(`\n失败: ${error.message}`);
  process.exit(1);
});
