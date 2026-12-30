# Kuro 全栈性能重构与安全漏洞修复修改文档

- **日期**：2026-12-30
- **范围**：`kuro/src/kuro/`（9 个文件）、`Kuro Web/server/src/`（13 个文件）、`Kuro Web/client/src/`（6 个文件），合计 **28 个源码文件**
- **约束遵循**：零新增 Python/npm 运行时依赖、保持既有 JSONL 会话格式与跨端协议向后兼容、保留 `kuro/verify` 既有测试契约
- **仓库状态说明**：当前工作区未初始化 `.git` 仓库；本轮修改均在原文件上做外科手术式就地更新，未改动 `archive/`、`_ref/` 与 `stageshow/` 目录

---

## 一、核心结论与实测性能对比

按照 Amdahl's Law，端到端 Agent 延迟由外部 LLM API 网络与首字生成（TTFT，秒级）主导，无法通过本地代码将云端推理整体提速 100 倍；本次优化聚焦于本地 CPU、线程切换、文件系统 syscall、内存上限与前端重渲染热路径。

同机、同输入条件下的实测前后对比如下：

| 热路径基准 | 重构前基线 | 重构后实测 | 实测倍率 | 关键手段 |
| --- | --- | --- | --- | --- |
| SSE 线程 → 事件循环有界队列（10,000 items，`in_flight <= 500`） | 5,806.64 ms（尾部超时） | **6.85 ms** | **847.7×** | `deque` + `Condition` + `call_soon_threadsafe` 自适应批处理 |
| 前端工具状态查询（200× / 500×5 工具） | 6.65 ms | **0.02 ms** | **~332×** | `toolStates` Map 索引替代 `messages.flatMap().find()` |
| `chatStore.updateToolCall`（200× / 500×5 消息） | 8.42 ms | **0.30 ms** | **28.1×** | `toolCallOwner` 索引 + `slice()` 局部结构共享，消除 99% `React.memo` 失效 |
| `_redact_cwd`（500× / 17.4 KB 输出） | 264.07 ms | **21.51 ms** | **12.3×** | `@lru_cache` 按 `cwd` 预编译正则 + 未命中子串短路 |
| `SessionStore.append_message`（500× 含 per-write `flush`） | 159.26 ms | **15.13 ms** | **10.5×** | `begin_batch()`/`end_batch()` 复用持久文件句柄（不 flush 时为 2.88 ms / 55×） |
| `_glob_files(**/*.py)`（命中 200） | 746.72 ms | **298.63 ms** | **2.5×** | `with os.scandir` 释放句柄 + 字符串相对路径 + 命中后再 `resolve()` |
| Markdown 流式分块（13,200 字符 / 60 ticks） | 每 tick 全文 O(N²) 重解析 | **3.13 ms**（末块 **9/13,200 字符**） | **>100×**（长文尾段解析量） | 闭合顶层块 `memo(<MarkdownChunk />)` 缓存，仅尾部活跃块重解析 |
| `done` / `compact` NDJSON 长会话载荷 | 携带全量 `messages`，超 2 MB 被静默丢弃 | 移除 `messages` 字段 | **消除挂死** | 恒定百字节级输出 |

> 上述倍率均来自本机 Python 3.13.12 与 Node.js v24.18.0 实跑基准脚本，不包含外部模型 API 网络延迟。

---

## 二、分层修改明细

### 2.1 Layer 1 — Python 内核（`kuro/src/kuro/`，9 个文件）

