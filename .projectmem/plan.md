# Kuro Cli — plan

> Editable **intent** file: ideas + plans — what we *mean to do*.
> This is NOT the event log. `events.jsonl` -> `summary.md` records what
> *happened*; this file records what we *intend*. The AI reads it at
> session start and edits it directly (like `PROJECT_MAP.md`): add ideas
> and plans, check items off, move done work down to Shipped. Plans are
> never logged as events.

## Ideas
- 收敛双套 Web 前端与遗留 `claude` CLI 服务，统一以 `kuro/` 内核为中心。

## Active plans
_No pending plans — Phases 0, 1, and 2 completed and verified._

## Next
- 所有既定 Phase 0–2 均已闭环完成并通过总验证矩阵。

## Someday / maybe
- 为 `kuro/` 接入轻量 MCP Client 与完整价格表计费。

## Shipped
### Phase 0 — P0 止血（安全与阻断 Bug）— 已完成验证
- [x] `kuro/src/kuro/tools.py`: 修复 `glob_files` 路径穿越、`grep_code` 敏感文件旁路、`_child_env` 严格白名单与 `_execute_command` 取消泄漏
- [x] `Kuro Web/client/vite.config.ts`: `server.host` 改回 `127.0.0.1`
- [x] `Kuro Web/server/src/routes/files.ts` & `projectRoots.ts`: `/files/search` 加根校验，禁注册盘符/主目录根
- [x] `Kuro Web/server/src/routes/{memory,skills,agents,workflows,hooks}.ts`: 强制校验 `?project=` 在已注册根内（未传拒绝 `process.cwd()` 回退）
- [x] `Kuro Web/server/src/services/{teamService,mcpService,pluginService}.ts`: 修复 `getMessages` 前缀绕过与 CLI `--flag` 注入
- [x] `Kuro Web/server/src/routes/attachments.ts`: `/upload` 与 `/:id` 补全 `async/await`
- [x] `Kuro Web/server/src/websocket/chatHandler.ts` & `useWebSocket.ts`: 修复 `abort` 后重发旧进程 `close` 覆盖新会话竞态与补 `case "aborted":`
- [x] `archive/kuro-web/server.py`: 修复静态路径前缀绕过（`is_relative_to`）与 `_read_json` Content-Length DoS

### Phase 1 — P1 核心正确性与配置/会话对齐 — 已完成验证
- [x] `kuro/src/kuro/agent.py` & `useWebSocket.ts` & `wsEventProcessor.ts` & `ToolCallCard.tsx`: 修复 `max_turns<=0` 崩溃、并行只读执行与按 `tool_call_id` 幂等配对（含超时兜底）、卡片 `path` 与错误展开显示
- [x] `kuro/src/kuro/llm.py` & `config.py`: 修复 HTTP 200 非 SSE 静默、取消阻塞与配置类型/范围校验
- [x] `kuroAgentService.ts` & `SettingsPage.tsx` & `routes/system.ts` & `kuroConfigService.ts`: 清除有 key 时的 `KURO_MOCK=1` 粘滞，移除失效 `claude-settings` 写入并统一配置真源矩阵与 Windows ACL/0o600
- [x] `kuro/src/kuro/sessions.py` & `sessionManager.ts` & `InputBar.tsx`: 实现会话持久化（`--session-id`/`--resume`）、真实 `/compact` 与 `context_window` 同步
- [x] `archive/kuro-web/` 归档与根目录临时目录清理（D1=A）
- [x] 下线全部 `spawn("claude")` 面板与 CLI 路由返回 501，UI 保留「未启用」说明（D2=A）

### Phase 2 — P2 测试、CI 与工程收敛 — 已完成验证
- [x] 补充 `kuro/verify/test_*.py`（24 pytest 用例，含 Windows UTF-8 NDJSON 管道回归）与 `Kuro Web/server/test/*.test.ts`（17 `node:test` 用例）
- [x] 修复 `pnpm lint`（`tsc --noEmit` + `scripts/lint-guard.mjs`）、移除 unused `rehype-raw` & 冗余 `client/pnpm-lock.yaml`、补充 `.gitignore` 保护 `.env`、Vite `PrismAsyncLight` + `manualChunks` 拆包（最大 JS chunk < 500kB）、配置 `.github/workflows/ci.yml`
- [x] 补齐全链路 `run_id`、`duration_ms`、`<cwd>` 脱敏、`KURO_LOG_FORMAT=json`、Windows UTF-8 管道强制编码（`cli.py` + `kuroAgentService.ts`）与非敏感运行快照 `kuro_run_summary`，更新 `README.md`/`CLAUDE.md`/`REQUIREMENTS.md`/`.env.example`
