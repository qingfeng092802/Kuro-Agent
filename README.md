# Kuro

**零第三方运行依赖的 Python AI Agent 内核 + 全栈 Web 图形工作台。**

Kuro 将 AI 编程 Agent 的核心执行链路（单 ReAct 循环、HTTP Keep-Alive 流式 SSE 与背压取消、并行只读工具、人工审批 HIL、Windows Job Object 进程树隔离、共享 SQLite WAL+FTS5 会话引擎与上下文压缩）封装为轻量 Python 内核，并通过扁平 NDJSON 协议桥接到 Node.js BFF 与 React 19 工作台，实现从模型推理、工具执行到终端交互的全链路透明可控。

---

## 架构总览

```mermaid
flowchart LR
    subgraph Client["Kuro Web Client (React 19 + Vite 6 + Zustand 5)"]
        UI["对话流 / 代码预览 / UnifiedDiffView"]
        WSProc["wsEventProcessor (幂等状态机 + 终态守卫)"]
        TermUI["xterm.js 集成终端"]
    end

    subgraph BFF["Kuro Web Server (Node.js 22+ / Express 5 / ws)"]
        API["REST API (/api/*, /api/sessions/search)"]
        ChatWS["WebSocket /ws/chat (Origin 校验 + 背压控制)"]
        Proto["kuroProtocol (NDJSON <-> WS 协议适配)"]
        Pool["KuroDaemonPool (常驻复用 + 防风暴降级)"]
        AgentSvc["KuroAgentService (进程生命周期 + 终态守卫)"]
        SqliteNode["sessionSqlite (node:sqlite WAL + FTS5)"]
        Sec["projectRoots + atomicFs (0o600 / icacls)"]
        PTY["PtyService (node-pty + 环境变量白名单)"]
    end

    subgraph Core["Kuro Python Core (Python 3.11+ / 零第三方运行依赖)"]
        Daemon["daemon.py (kuro --daemon 多路复用 Worker)"]
        Bridge["NdjsonBridge (stdout 事件流 / stdin 审批通道)"]
        Loop["Agent 单 ReAct 循环 (只读并发 + 单终态错误)"]
        SSE["OpenAICompatibleClient (http.client Keep-Alive)"]
        Tools["沙箱工具集 (edit_file + Win Job Object)"]
        Store["SessionStore (sqlite3 WAL + FTS5 / JSONL 回滚)"]
    end

    Schema[("kuro/src/kuro/sessions_schema.sql")]

    UI <--> WSProc
    WSProc <--> ChatWS
    UI <--> API
    TermUI <--> PTY
    ChatWS <--> Proto
    Proto <--> AgentSvc
    AgentSvc <--> Pool
    Pool -- "stdio NDJSON" --> Daemon
    Daemon <--> Loop
    AgentSvc -- "KURO_DAEMON=0 回退 spawn" --> Bridge
    Bridge <--> Loop
    Loop <--> SSE
    Loop <--> Tools
    Loop <--> Store
    API <--> Sec
    API <--> SqliteNode
    Store <--> Schema
    SqliteNode <--> Schema
```

### 目录结构

| 路径 | 职责 | 技术栈 |
|---|---|---|
| `kuro/src/kuro/` | Agent 核心内核：单 ReAct 循环（`agent.py`）、`http.client` Keep-Alive SSE 客户端（`llm.py`）、沙箱工具与 Windows Job Object（`tools.py`）、配置校验（`config.py`）、常驻多路复用 Worker（`daemon.py`）、SQLite/JSONL 双模会话（`sessions.py`）、共享 Schema（`sessions_schema.sql`）、NDJSON 桥接（`ndjson.py`） | Python 3.11+（零第三方运行依赖） |
| `kuro/start-web.mjs` | 一键启动脚本：加载本地环境、探测 Python 解释器、自动切换真实模型 / 离线 Mock 模式 | Node.js ESM |
| `Kuro Web/server/` | BFF 服务端：常驻 Daemon 连接池与并发隔离（`kuroDaemonPool.ts`、`kuroAgentService.ts`）、NDJSON↔WS 协议适配（`kuroProtocol.ts`）、`node:sqlite` 会话读/搜/改/删（`sessionSqlite.ts`、`sessionManager.ts`）、项目根目录访问控制、原子私钥落盘、PTY 终端服务 | Node.js 22+（含 `node:sqlite`）· Express 5 · `ws` · `node-pty` · TypeScript |
| `Kuro Web/client/` | 图形化工作台：流式 Markdown 分块渲染与 Thinking 折叠、按 `toolCallId` 幂等的工具卡片与 `UnifiedDiffView`、HIL 审批弹窗、目录树/代码预览/Diff 与集成终端、`content-visibility: auto` 长会话优化 | React 19 · Vite 6 · Tailwind CSS v4 · Zustand 5 |