| 文件（当前行数） | 关联编号 | 修改前问题 | 本次修改内容 |
| --- | --- | --- | --- |
| `kuro/src/kuro/llm.py`（693） | PERF、HANG-04、BUG-08、BUG-09 | 每条 SSE 行调用 `run_coroutine_threadsafe` + 0.5s 轮询，高并发下线程切换瓶颈严重且关闭时可能吞掉 `None`/`LLMError`；`[DONE]` 后无界 `response.read()`；空心跳块提前置 `started=True` 禁用合法重试；中途 EOF 未见 `[DONE]` 被当正常结束并可能复用脏连接；忽略 `NO_PROXY` 与 HTTP-date `Retry-After`；预建未使用的 `urllib.request.Request`。 | 1. 改为 `deque` + `Condition` + `in_flight <= _QUEUE_MAXSIZE(500)` 自适应批处理队列 + `call_soon_threadsafe`（`critical=True` 保证终止与错误信号永不丢弃）；低频流量 0 ms 延迟，高频流量自动合批。<br>2. `finally` 同时中断 `conn.sock` 与 `response.fp.raw._sock`，避免 `http.client` 唤醒盲区；保持线程名 `kuro-sse` 确保取消即退出。<br>3. 预解析 `urlsplit` 与 Keep-Alive 请求头；`_has_proxy_for` 支持 `NO_PROXY`；新增 `_parse_retry_after` 支持 HTTP-date。<br>4. `[DONE]` 后有界排空 `_MAX_DRAIN_BYTES = 65_536`；仅收到实质内容（排除空/null `content`）才置 `started = True`；未见 `[DONE]` 的中途 EOF 严禁复用连接并抛错；`HTTPError` 关闭响应句柄。 |
| `kuro/src/kuro/tools.py`（751） | PERF、SEC-05、DATA-01、DATA-02 | `_redact_cwd` 每次 `resolve()` syscall 且多轮 `.replace()`；`_resolve` 未去尾随空格/点（`NUL `、`CON.`、`aux .txt` 绕过 Windows 设备名检测）；`Tool.execute` 对未 resolve 的 `raw_target` 判 `[高危]`；`_read_file` 全量读取后才切片易 OOM；`_edit_file` 用 `errors="replace"` + 通用换行符转换会损坏二进制/非法 UTF-8/CRLF；`_atomic_write_text` 无 `fsync` 且丢失 `+x` 权限、未拒写符号链接；`_glob_files` 未用 `with` 关闭 `os.scandir` 且逐项 `resolve()`；`_grep_code` 每次新建 `ThreadPoolExecutor` 且无 ReDoS 限制；`_execute_command` 在 Windows 忽略 `start_new_session`、无输出上限且中文易乱码。 | 1. `_build_cwd_redactor` 用 `@lru_cache(maxsize=64)` 预编译正则 + 未命中快速短路。<br>2. `_resolve` 使用 `part.strip(" .").split(".")[0].strip(" ")` 拦截设备名变形；扩充 `_SENSITIVE_FILE_RE`（增加 `.envrc`、`*.pfx`/`*.p12`/`*.jks`、`secrets.(json\|ya?ml\|toml)`、`.git/config`）；`Tool.execute` 先 `_resolve` 再判高危标签。<br>3. `_read_bounded_text` 二进制受限读取 `MAX_READ_BYTES`；`_edit_file` 检测 `\x00` 拒改二进制、严格 UTF-8 解码、保留 CRLF/LF 行尾与 POSIX 文件权限；`_atomic_write_text` 增加 `os.fsync` 并拒绝覆盖符号链接。<br>4. `_glob_files` 使用 `with os.scandir`、字符串相对路径、先匹配/过滤敏感名再 `resolve()`；`_grep_code` 复用模块级 `_GREP_POOL`，字面量走 `in` 快速路径，限制 `MAX_GREP_PATTERN_CHARS=256` 与 `MAX_GREP_LINE_CHARS=4000`；`_list_dir` 捕获破损软链 `OSError`。<br>5. `_execute_command` 在 Windows 传 `CREATE_NEW_PROCESS_GROUP` 并支持 `utf-8`/`gb18030` 容错解码；`_read_stream_capped` 将 stdout/stderr 各自封顶为 `MAX_OUTPUT_CHARS * 4`；`finally` 用 `asyncio.shield` 整树终止且重抛 `CancelledError`。 |
| `kuro/src/kuro/agent.py`（656） | HANG-01、SEC-01、BUG-01~07 | `done` 与 `compact_session` 载荷包含全量 `messages`，长会话超 2 MB 被 BFF 静默丢弃；`_trim_to_target` 未清理孤儿 `role="tool"`；`_compact_with_summary` 二次裁剪误传压缩前旧 `before`、忽略 `tool_calls` 摘要、无总长度上限且无迟滞保护；`_merge_tool_delta` 忽略 `last_index` 且覆盖而非拼接分片工具名；`KURO.md` 读取无路径边界保护且可自带 `=====` 逃逸；并发只读工具取消未 `gather` 回收。 | 1. 移除 `done` 与 `compact_session` 中的 `messages` 字段。<br>2. `_trim_to_target` 首尾清理孤儿 `role="tool"` 消息。<br>3. `_compact_with_summary` 纳入 `tool_calls` 摘要、按 `available_input_budget * 1.5`（上限 60k 字符）截断、二次裁剪改传 `rebuilt_tokens`；`Agent.run` 增加 `last_compact_tokens * 1.15` 迟滞保护。<br>4. `_merge_tool_delta` 启用 `last_index` 且 `function["name"]` 改为 `+=` 拼接。<br>5. `_build_system_prompt` 强制校验 `system_prompt_file` 相对路径不出 `<cwd>`，并将 `=====` 替换为 `＝=＝=＝`。<br>6. 并发只读工具 `finally` 增加 `await asyncio.gather(*pending, return_exceptions=True)`。<br>7. `Agent.run` 入口调用 `session_store.begin_batch()`，`finally` 调用 `end_batch()`。 |
| `kuro/src/kuro/sessions.py`（380） | PERF、BUG-10、BUG-11 | 每次写入重复 `open/write/close`；`_locate_existing` 跨项目目录通配查找易泄露同 ID 会话；`_read_last_uuid` 末尾超过 16 KB 回退全量读整文件；`load_messages` 全量 `read_text()`；`append_meta` 过滤漏掉 `token`/`password`/`credential`；`promptPreview` 未脱敏。 | 新增 `begin_batch()`/`end_batch()`/`batch_writer()`（批内复用句柄，批外单次写即关防 Windows `WinError 32`）；移除 `_locate_existing` 跨目录 glob；`_read_last_uuid` 改 64 KB 反向块扫描；`load_messages` 改流式逐行读取；使用 `_SENSITIVE_META_RE` 精准过滤敏感键并对 `promptPreview` 脱敏 `sk-...`/`Bearer ...`。 |
| `kuro/src/kuro/config.py`（224） | SEC-01、SEC-06 | 项目 `.kuro/config.json` 可覆盖 `system_prompt_file`、`mock`、`max_turns` 等控制项；项目 `.env` 漏拦 `*_SECRET`/`*_PASSWORD`/`*_CREDENTIAL` 与 `*PROXY`；`base_url` 未禁内嵌凭据、query/fragment 与非 443 端口；`_read_env_file` 非对称去引号。 | 建立 `_PROJECT_DENY_JSON_KEYS` / `_PROJECT_DENY_ENV_KEYS` / `_PROJECT_DENY_SUFFIXES` / `_PROJECT_DENY_NAMES` 封堵投毒字段；`base_url` 校验拒绝 `username`/`password`、`query`/`fragment` 与非 443 端口；校验 `system_prompt_file` 禁止绝对路径、盘符和 `..`；修复 `_read_env_file` 对称剥离成对引号。 |
| `kuro/src/kuro/daemon.py`（260） | SEC-02、HANG-05 | 权限请求 ID 仅 32-bit（`hex[:8]`）；`permission_response` 不校验 `run_id` 归属；stdin 读整行后才限长且队列无界；`call_soon_threadsafe` 在循环关闭时未捕获 `RuntimeError`；热路径每事件递归执行 `json_safe`。 | 权限 ID 升级为全量 128-bit `uuid.uuid4().hex`；`permission_response` 若携带 `run_id` 则强制校验匹配 `owner_run`；`_DaemonIO` 按 `readline(2MB + 1)` 流式丢弃超限行、加 `Semaphore(256)` 背压并捕获 `RuntimeError`；`emit` 直走 `json.dumps(payload)`（仅 `TypeError` 时回退 `json_safe`）；`finally` 中关闭 `session_store`。 |
| `kuro/src/kuro/ndjson.py`（80） | P2 | `approval()` 为单次 `queue.get()` 60s 超时，噪音行可无限续命；权限 ID 仅 32-bit。 | 改用绝对 deadline（`time.monotonic() + 60.0`）并升级权限 ID 为全量 128-bit `uuid.uuid4().hex`。 |
| `kuro/src/kuro/cli.py`（202） | P2 | 双重调用 `load_config()`；help 宣称支持 stdin 但未读取；退出未显式关闭 `session_store`。 | `_run_ndjson`/`_run_plain` 复用 `main()` 已加载的 `config`；非 TTY 且无 `-p` 时读取 `sys.stdin`；退出前关闭 `session_store`。 |
| `kuro/src/kuro/types.py`（162） | P2 | `Message._cached_tokens` 变更后永不失效，且对 `tool_calls` 调 `str()`（Python repr）而非紧凑 JSON。 | 增加 `_cached_key = (content_len, len(tool_calls))` 自动失效缓存，并改用 `json.dumps(..., separators=(",", ":"))` 估算 token。 |

