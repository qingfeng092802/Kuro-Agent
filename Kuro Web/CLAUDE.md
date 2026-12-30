# Kuro — 工程开发指南

## 项目简介

Kuro 是自研 Python Agent 内核 + Web 图形工作台：
- `kuro/src/kuro/` 负责单 ReAct 循环（`agent.py`）、OpenAI-compatible SSE 流与取消（`llm.py`）、沙箱工具（`tools.py`）、配置校验与白名单（`config.py`）、JSONL 会话持久化（`sessions.py`）和 NDJSON 桥（`ndjson.py`）。
- `Kuro Web/` 为唯一受维护的前端/BFF 工作台（原单进程原型已归档至 `archive/kuro-web/`）：`server/` 管理进程桥接、项目根访问控制、设置落盘与 PTY 终端；`client/` 基于 Zustand + React 19 提供对话流、按 `toolCallId` 幂等的工具卡片与 IDE 面板。

---

## 技术栈

| 层 | 实现 |
|---|---|
| 内核引擎 | Python 3.11+（零第三方运行依赖；`pytest` 仅测试） |
| 后端 BFF | Node.js 22+ · Express 5 · `ws` · `node-pty` · TypeScript |
| 前端 UI | React 19 · Vite 6 · TypeScript · Tailwind CSS v4 · Zustand 5 |
| 协议适配 | [kuroProtocol.ts](server/src/services/kuroProtocol.ts)（NDJSON ↔ WebSocket） |

> 外部 Claude CLI 与 `@anthropic-ai/claude-agent-sdk` 已下线：服务端不再派生 `spawn("claude")`（相关 CLI 接口返回 `501 FEATURE_DISABLED`），UI「扩展」面板的 MCP / 插件 / Hooks 保留入口并标注「未启用」。

---

## 开发与门禁命令

```bash
pnpm --dir "Kuro Web" dev                # 前端 :5173 (127.0.0.1) + 后端 :3001
pnpm --dir "Kuro Web" lint               # 前后端 tsc --noEmit + scripts/lint-guard.mjs
pnpm --dir "Kuro Web" --filter server test # node --import tsx --test test/*.test.ts
pnpm --dir "Kuro Web" build              # 编译服务端并分包构建前端（单 chunk < 500KB）
python -m pytest kuro/verify -v          # 内核安全、循环、SSE、会话/压缩单测
```

---

## 核心架构与安全规范

1. **配置真源矩阵**：`api_key`、`base_url`、`model` 唯一真源为 `~/.kuro/config.json`（环境变量 `KURO_API_KEY` / `KURO_BASE_URL` / `KURO_MODEL` 优先覆盖）。Web 端写入走 [kuroConfigService.ts](server/src/services/kuroConfigService.ts) -> `atomicWritePrivateFile`（写 tmp -> POSIX `0o600` / Windows `icacls` 仅当前用户 `(F)` -> `rename`）。任意真源存在 `api_key` 时，[kuroAgentService.ts](server/src/services/kuroAgentService.ts) 强制 `KURO_MOCK="0"`。
2. **工作区与项目根边界**：
   - 前端读取仅限 [projectRoots.ts](server/src/services/projectRoots.ts) 注册的项目目录（`realpathSync` 校验，禁止注册盘符根与 `os.homedir()` 本身）；
   - Python 免审批工具（`read_file` / `list_dir` / `glob_files` / `grep_code`）均校验路径不出 `<cwd>` 且屏蔽 `.env` / `credentials*` 等敏感文件；`_child_env` 采用严格白名单。
3. **双端并发与会话竞态隔离**：
   - 每次进程执行生成独立 `runId`（`sessionId` 用于 `abortSessions` 与流隔离，绝不与持久 `conversationId` 冲突）；
   - 后端允许单轮多只读工具 `asyncio.gather`/`as_completed` 并发执行，前端 [wsEventProcessor.ts](client/src/hooks/wsEventProcessor.ts) 按 `toolCallId` 幂等更新状态并附超时清理。
4. **日志可观测性**：[logger.ts](server/src/utils/logger.ts) 统一出口打码凭据与 `~` 替换，支持 `KURO_LOG_FORMAT=json`；内核 `tools.py` 脱敏 `<cwd>` 并上报 `duration_ms`。