---

## 核心特性

### 1. 零依赖 Python 内核与常驻多路复用

- **纯标准库 `http.client` Keep-Alive SSE 引擎（`llm.py`）**：基于 `http.client` 复用 HTTP/HTTPS Keep-Alive 连接（`_has_proxy_for` 尊重 `NO_PROXY`）；SSE 线程经 `deque` + `Condition` + `in_flight <= 500` 自适应批处理队列回灌事件循环；`[DONE]` 后执行 64 KB 有界排空；仅收到实质增量后才置 `started = True`，中途未见 `[DONE]` 的 EOF 禁止复用脏连接；支持 HTTP-date `Retry-After` 与即时中断 socket。
- **`kuro --daemon` 常驻 Worker（`daemon.py`、`kuroDaemonPool.ts`）**：多路复用单个 Python 进程承载并发会话，消除冷启动延迟；支持 `10s` 内 `3` 次崩溃防风暴降级与空闲回收（`KURO_DAEMON_IDLE_MS`，默认 `300000`）；`spawnKey` 纳入 `KURO_HOME`/`KURO_STORAGE`/`KURO_ALLOWED_BASE_URLS`/`KURO_API_KEY`/`KURO_BASE_URL`/`KURO_MODEL`/`KURO_MOCK` 摘要；旧 daemon 异步退出不误伤新 run；设置 `KURO_DAEMON=0` 可一键回退一次性 `spawn`。
- **`edit_file` 精确替换与 unified diff**：支持唯一匹配替换与 `replace_all`，检测 `\x00` 拒改二进制、严格 UTF-8 解码、保留 CRLF/LF 行尾与 POSIX 文件权限，经 `os.fsync` 原子落盘并拒绝覆盖符号链接；返回 unified diff 并由前端 `ToolCallCard.tsx` 的 `UnifiedDiffView` 高亮渲染。
- **`MAX_TURNS` 单终态收敛**：`agent.py` 达到 `max_turns` 时仅发射 `error(code="MAX_TURNS")` 并立即 `return`，不再兼发 `done(text="")`，与 `LLM_ERROR`/`MAX_TOKENS_TRUNCATED`/`EMPTY_TOOL_CALLS`/`BUDGET_EXCEEDED` 统一为单终态契约；`kuroAgentService.ts`（`terminalEmitted`）与 `wsEventProcessor.ts`（按活跃 run 作用域 `terminalHandled`）形成跨端终态防重守卫。
- **离线协议验证模式（`--mock`）**：内置确定性两轮 `MockClient`，无 API Key 时端到端验证流式文本、分片 JSON 工具参数拼接、HIL 审批与 usage 统计。

### 2. 安全纵深防御