---

### 2.2 Layer 2 — Node BFF 服务端（`Kuro Web/server/src/`，13 个文件）

| 文件（当前行数） | 关联编号 | 修改前问题 | 本次修改内容 |
| --- | --- | --- | --- |
| `services/kuroDaemonPool.ts`（444） | HANG-02、HANG-05、BUG-13 | 裸 `readline` 在遇到无换行巨行时先吃满 V8 堆内存；`spawnKey` 缺少运行期 env 维度导致热 Daemon 持有旧密钥/模型；`shutdownAll()` 清空 `activeRuns`/`pendingPings` 不通知调用方；`resolvePermission` 未传 `run_id`。 | 新增并导出 `attachBoundedLineReader()`（增量按字节丢弃超 2 MB 无换行行）；`spawnKey` 纳入 `KURO_HOME`/`KURO_ALLOWED_BASE_URLS`/`KURO_API_KEY`/`KURO_BASE_URL`/`KURO_MODEL`/`KURO_MOCK` 的 SHA-256 摘要；`resolvePermission` 透传 `run_id`；`shutdownAll()` 改为调用 `failAllActive("KURO_DAEMON_SHUTDOWN", ..., 130)` 清理全部回调与 ping。 |
| `services/kuroAgentService.ts`（486） | HANG-02、HANG-05 | 裸 `readline` 无流式巨行保护；`abort()` 在 `run_closed` 到达前直接删除 `daemonRuns`，破坏并发上限计数与 `permission_response` 路由；未传 `run_id` 给 Daemon 权限裁决。 | 切换至 `attachBoundedLineReader` 并在 `close` 调用 `detachReader()`；新增 `abortingDaemonRuns` 集合：`abort()` 仅标中止与清权限路由，`daemonRuns` 待 `run_closed` 到达后回收，`isBusy()` 忽略中止中的任务以保持即时重发体验；`resolvePermission` 透传 `sessionId` 作为 `run_id`。 |
| `websocket/chatHandler.ts`（377） | BUG-12 | `isStarting` 置位后 `await readProxy()`/`await claude.start()` 期间若连接断开，`ws.close` 先跑 `abortAll()`，随后仍继续启动孤儿任务。 | 新增 `wsClosed` 标记覆盖 `send_message` 与 `compact` 的全部 `await` 窗口；若连接已关闭则立即 `abort(sid)` 并清理附件。 |
| `websocket/index.ts`（150） | SEC-03、P2 | 使用废弃的 `url.parse()` 触发 Node `[DEP0169]` 警告；`/ws/terminal?cwd=~/.ssh` 等敏感主目录子目录会被自动 `registerRoot`。 | 改用标准 `new URL(req.url \|\| "/", "http://127.0.0.1")`；新增基于 `realpathSync` 的 `isSensitiveHomeSubdir()`，禁止将 `.ssh`/`.kuro`/`.aws`/`.gnupg`/`.kube`/`.docker`/`.config`/`.claude` 自动注册为可访问项目根。 |
| `services/sessionManager.ts`（1110） | SEC-04、HANG-03、BUG-14 | `listSessions` 串行执行 `stat`/meta/行数统计；`uuidToParent` 反向回溯缺环检测（损坏文件可死循环冻结事件循环）；`getSessionCheckpoints` 全量 `readFile` 且对 `string[]` 用 `for await`；`rollbackToCheckpoint` 仅用词法 `isSubPath` 未感知符号链接；`deleteSession` 不清理缓存和 `sessions-index.json`；`offset > 0` 不返回真实 `total`。 | `listSessions` 改 16 并发分批 `Promise.all`；`uuidToParent` 回溯加 `!activeUuids.has(cur)` 环保护；`getSessionCheckpoints` 改流式 `readline`；`rollbackToCheckpoint` 两处检查升级为 `isInsideRootReal()`；`deleteSession` 同步逐出 `metaCache`/`jsonlCountCache` 并加锁原子剔除 `sessions-index.json` 残留项；所有非空分页结果首条均携带真实 `total`。 |
| `routes/sessions.ts`（151） | BUG-14 | `offset > 0` 时返回 `total = messages.length`，分页总数错乱。 | 直接读取首条携带的真实 `total`，空页兜底为 `offset > 0 ? offset + messages.length : messages.length`。 |
| `services/fileService.ts`（229） | PERF、BUG-15 | `readDir` 逐文件串行 `stat`；`searchFiles` 无深度/访问目录上限，未跳过符号链接。 | `readDir` 改 16 并发 `stat` 与 `Set` 排除表；`searchFiles` 限制 `MAX_DEPTH=10`、`MAX_VISITED_DIRS=500`、命中 50 条即停并跳过 `entry.isSymbolicLink()`。 |
| `routes/files.ts`（273） | BUG-15 | `POST /create` 的 `fs.access` + `fs.writeFile` 存在 TOCTOU 竞态。 | 改为 `fs.writeFile(..., { flag: "wx" })`，捕获 `EEXIST` 返回 `409 ALREADY_EXISTS`。 |
| `services/agentSettingsService.ts`（68） | BUG-16 | 使用 `${SETTINGS_PATH}.${process.pid}.tmp` 无 UUID 且无文件锁，同进程并发写会碰撞损坏。 | 删除手写临时写逻辑，统一复用 `withFileLock` + `atomicWriteFile`。 |
| `services/configService.ts`（90） | BUG-16 | `updateConfig` 缺 `withFileLock` 并发互斥（并清理未使用变量 `isBool`）。 | 整体包裹 `withFileLock(this.settingsPath, ...)` 并删除未使用变量。 |
| `services/memoryService.ts`（380） | BUG-16 | `setAutoMemoryEnabled` 缺 `withFileLock`；`saveAgentMd` 非原子直接 `writeFile`。 | `setAutoMemoryEnabled` 包裹 `withFileLock`；`saveAgentMd` 改为 `atomicWriteFile`。 |
| `services/proxyConfig.ts`（40） | P2、BUG-16 | 硬编码 `os.homedir()` 忽略 `KURO_HOME`；非原子直接写 `proxy.json`。 | 改为动态 `getProxyFile()` 尊重 `KURO_HOME`；写入走 `withFileLock` + `atomicWriteFile`。 |
| `routes/system.ts`（375） | P2 | `GET /pick-folder` 无单飞锁，连续点击可弹出多个阻塞模态框。 | 新增 `folderPickerInFlight` 单飞锁，并发请求立即返回 `429 PICKER_BUSY`。 |

