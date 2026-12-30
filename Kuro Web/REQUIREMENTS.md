# Kuro — 系统规格与契约说明

> 状态：已收敛至自研 Python 内核（`kuro/`）+ Node/React 工作台（`Kuro Web/`）

---

## 1. 架构概览

```
Browser (React 19 · Zustand · xterm.js)
  ├── HTTP REST (:5173 Vite -> :3001 Express, 仅回环)
  └── WebSocket (/ws/chat, /ws/terminal)
         └── chatHandler.ts (runId / conversationId / HIL / 附件隔离)
                └── KuroAgentService.ts (env 白名单 / 整树终止 / 并发上限)
                       └── python kuro/kuro.py --ndjson (OpenAI-compatible SSE + 工具沙箱 + 会话持久化)
```

- 原 `kuro-web/` 单进程版本已归档冻结于 `archive/kuro-web/`。
- 外部 Claude CLI 模块（MCP CLI、插件安装/市场、Hooks、doctor/update）已按 `FEATURE_DISABLED (501)` 下线，前端保留「未启用」说明。

---

## 2. WebSocket 事件协议（`/ws/chat`）

### 客户端 → 服务端（`action`）

| `action` | `payload` | 说明 |
|---|---|---|
| `send_message` | `{ prompt, sessionId?, forkSession?, model?, baseUrl?, effort?, runMode?, maxBudget?, maxBudgetTokens?, apiKey?, attachmentPaths? }` | 发送对话轮次；带有效 `sessionId` 且非 fork 时执行 `--resume` |
| `compact` | `{ sessionId, instructions?, apiKey?, baseUrl? }` | 调用 `--compact-only` 对话摘要压缩并写 `compact_boundary` |
| `abort` | `{}` | 整树终止当前 `activeSessionId` 进程并广播 `aborted` |
| `permission_response` | `{ requestId, decision: "allow" \| "deny", reason?, alwaysAllow? }` | 回写 HIL 审批结果到对应子进程 `stdin` |

### 服务端 → 客户端（`event`）

| `event` | 关键 `payload` 字段 | 说明 |
|---|---|---|
| `session_init` | `{ sessionId, conversationId, runId?, model, contextWindow? }` | `sessionId` 隔离当次进程流，`conversationId` 持久化供续接 |
| `new_turn` | `{ sessionId }` | 切换新 ReAct 轮次气泡 |
| `assistant_thinking` / `assistant_text` | `{ sessionId, thinking \| text }` | 思考/正文流式增量 |
| `tool_use_start` / `tool_input_complete` | `{ sessionId, toolName, toolCallId, toolInput }` | 工具调用开始与参数补全（映射自 `snake_case` 工具名） |
| `tool_use_result` | `{ sessionId, toolCallId, result, isError, durationMs? }` | 按 `toolCallId` 幂等匹配更新卡片状态与耗时 |
| `permission_request` / `permission_timeout` | `{ sessionId, requestId, toolName?, toolInput?, decisionReason? }` | 危险工具审批与 60s 超时提醒 |
| `context_usage` | `{ sessionId, usage }` | 每轮上下文与缓存 token 统计（已扣减重复计数） |
| `context_compact` | `{ sessionId, compact_metadata: { preTokens, postTokens } }` | 上下文压缩事件（配合流式摘要正文形成分割线） |
| `task_complete` | `{ sessionId, runId?, usage, numTurns, durationMs }` | 本次运行完成 |
| `aborted` / `process_close` / `error` | `{ sessionId, runId?, code?, message? }` | 中止、子进程退出与错误事件 |

---

## 3. 核心 REST API

| 分组 | 关键端点 | 说明与边界 |
|---|---|---|
| 配置与系统 | `GET/POST /api/system/kuro-config` | 读写 `~/.kuro/config.json`（`GET` 脱敏，`base_url` 过白名单，原子写 + `0o600`/ACL） |
|  | `GET /api/system/model`、`GET /api/system/auth-status` | 返回实际生效模型与鉴权状态（环境 > `~/.kuro/config.json`） |
|  | `POST /api/system/claude-test`、`GET/POST /api/system/proxy` | 连通性测试（白名单 SSRF 防护）与独立 `proxy.json` 管理 |
| 会话管理 | `GET /api/sessions`、`GET /api/sessions/:id/messages`、`PATCH/DELETE /api/sessions/:id` | 同时检索 `~/.kuro/sessions` 与历史 `~/.claude/projects` |
| 项目资源 | `/api/files/*`、`/api/memory/*`、`/api/skills/*`、`/api/agents/*`、`/api/workflows/*`、`/api/attachments/*` | 全部执行 `assertInRegisteredRoot` / `assertSafeSegment` / `isSubPath` 校验 |
| 已下线 CLI | `POST/DELETE /api/mcp/*`、`POST/DELETE/PATCH /api/plugins/*`、`POST /api/marketplace/*` | 先校验参数安全再统一返回 `501 FEATURE_DISABLED` |
