# Kuro

> 本地自研 Python AI Agent 内核 + Node/React 图形化工作台，让 ReAct 推理、并行工具调用、HIL 审批与上下文压缩全过程透明可视。

Kuro 由两部分组成：
- `kuro/`：零第三方依赖的 Python (>= 3.11) Agent 内核（OpenAI-compatible 流式 SSE、沙箱工具执行、HIL 审批、LLM 上下文压缩与 `~/.kuro/sessions` 持久化）。
- `Kuro Web/`：React 19 + Vite + Express + WebSocket (ws) 工作台，通过 NDJSON 事件流与 Python 内核通信，提供代码预览、Diff、PTY 终端与设置面板。

---

## 核心能力

| 模块 | 说明 |
|---|---|
| **实时 ReAct 对话流** | Token 级流式输出与 Thinking 折叠；多只读工具并行执行并按 `tool_call_id` 精确配对展示 |
| **HIL 权限确认** | 写文件与执行命令须经过人工审批（60s 超时自动拒绝），支持随时 `abort` 整树终止 |
| **会话持久化与 `/compact`** | 按 `~/.kuro/sessions/<project-hash>/<session-id>.jsonl` 落盘，支持多轮 `--resume`、分支分叉与真实上下文摘要压缩 |
| **安全沙箱与配置统一** | 工具严格限制在工作区内（拦截 symlink 逃逸与凭据文件）、子进程环境变量白名单；配置统一存 `~/.kuro/config.json`（POSIX `0o600` / Windows 仅当前用户 ACL） |
| **IDE 辅助与 PTY 终端** | 目录树、代码高亮预览、Diff 视图与集成 `xterm.js` + `node-pty` 终端 |
| **可观测性** | 全链路 `run_id` / `session_id` 关联、工具耗时 `duration_ms` 与 `<cwd>` 脱敏、支持 `KURO_LOG_FORMAT=json` 脱敏结构化日志 |

> 注：已全面移除外部 `claude` CLI 与 `@anthropic-ai/claude-agent-sdk` 依赖；右侧「扩展」面板中的 MCP / 插件 / Hooks 保留入口并标注「未启用」。

---

## 环境要求

| 依赖 | 最低版本 | 说明 |
|---|---|---|
| Python | 3.11+ | 运行 `kuro/` 内核（标准库实现，无需 pip 安装运行期依赖；单测需 `pytest`） |
| Node.js | 20.x / 22.x LTS | 运行 `Kuro Web` 服务端与工具脚本（`bridge-check.mjs` 需 Node 22+） |
| pnpm | 10.x | `Kuro Web` workspace 包管理 |
| C++ 构建工具 | — | 仅首次编译 `node-pty` 时需要（Windows 需 VS Build Tools，macOS 需 Xcode CLI） |

---

## 快速启动

### 方式一：一键启动 Kuro Web（推荐）

在仓库根目录安装一次前端/后端依赖后直接运行：

```bash
cd "Kuro Web"
pnpm install
cd ..
node kuro/start-web.mjs
```

- 前端：`http://127.0.0.1:5173`（仅绑定本机回环）
- 后端：`http://127.0.0.1:3001`
- 若未配置任何 API Key，启动器自动启用 `KURO_MOCK=1` 供离线演示；在 Web 设置页填写真实 Key 或写入 `~/.kuro/config.json` 后会自动覆盖清除 Mock 粘滞状态。

### 方式二：直跑 Python 内核 CLI

```bash
# 离线 Mock 验证
python kuro/kuro.py --mock --ndjson -p "总结当前项目"

# 真实模型单次运行与持久化恢复
export KURO_API_KEY="sk-..."
python kuro/kuro.py --cwd /path/to/repo --session-id my_sess_01 -p "分析目录结构"
python kuro/kuro.py --cwd /path/to/repo --session-id my_sess_01 --resume -p "继续补充细节"
python kuro/kuro.py --cwd /path/to/repo --session-id my_sess_01 --resume --compact-only --ndjson
```

---

## 配置优先级与密钥安全

**优先级（高 → 低）**：
1. **显式传参 / CLI 参数**（`--api-key`、`--base-url`、`--model`、`--max-budget-tokens`）
2. **进程环境变量**（`KURO_API_KEY` / `DEEPSEEK_API_KEY`、`KURO_BASE_URL`、`KURO_MODEL`、`KURO_ALLOWED_BASE_URLS`）
3. **用户主目录配置** `~/.kuro/config.json`（Web 设置页 `POST /api/system/kuro-config` 原子写入，自动锁为仅当前用户可读）
4. **内置默认值**（`https://api.deepseek.com` / `deepseek-chat`）

> **供应链保护**：项目工作区内的 `.env` 与 `.kuro/config.json` 中的敏感键（`*_API_KEY`、`*_TOKEN`、`KURO_BASE_URL`）会被内核主动忽略；`base_url` 仅接受 `https:` 且主机名位于 `KURO_ALLOWED_BASE_URLS` 白名单内。

---

## 常用开发与验证命令

```bash
# Python 内核安全、循环、SSE 与会话回归测试
python -m pytest kuro/verify -v

# NDJSON -> WebSocket 协议端到端契约检查
node --experimental-strip-types kuro/verify/bridge-check.mjs

# Kuro Web 后端单元测试、静态检查与生产构建
pnpm --dir "Kuro Web" --filter server test
pnpm --dir "Kuro Web" lint
pnpm --dir "Kuro Web" build

# 实机 WS 全链路回归（需先启动服务）
node kuro/verify/ws-check.cjs
```

---

## 目录结构

```
Kuro Cli/
├── kuro/                     # Python 自研 Agent 内核
│   ├── kuro.py               # CLI / NDJSON 入口
│   ├── start-web.mjs         # 一键联调启动器
│   ├── src/kuro/             # agent.py / llm.py / tools.py / config.py / sessions.py / ndjson.py
│   └── verify/               # pytest 与 bridge/ws 验证脚本
├── Kuro Web/                 # React + Node Web 工作台
│   ├── client/               # Vite + React 19 + Zustand + Tailwind v4
│   └── server/               # Express 5 + ws + node-pty + node:test 套件
└── archive/
    └── kuro-web/             # 已归档冻结的原单进程 Python Web 原型
```