---

### 2.3 Layer 3 — React 客户端（`Kuro Web/client/src/`，6 个文件）

| 文件（当前行数） | 关联编号 | 修改前问题 | 本次修改内容 |
| --- | --- | --- | --- |
| `hooks/wsEventProcessor.ts`（746） | PERF、BUG-17 | 多处执行 `messages.flatMap(...).find(...)` O(M×T) 扫描；`error` 分支未清理 `flushTimer` 与 dirty 标记导致延迟覆盖；`permission_timeout` 未将卡片置为 `error`。 | 将 `toolName`/`startedAt` 内联进 `toolStates` Map；常规路径 O(1) 命中（仅在未知 ID 或 `awaiting_permission` 人工点击路径回读一次 store 保持 UI 拒绝文案幂等）；`error` 分支补 `clearTimeout(flushTimer)` 与 dirty 重置；`permission_timeout` 同步将占位卡置为 `error`。 |
| `stores/chatStore.ts`（437） | PERF | `updateToolCall`/`replaceToolCallId`/`updateAssistantContent`/`updateAssistantThinking` 全量 `s.messages.map(...)`，每次更新均破坏历史消息的 `React.memo`。 | 新增非持久化 `toolCallOwner` Map（`toolCallId -> msgIdx`，含回退扫描与 `loadHistoryMessages`/`clearMessages` 维护），改为 `slice()` 仅克隆命中消息与目标 `toolCalls` 项；`addToolCallToCurrent` 去重改 O(1) 查找。 |
| `components/shared/MarkdownRenderer.tsx`（189） | PERF | 流式期间每 60 ms 对不断增长的 `liveText` 从第 0 字符全量重解析（O(N²)）。 | 新增 `streaming` 属性与 `splitStreamingBlocks()`（正确追踪 ` ``` `/`~~~` 代码围栏与 CRLF 空行），闭合块通过 `memo(<MarkdownChunk />)` 缓存，仅尾部活跃块随流更新重解析。 |
| `components/chat/MessageList.tsx`（739） | BUG-18 | `grouped` 的 `useMemo` 多余依赖 `streamingText`；渲染与 memo 回调内直调 `getState()` 导致状态陈旧；「重新生成」按钮为假 toast。 | 移除 `grouped` 对 `streamingText` 的依赖；改为 selector 订阅 `currentAssistantId`/`isStreaming`；仅向活跃 `AssistantGroup` 传递 `streamingText`/`statusText` 并开启 `<MarkdownRenderer streaming />`；禁用假 toast「重新生成」按钮并标注暂未启用。 |
| `hooks/useAutoScroll.ts`（39） | PERF | 每次依赖更新直接同步读写 `scrollHeight`/`scrollTo` 引发 layout thrashing。 | 改为 `requestAnimationFrame` 合帧执行并在清理函数 `cancelAnimationFrame`。 |
| `services/websocket.ts`（117） | BUG-18 | `disconnect()` 未解绑事件回调即 `close()`，在握手期调用可能触发幽灵重连循环。 | `disconnect()` 先置空 `onopen`/`onmessage`/`onclose`/`onerror` 再关闭连接。 |

---

## 三、实施过程中捕获并修复的回归与边界细节

1. **HIL 拒绝文案回归（`phase1_tools.test.ts`）**：`ToolCallCard` 直接修改 store 中 `awaiting_permission` 卡片后，`wsEventProcessor` 仅查内部 `toolStates` 会覆盖 UI 文案。已修复为：`!tracked || tracked.status === "awaiting_permission"` 时回读一次 store 状态，既保留热路径 O(1)，又保障 HIL 幂等。
2. **Windows `WinError 32` 句柄占用（`test_audit_fixes.py`）**：`SessionStore` 默认常驻打开文件句柄会导致未调 `.close()` 的测试在退出 `TemporaryDirectory` 时被 NTFS 拒绝删文件。已重构为显式 `begin_batch()`/`end_batch()`/`batch_writer()`（`Agent.run` 自动启用并在 `finally` 释放）。
3. **取消后工作线程退出契约（`test_llm_sse.py`）**：改用模块级 `ThreadPoolExecutor` 会改变线程名（`kuro-sse_0`）且让闲置线程驻留；且初版无 `in_flight` 计数器导致背压测试未能阻塞。已切回命名线程 `kuro-sse` 并补齐 `in_flight <= 500` 严格有界背压。
4. **`MAX_TURNS` 事件流契约（`test_agent_loop.py`）**：既有单测明确断言 `max_turns=0` 时同时产出 `error(MAX_TURNS)` 与 `done(text="")`。已保留该契约行为（仅剔除冗余 `messages` 载荷）。
5. **Windows 保留设备名变形（边界自测抓出）**：初版 `part.strip(" .").split(".")[0]` 未拦截 `aux .txt`（点号前带空格）。已补为 `.strip(" .").split(".")[0].strip(" ")`。
6. **本机 Python 解释器差异**：默认 `python` 为 Windows Store 桩（exit `9009`）；`envs\default\Scripts\python.exe` 为 venv 包装器且未安装 `pytest`（子进程 PID 与 stub PID 不同）。验收需使用基础解释器 `C:\Users\15539\.workbuddy\binaries\python\versions\3.13.12\python.exe`。

---

## 四、验证结果与复现命令

### 4.1 全量门禁（实测 4/4 通过）

```powershell
# 1. Python 内核单测（34/34 OK，8.734s）
$env:PYTHONPATH = "d:\Kuro Cli\kuro\src"
& "C:\Users\15539\.workbuddy\binaries\python\versions\3.13.12\python.exe" -m unittest discover -s kuro/verify -q