| 防线层级 | 实现机制 | 对应模块 |
|---|---|---|
| **网络与跨站边界** | 服务端默认仅绑定 `127.0.0.1`；HTTP 与 WebSocket 强制 `Origin` 白名单校验；使用标准 `new URL()` 解析；全局 `X-Content-Type-Options: nosniff`；显式请求体（1 MB）与 WS 帧（1 MB）上限；流式 2 MB 无换行行丢弃防 OOM。 | `server/src/app.ts`、`websocket/index.ts`、`kuroDaemonPool.ts` |
| **供应链与提示词防投毒** | 禁止项目 `.kuro/config.json` 与 `.env` 覆盖 `api_key`/`*_API_KEY`/`*_TOKEN`/`*_SECRET`/`*_PASSWORD`/`*_CREDENTIAL`/`*PROXY`/`base_url`/`system_prompt_file`/`mock`/`max_turns` 等控制项；`base_url` 拒绝内嵌凭据、query/fragment 与非 443 端口；`KURO.md` 强制相对 `<cwd>` 校验并中和分隔符。 | `kuro/src/kuro/config.py`、`agent.py`、`utils/llmClient.ts` |
| **配置与凭据落盘** | 唯一配置真源 `~/.kuro/config.json`；写入经 `withFileLock` + `atomicWriteFile`（同目录临时文件 + POSIX `0o600` / Windows `icacls` + 原子 `rename`）；`sessions` 元数据与 `promptPreview` 自动过滤/脱敏凭据。 | `server/src/utils/atomicFs.ts`、`kuroConfigService.ts`、`sessions.py` |
| **工作区与文件沙箱** | Web 端受限于 `projectRoots`（`realpathSync` 防符号链接逃逸，禁止注册盘符根、`os.homedir()` 及 `.ssh`/`.kuro`/`.aws`/`.gnupg`/`.kube`/`.docker`/`.config`/`.claude` 等敏感子目录）；内核工具拦截设备名变形（`NUL `、`CON.`、`aux .txt`）、NTFS ADS 冒号流与 `.env`/`.envrc`/`*.pem`/`*.key`/`*.pfx`/`*.p12`/`*.jks`/`secrets.*`/`.git/config`；文件创建用 `flag: "wx"` 防 TOCTOU。 | `projectRoots.ts`、`websocket/index.ts`、`routes/files.ts`、`tools.py` |
| **进程树隔离与终端安全** | `execute_command` 在 Windows 使用零依赖 `ctypes` Job Object（`CREATE_SUSPENDED` 创建、`assign` 入 Job 后经 `CreateToolhelp32Snapshot`/`ResumeThread` 恢复，启用 `KILL_ON_JOB_CLOSE` 与 `ActiveProcessLimit=128`），实现零逃逸进程树回收与防 fork bomb；POSIX 使用 `start_new_session=True` + `os.killpg`；stdout/stderr 各自封顶 `MAX_OUTPUT_CHARS * 4`；命令与 `node-pty` 均走环境变量白名单。 | `kuro/src/kuro/tools.py`、`kuroAgentService.ts`、`ptyService.ts` |
| **HIL 审批归属与脱敏** | 权限请求 ID 为全量 128-bit `uuid.uuid4().hex`（`perm_` 前缀），`permission_response` 强制校验 `run_id` 归属；输出自动将工作区路径脱敏为 `<cwd>`（`@lru_cache` 预编译正则）；日志支持 `KURO_LOG_FORMAT=json` 与 `run_id` 追踪。 | `daemon.py`、`ndjson.py`、`tools.py`、`logger.ts` |

### 3. 共享 SQLite 会话引擎与本地性能指标

- **双端共享 SQLite（WAL + FTS5）**：Python `sqlite3` 与 Node `node:sqlite` 同源执行 `kuro/src/kuro/sessions_schema.sql`，共享 `~/.kuro/sessions/kuro_sessions.db`（`sessions`/`messages`/`runs`/`messages_fts` trigram 全文索引与增删改触发器）。`>= 3` 字符查询走 FTS5 trigram，`< 3` 字符自动回退转义 `LIKE`。
- **兼容与一键回滚**：历史 `.jsonl` 会话在打开时自动按需迁移至 SQLite 且保留原文件不删；Web 端支持列表合并、重命名、级联删除与 `GET /api/sessions/search?q=&project=&limit=`；设置 `KURO_STORAGE=jsonl` 可一键回滚至 JSONL 模式。

同机、同输入本地热路径实测对比（来源 `docs/MODIFICATION_REPORT.md`，不含外部 LLM API 网络延迟）：

| 热路径基准 | 重构前基线 | 重构后实测 | 倍率 | 关键手段 |
|---|---|---|---|---|
| SSE 线程 → 事件循环有界队列（10,000 items） | 5,806.64 ms | 6.85 ms | 847.7x | `deque` + `Condition` + 自适应批处理 |
| 前端工具状态查询（200x / 500x5） | 6.65 ms | 0.02 ms | ~332x | `toolStates` Map 索引 |
| `chatStore.updateToolCall`（200x / 500x5） | 8.42 ms | 0.30 ms | 28.1x | `toolCallOwner` 索引 + `slice()` 局部共享 |
| `_redact_cwd`（500x / 17.4 KB） | 264.07 ms | 21.51 ms | 12.3x | `@lru_cache` 预编译正则 + 未命中短路 |
| `SessionStore.append_message`（500x 含 flush） | 159.26 ms | 15.13 ms | 10.5x | `begin_batch()`/`end_batch()` 复用句柄 |
| `_glob_files(**/*.py)`（命中 200） | 746.72 ms | 298.63 ms | 2.5x | `with os.scandir` + 延迟 `resolve()` |
| Markdown 流式分块（13,200 字符 / 60 ticks） | 全文重解析 | 3.13 ms | >100x（尾段） | 闭合块 `memo(<MarkdownChunk />)` 缓存 |