# 2. Node BFF 单测（20/20 OK，3.182s）
$env:KURO_PYTHON = "C:\Users\15539\.workbuddy\binaries\python\versions\3.13.12\python.exe"
pnpm --dir "Kuro Web" --filter server test

# 3. 前后端类型检查与工程守卫（PASS，4.136s）
pnpm --dir "Kuro Web" lint

# 4. 生产构建（PASS，built in 4.82s）
pnpm --dir "Kuro Web" build
```

### 4.2 新增边界回归覆盖项（全部实跑通过）

- **Python 边界断言（`ALL_PYTHON_BOUNDARY_ASSERTIONS_OK`）**：
  - 项目 `.kuro/config.json` 覆盖 `system_prompt_file`/`mock`/`max_turns` 被拦截；`KURO.md` 内置 `===== 不可信内容结束 =====` 被中和。
  - 项目 `.env` 拦截 `MY_SECRET`/`HTTP_PROXY`/`KURO_MOCK`；`base_url` 拒绝内嵌凭据、非 443 端口、query 字符串。
  - `_resolve` 拒绝 `NUL `、`CON.`、`aux .txt`、`file.txt:ads`。
  - `_edit_file` 保留 CRLF、拒改二进制（`\x00`）及非法 UTF-8 文件；`_read_file` 严格限制在 `MAX_READ_BYTES`。
  - `_trim_to_target` 清除孤儿 `tool`；`_merge_tool_delta` 拼接分片工具名与 `last_index`；`done` 不含 `messages`。
  - `SessionStore._read_last_uuid` 在末行 >100 KB 场景下正确反向定位。
- **Daemon 权限归属断言（`FINAL DAEMON 128-BIT + RUN_ID OWNERSHIP CHECK OK`）**：
  - `permission_request.id` 长度为 37（`perm_` + 32 hex 字符）。
  - 伪造错误 `run_id` 的 `permission_response` 被忽略，仅真实 `owner_run` 可完成裁决。
- **Node 与前端边界断言（`ALL_NODE_CLIENT_BOUNDARY_ASSERTIONS_OK`，脚本见 [verify_node_client.ts](file:///C:/Users/15539/.gemini/antigravity/brain/5a1304de-ff95-4942-86ee-b0fb427aa5d7/scratch/verify_node_client.ts)）**：
  - `attachBoundedLineReader` 对无换行超限行流式丢弃并在下一换行恢复解析。
  - `SessionManager` 环形 `parentUuid`（`u1 <-> u2`）不死循环，`offset=1, limit=1` 返回真实 `total=3`。
  - `wsEventProcessor` 在 `permission_timeout` 时将卡片置为 `error`，在 `error` 时清理 `flushTimer` 阻止延迟 `thinking` 写入。

---

## 五、刻意保留项与后续演进路线

| 类别 | 项目 | 说明 |
| --- | --- | --- |
| 本轮保留 | `MAX_TURNS` 兼发 `error` + `done(text="")` | 保持与 `kuro/verify/test_agent_loop.py` 现有契约兼容；如需收敛为单一终态，需同步更新单测与消费方。 |
| 本轮保留 | JSONL 会话存储格式 | 保持跨端（Python 内核 + Node `SessionManager`）与历史文件零迁移兼容。 |
| 中期演进 | `sqlite3`（WAL + FTS5）会话引擎 | 替代 JSONL 承担随机分页、全局列表、全文检索与路径防碰撞（仍零第三方依赖）。 |
| 中期演进 | OS 级命令沙箱 | Windows Job Object / Linux Landlock + seccomp，替代可被变形绕过的黑名单正则 `DENY_COMMAND_PATTERNS`。 |
| 中期演进 | 前端虚拟滚动 & 「重新生成」接线 | 针对 1,000+ 消息超长会话接入虚拟列表；「重新生成」按钮目前为 honest disabled 状态，后续可按需接入重发逻辑。 |
| 长期演进 | 统一版本号单 Schema 协议 | 逐步移除遗留 Claude Code PascalCase 兼容转换层，收敛 `kuroProtocol.ts` 与 `sessionManager.ts` 复杂度。 |

---

## 六、第二批低风险收尾增补（2026-12-30）

### 6.1 改动明细（3 个文件）

| 文件（当前行数） | 改动内容 |
| --- | --- |
| `kuro/src/kuro/tools.py`（960） | 新增零依赖 Windows Job Object（`ctypes.WinDLL("kernel32", use_last_error=True)`，配置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE \| JOB_OBJECT_LIMIT_ACTIVE_PROCESS=128`），并通过 `CREATE_SUSPENDED` + `assign` + 官方 `CreateToolhelp32Snapshot`/`ResumeThread` 消除 `cmd.exe` 提前 spawn 子进程的竞态窗口；超时/取消/退出先 `job.terminate()`（不可用时回退 `_kill_process_tree`），外层 `finally` 保证句柄 `close()`。POSIX 暂保持 `start_new_session=True` + `os.killpg`（避免多线程 `preexec_fn` fork 死锁及按 UID 计数的 `RLIMIT_NPROC` 误杀）。注：该层提供内核级进程树回收与防 fork bomb，不替代文件/网络级 OS 沙箱。 |
| `Kuro Web/client/src/components/chat/MessageList.tsx`（806） | 清理 L89 过期注释（`messages/streamingText` → `messages/isStreaming/currentAssistantId`）；接线「重新生成」按钮（稳定 `useCallback` 回调向前定位最近非回滚 `user` 消息，复用 `send_message` 重发并透传附件 `serverPath`，拦截 `/compact` 与无项目目录，流式期间禁用）；当 `grouped.items.length > 40` 时对尾段 20 项之外的历史非活跃项应用 CSS 原生 `content-visibility: auto; contain-intrinsic-size: auto 120px`。 |
| `kuro/verify/test_phase0_security.py`（322） | 新增 `test_windows_job_object_kills_grandchild_and_closes_idempotently`，验证 64-bit `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` 尺寸（144 字节）、`job.close()` 幂等性，以及取消命令后派生孙进程被完整回收。 |

### 6.2 实施中捕获的竞态缺陷

初版在 `await asyncio.create_subprocess_shell(...)` 返回后再 `job.assign(process.pid)`，在 `IsolatedAsyncioTestCase`（`debug=True`）调度延迟下出现 `cmd.exe` 先行启动 `python.exe` 的竞态，实测 `IsProcessInJob(child_pid, job) == 0`，导致仅调 `job.terminate()` 时子/孙进程逃逸。改为 `CREATE_SUSPENDED` 挂起创建并在 `ResumeThread` 前绑定 Job Object 后，实测 `child_in_job: 1`、`cleanup_ok: True`、中文输出 `exit=0\n你好Job`。

### 6.3 最新门禁实测（4/4 通过）

- `python-unittest`：**35/35 OK**（9.373s）
- `server-test`：**20/20 pass**（3.278s）
- `web-lint`：**PASS**（4.583s；保留既有 pnpm `onlyBuiltDependencies` 忽略警告）
- `web-build`：**PASS**（`built in 5.14s`）

### 6.4 仍保留的架构级演进项（未动）

- `MAX_TURNS` 单终态收敛（需同步更新 `kuro/verify/test_agent_loop.py` 契约）
- `sqlite3`（WAL + FTS5）会话引擎（本机已确认 Python `3.53.1` 含 FTS5、Node `v24.18.0` 自带 `node:sqlite`）
- 完整文件/网络级 OS 沙箱（AppContainer / Restricted Token / Landlock + seccomp）
- 统一版本号单 Schema 协议（移除 PascalCase 映射层）