### 4. 已知边界（未实现项）

- Windows Job Object 仅提供内核级进程树回收与活跃进程上限，不替代文件系统/网络级 OS 沙箱（如 AppContainer / Restricted Token / Linux Landlock + seccomp）；POSIX 暂未启用多线程 `preexec_fn`。
- 前端消息列表当前采用 CSS 原生 `content-visibility: auto` 降低超长会话渲染开销，未引入 DOM 窗口虚拟列表。
- `kuroProtocol.ts` 暂保留遗留 PascalCase 工具名映射层，统一版本号单 Schema 协议未实施。

---

## 快速开始

### 环境要求

- **Python**：3.11+（内核零第三方运行依赖；`pytest` 仅用于测试）
- **Node.js**：22+（使用内置 `node:sqlite`；本次验证环境为 Node v24.18.0 与 Python 3.13.12）与 **pnpm** 10+（首次编译 `node-pty` 需系统 C++ 构建工具）

### 方式一：一键启动 Web 工作台

```bash
cd "Kuro Web"
pnpm install
cd ..
node kuro/start-web.mjs
```

启动后访问前端 `http://127.0.0.1:5173`（后端 `http://127.0.0.1:3001`）。未配置 API Key 时自动进入 `KURO_MOCK=1` 离线演示模式；在 Web 设置页配置真实 Key 后原子落盘至 `~/.kuro/config.json`。

### 方式二：直接运行 Python 内核 CLI

```bash
# 离线 Mock 验证（无需 API Key）
python kuro/kuro.py --mock --ndjson -p "总结当前项目"

# 连接真实模型并启用 SQLite 持久化会话
export KURO_API_KEY="sk-..."
python kuro/kuro.py --cwd . --session-id demo_sess_01 -p "分析项目目录结构"
python kuro/kuro.py --cwd . --session-id demo_sess_01 --resume -p "继续补充核心模块说明"
python kuro/kuro.py --cwd . --session-id demo_sess_01 --resume --compact-only --ndjson

# 常驻 Worker 模式（Web BFF 默认启用）
python kuro/kuro.py --daemon
```

### 常用运行开关与配置优先级

配置优先级（高 -> 低）：CLI 参数 > 环境变量 > `~/.kuro/config.json` > 内置默认值（`https://api.deepseek.com` / `deepseek-chat`）。

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `KURO_STORAGE` | `sqlite` | 设为 `jsonl` 一键回滚至 JSONL 会话存储 |
| `KURO_DAEMON` | 按需启用 | 设为 `0` 一键回滚至每次运行一次性 `spawn` |
| `KURO_DAEMON_IDLE_MS` | `300000` | 常驻 Worker 空闲回收时间（毫秒） |
| `KURO_HOME` | 用户主目录 | 覆盖 `.kuro/` 配置与会话根目录 |
| `KURO_ALLOWED_BASE_URLS` | 内置白名单 | 扩展允许的 HTTPS 模型 API 域名 |
| `KURO_LOG_FORMAT` | `text` | 设为 `json` 输出结构化日志 |

---

## 开发与验证门禁

当前实测基线（详见 `docs/MODIFICATION_REPORT.md`）：

- Python 内核单测：**36/36 OK**
- Node BFF 单测：**21/21 pass**
- 前后端类型检查与工程守卫（`web-lint`）：**PASS**
- 生产构建（`web-build`）：**PASS**

```bash
# Python 内核单测（零依赖 unittest；若已安装 pytest 可改用 python -m pytest kuro/verify -v）
PYTHONPATH=kuro/src python -m unittest discover -s kuro/verify -v

# Kuro Web 服务端单测
pnpm --dir "Kuro Web" --filter server test

# 前后端类型检查与工程守卫
pnpm --dir "Kuro Web" lint

# 生产构建（前端分包校验）
pnpm --dir "Kuro Web" --filter client build
```

---

## 致谢

Kuro 的扁平流式事件协议与上下文预算配置思路参考了 MIT 协议开源项目 [PaiCLI-Python](https://github.com/itwanger/PaiCLI-Python)；在此基础上，Kuro 独立实现了零第三方依赖的流式内核、多层级安全纵深防线、常驻 Daemon 与共享 SQLite 会话引擎、NDJSON↔WebSocket 桥接协议及全栈 Web 图形工作台。