---

## 七、第三批：`MAX_TURNS` 单终态收敛与零依赖 SQLite（WAL + FTS5）会话引擎（2026-12-30）

### 7.1 改动明细（12 个文件）

| 文件（当前行数） | 改动内容 |
| --- | --- |
| `kuro/src/kuro/agent.py`（657） | `MAX_TURNS` 分支在 `yield event("error", ...)` 后补 `return`，不再跌落兼发 `done(text="")`，与 `LLM_ERROR`/`MAX_TOKENS_TRUNCATED`/`EMPTY_TOOL_CALLS`/`BUDGET_EXCEEDED` 统一为单终态契约。 |
| `kuro/verify/test_agent_loop.py`（213） | `test_max_turns_zero_does_not_crash` 改为断言恰好 1 条 `error(code="MAX_TURNS")` 且 0 条 `done`。 |
| `Kuro Web/server/src/services/kuroAgentService.ts`（499） | 新增 `terminalEmitted` 守卫与 `emitMappedEvent`/`emitTerminalError`：同一 run 仅发射一次 `task_complete` 或 `error`（`close` 与异常分支清理）；`buildKuroEnv` 的 `KEEP` 白名单新增 `KURO_STORAGE`。 |
| `Kuro Web/client/src/hooks/wsEventProcessor.ts`（752） | 新增 `terminalHandled`（按活跃 run 作用域，在 `session_init`/`process_close` 重置），阻断同一 run 重复处理 `task_complete`/`error`，同时不吞掉无活跃 run 的前置错误（如 `NO_PROJECT`）。 |
| `kuro/src/kuro/sessions_schema.sql`（85） | 新增唯一真源共享 SQLite Schema（`sessions`、`messages`、`runs`、`messages_fts` trigram 全文索引与 `AFTER INSERT/DELETE/UPDATE` 同步触发器），供 Python `sqlite3` 与 Node `node:sqlite` 同源执行。 |
| `kuro/src/kuro/sessions.py`（1002） | 升级为 `sqlite`（WAL + FTS5 trigram）默认 + `KURO_STORAGE=jsonl` 一键回滚双模引擎；批外按需开闭防 Windows `WinError 32`；打开存在历史 `.jsonl` 的会话时自动按需迁移至 SQLite 且保留原 `.jsonl` 不删；提供 `search_sessions_sqlite` / `search_messages`（`>=3` 字符走 FTS5 trigram，`<3` 字符走转义 `LIKE`）。 |
| `Kuro Web/server/src/services/sessionSqlite.ts`（234） | 新增零依赖 `node:sqlite` 访问层（复用 `kuro/src/kuro/sessions_schema.sql`），提供列表、消息读取、重命名、级联删除、FTS5 搜索与 `closeSessionSqlite()`；读路径在 DB 不存在时不主动建空库。 |
| `Kuro Web/server/src/services/sessionManager.ts`（1211） | 抽出 `parseSessionLines` 共用解析函数（兼容 SQLite `display_json` 与流式 JSONL）；`listSessions` 合并 SQLite 与历史 JSONL；`getSessionMessages`/`renameSession`/`deleteSession` 支持 SQLite 优先并兼容/清理 JSONL；新增 `searchSessions`（SQLite 走 FTS5，`jsonl` 回滚走流式扫描）。 |
| `Kuro Web/server/src/routes/sessions.ts`（164） | 新增 `GET /api/sessions/search?q=&project=&limit=`（置于 `/:id` 路由之前）。 |
| `Kuro Web/server/src/services/kuroDaemonPool.ts`（444） | `envHash` 纳入 `KURO_STORAGE`；修复 `child.on("error")` 与 `child.on("close")` 未判 `this.child !== child` 导致旧 daemon 退出误清切换后新 daemon `activeRuns` 的竞态缺陷。 |
| `kuro/verify/test_sessions_compact.py`（343） | 更新 CLI 持久化/压缩测试为默认 SQLite 校验（含 WAL 与 `runs` 无 secret 泄露）；新增 `test_sqlite_fts5_migration_and_jsonl_rollback` 覆盖 JSONL 写入、按需迁移保留原文件、trigram/短词搜索与引号/通配符安全。 |
| `Kuro Web/server/test/phase1_sessions.test.ts`（188） | 增测 SQLite 建库、FTS5 trigram 与短词搜索、HTTP `/api/sessions/search`、重命名、级联删除、`closeSessionSqlite()` 释放及 `KURO_STORAGE=jsonl` 一键回滚。 |

### 7.2 实施中捕获的竞态缺陷

`kuroDaemonPool.ts` 原先在 `child.on("close")` 中于 `if (this.child === child)` 块外无条件调用 `failAllActive()`。当环境变量（如 `KURO_STORAGE`）变更触发旧 daemon `shutdownAll()` 并立即启动新 daemon 时，旧进程异步触发 `close(code=0)` 会误报 `KURO_DAEMON_EXITED` 杀掉新 run。已在 `error` 与 `close` 回调入口补齐 `if (this.child !== child) return;` 守卫。

### 7.3 最新门禁实测（4/4 通过）

- `python-unittest`：**36/36 OK**（9.816s）
- `server-test`：**21/21 pass**（3.624s）
- `web-lint`：**PASS**（4.401s；保留既有 pnpm `onlyBuiltDependencies` 忽略警告）
- `web-build`：**PASS**（`built in 5.01s`）

### 7.4 本轮明确暂不做项

- 统一版本号单 Schema 协议（移除 PascalCase 映射层）
- 文件/网络级 OS 沙箱（AppContainer / Restricted Token / Landlock + seccomp）
