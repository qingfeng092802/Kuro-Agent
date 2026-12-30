"""Built-in tools and the safety boundary for Kuro.

Every tool declares a JSON schema, a danger level, and whether a human must
approve it. Path and command guards live here rather than in the agent loop, so
the guard cannot be bypassed by a different execution mode.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import ctypes
import difflib
import fnmatch
import functools
import os
import re
import signal
import subprocess
import sys
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

MAX_READ_BYTES = 200_000
MAX_OUTPUT_CHARS = 20_000
MAX_CMD_CAPTURE_BYTES = MAX_OUTPUT_CHARS * 4
MAX_GREP_FILE_BYTES = 1_000_000
MAX_GREP_FILES = 500
MAX_GREP_LINE_CHARS = 4_000
MAX_GREP_PATTERN_CHARS = 256
MAX_GLOB_MATCHES = 200
_GREP_POOL = concurrent.futures.ThreadPoolExecutor(
    max_workers=min(8, os.cpu_count() or 4), thread_name_prefix="kuro-grep"
)
_WINDOWS_RESERVED_STEMS = frozenset({
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
})
_REGEX_META_RE = re.compile(r"[.^$*+?{}\[\]|()\\]")

# P0-2c（C7）：execute_command 内层超时 —— 必须短于 Tool.timeout(60s)，
# 触发后整组 SIGKILL，防止孤儿 shell 继续落盘/外联
_COMMAND_TIMEOUT_SECONDS = 55
_MAX_JOB_ACTIVE_PROCESSES = 128

if sys.platform == "win32":
    _JOB_OBJECT_EXTENDED_LIMIT_INFO = 9
    _JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008
    _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
    _PROCESS_SET_QUOTA = 0x0100
    _PROCESS_TERMINATE = 0x0001
    _CREATE_SUSPENDED = 0x00000004
    _TH32CS_SNAPTHREAD = 0x00000004
    _THREAD_SUSPEND_RESUME = 0x0002
    _INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

    class _ThreadEntry32(ctypes.Structure):
        _fields_ = [
            ("dwSize", ctypes.c_uint32),
            ("cntUsage", ctypes.c_uint32),
            ("th32ThreadID", ctypes.c_uint32),
            ("th32OwnerProcessID", ctypes.c_uint32),
            ("tpBasePri", ctypes.c_long),
            ("tpDeltaPri", ctypes.c_long),
            ("dwFlags", ctypes.c_uint32),
        ]

    class _JobObjectBasicLimitInfo(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", ctypes.c_uint32),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", ctypes.c_uint32),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", ctypes.c_uint32),
            ("SchedulingClass", ctypes.c_uint32),
        ]

    class _IoCounters(ctypes.Structure):
        _fields_ = [
            ("ReadOperationCount", ctypes.c_uint64),
            ("WriteOperationCount", ctypes.c_uint64),
            ("OtherOperationCount", ctypes.c_uint64),
            ("ReadTransferCount", ctypes.c_uint64),
            ("WriteTransferCount", ctypes.c_uint64),
            ("OtherTransferCount", ctypes.c_uint64),
        ]

    class _JobObjectExtendedLimitInfo(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _JobObjectBasicLimitInfo),
            ("IoInfo", _IoCounters),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
    _kernel32.CreateJobObjectW.restype = ctypes.c_void_p
    _kernel32.SetInformationJobObject.argtypes = [
        ctypes.c_void_p,
        ctypes.c_int,
        ctypes.c_void_p,
        ctypes.c_uint32,
    ]
    _kernel32.SetInformationJobObject.restype = ctypes.c_int
    _kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
    _kernel32.OpenProcess.restype = ctypes.c_void_p
    _kernel32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    _kernel32.AssignProcessToJobObject.restype = ctypes.c_int
    _kernel32.TerminateJobObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    _kernel32.TerminateJobObject.restype = ctypes.c_int
    _kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    _kernel32.CloseHandle.restype = ctypes.c_int
    _kernel32.CreateToolhelp32Snapshot.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
    _kernel32.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
    _kernel32.Thread32First.argtypes = [ctypes.c_void_p, ctypes.POINTER(_ThreadEntry32)]
    _kernel32.Thread32First.restype = ctypes.c_int
    _kernel32.Thread32Next.argtypes = [ctypes.c_void_p, ctypes.POINTER(_ThreadEntry32)]
    _kernel32.Thread32Next.restype = ctypes.c_int
    _kernel32.OpenThread.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
    _kernel32.OpenThread.restype = ctypes.c_void_p
    _kernel32.ResumeThread.argtypes = [ctypes.c_void_p]
    _kernel32.ResumeThread.restype = ctypes.c_uint32

    def _resume_process_threads(pid: int) -> bool:
        """恢复 CREATE_SUSPENDED 启动的子进程主线程（官方 Toolhelp32 API）。"""
        snap = _kernel32.CreateToolhelp32Snapshot(_TH32CS_SNAPTHREAD, 0)
        if not snap or snap == _INVALID_HANDLE_VALUE:
            return False
        resumed = False
        try:
            entry = _ThreadEntry32()
            entry.dwSize = ctypes.sizeof(entry)
            ok = _kernel32.Thread32First(snap, ctypes.byref(entry))
            while ok:
                if entry.th32OwnerProcessID == pid:
                    th = _kernel32.OpenThread(_THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID)
                    if th:
                        try:
                            if _kernel32.ResumeThread(th) != 0xFFFFFFFF:
                                resumed = True
                        finally:
                            _kernel32.CloseHandle(th)
                ok = _kernel32.Thread32Next(snap, ctypes.byref(entry))
        finally:
            _kernel32.CloseHandle(snap)
        return resumed

    class _WinJobObject:
        """Windows Job Object：内核级整树强杀 + 活跃进程上限（防 fork bomb/孤儿逃逸）。"""

        __slots__ = ("_handle",)

        def __init__(self, handle: int) -> None:
            self._handle: int | None = handle

        @classmethod
        def create(cls, max_active_processes: int = _MAX_JOB_ACTIVE_PROCESSES) -> "_WinJobObject | None":
            handle = _kernel32.CreateJobObjectW(None, None)
            if not handle:
                return None
            info = _JobObjectExtendedLimitInfo()
            info.BasicLimitInformation.LimitFlags = (
                _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | _JOB_OBJECT_LIMIT_ACTIVE_PROCESS
            )
            info.BasicLimitInformation.ActiveProcessLimit = max_active_processes
            ok = _kernel32.SetInformationJobObject(
                handle,
                _JOB_OBJECT_EXTENDED_LIMIT_INFO,
                ctypes.byref(info),
                ctypes.sizeof(info),
            )
            if not ok:
                _kernel32.CloseHandle(handle)
                return None
            return cls(handle)

        def assign(self, pid: int) -> bool:
            if not self._handle or pid <= 0:
                return False
            proc_handle = _kernel32.OpenProcess(_PROCESS_SET_QUOTA | _PROCESS_TERMINATE, 0, pid)
            if not proc_handle:
                return False
            try:
                return bool(_kernel32.AssignProcessToJobObject(self._handle, proc_handle))
            finally:
                _kernel32.CloseHandle(proc_handle)

        def terminate(self, exit_code: int = 1) -> bool:
            if not self._handle:
                return False
            return bool(_kernel32.TerminateJobObject(self._handle, exit_code))

        def close(self) -> None:
            handle = self._handle
            if handle is not None:
                self._handle = None
                _kernel32.CloseHandle(handle)


def _create_windows_job_object() -> Any:
    if sys.platform != "win32":
        return None
    try:
        return _WinJobObject.create()
    except OSError:
        return None


def _kill_process_tree(process: "asyncio.subprocess.Process") -> None:
    """终止整个命令进程组（create_subprocess_shell + start_new_session）。

    后端审查④：改为 async + taskkill 带 timeout —— 旧实现 subprocess.run
    同步阻塞事件循环（taskkill 对僵尸进程可挂数秒，NDJSON 桥整体停摆）。
    """
    if process.returncode is not None:
        return
    try:
        if sys.platform == "win32":
            # Windows: taskkill /T 终止整棵进程树（带 5s 超时防悬挂）
            subprocess.run(
                ["taskkill", "/pid", str(process.pid), "/T", "/F"],
                capture_output=True,
                check=False,
                timeout=5,
            )
        else:
            # POSIX: start_new_session 使 process.pid 即进程组 id
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError, subprocess.TimeoutExpired):
        try:
            process.kill()
        except ProcessLookupError:
            pass

DENY_COMMAND_PATTERNS = [
    re.compile(r"\brm\s+-rf\b", re.I),
    re.compile(r"\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b", re.I),
    re.compile(r"\bdel\s+/(f|s|q)\b", re.I),
    re.compile(r"\b(rd|rmdir)\s+/s\b", re.I),
    re.compile(r"\bRemove-Item\b.*-Recurse", re.I),
    re.compile(r"\bfind\b.*-delete\b", re.I),
    re.compile(r"\bformat\s+[a-z]:", re.I),
    re.compile(r"\bcipher\s+/w\b", re.I),
    re.compile(r"\bshutdown\b|\breboot\b", re.I),
    re.compile(r"\b(mkfs|dd)\s+if=", re.I),
    re.compile(r":\(\)\s*\{\s*:\|:&\s*\}"),
]

ApprovalCallback = Callable[[dict[str, Any]], Awaitable[str]]


@dataclass(slots=True)
class ToolResult:
    content: str
    is_error: bool = False
    tool_use_id: str | None = None
    duration_ms: int = 0


@dataclass(slots=True)
class ToolContext:
    cwd: str
    approval_callback: ApprovalCallback | None = None


@functools.lru_cache(maxsize=64)
def _build_cwd_redactor(cwd: str) -> tuple[tuple[str, ...], re.Pattern[str] | None]:
    candidates = {cwd}
    try:
        candidates.add(str(Path(cwd).resolve()))
    except OSError:
        pass
    variants: set[str] = set()
    for raw in candidates:
        if not raw or raw in {".", "/", "\\"}:
            continue
        for variant in (raw, raw.replace("\\", "/"), raw.replace("/", "\\")):
            if variant:
                variants.add(variant)
    if not variants:
        return (), None
    ordered = tuple(sorted(variants, key=len, reverse=True))
    return ordered, re.compile("|".join(re.escape(v) for v in ordered))


def _redact_cwd(text: str, cwd: str) -> str:
    if not text or not cwd:
        return text
    variants, pattern = _build_cwd_redactor(cwd)
    if pattern is None:
        return text
    if not any(v in text for v in variants):
        return text
    return pattern.sub("<cwd>", text)


@dataclass(slots=True)
class Tool:
    name: str
    description: str
    parameters: dict[str, Any]
    handler: Callable[[dict[str, Any], ToolContext], Awaitable[ToolResult]]
    is_read_only: bool = True
    requires_approval: bool = False
    required_keys: list[str] = field(default_factory=list)
    timeout: float = 60.0

    def definition(self) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }

    async def execute(
        self, payload: dict[str, Any], context: ToolContext, tool_use_id: str | None = None
    ) -> ToolResult:
        started = time.perf_counter()

        def _elapsed_ms() -> int:
            return max(0, int((time.perf_counter() - started) * 1000))

        for key in self.required_keys:
            if key not in payload:
                return ToolResult(f"missing required input: {key}", True, tool_use_id, _elapsed_ms())
        if self.requires_approval:
            if context.approval_callback is None:
                return ToolResult(
                    "该操作需要人工确认，但当前会话没有审批通道，已拒绝执行。",
                    True,
                    tool_use_id,
                    _elapsed_ms(),
                )
            reason = f"{self.name} 会修改文件或执行命令"
            if self.name in {"write_file", "edit_file"}:
                raw_target = str(payload.get("path") or "")
                try:
                    resolved = _resolve(context.cwd, raw_target)
                    norm_target = str(resolved).replace("\\", "/")
                except Exception:  # noqa: BLE001
                    norm_target = raw_target.replace("\\", "/")
                if _SENSITIVE_FILE_RE.search(norm_target) or "/.git/hooks/" in f"/{norm_target.lstrip('/')}":
                    reason = f"[高危] {self.name} 试图修改敏感配置或 Git Hook: {raw_target}"
            decision = await context.approval_callback(
                {
                    "name": self.name,
                    "input": payload,
                    "reason": reason,
                }
            )
            if decision != "allow":
                return ToolResult("用户拒绝了本次操作。", True, tool_use_id, _elapsed_ms())
        try:
            result = await asyncio.wait_for(
                self.handler(payload, context), timeout=self.timeout
            )
        except asyncio.TimeoutError:
            return ToolResult(f"工具 {self.name} 执行超时。", True, tool_use_id, _elapsed_ms())
        except Exception as exc:  # noqa: BLE001 - tool errors are fed back to the model
            # P0-2c：错误信息脱敏 —— 不把绝对路径/内部细节原样回灌给模型与前端
            message = _redact_cwd(f"{type(exc).__name__}: {exc}", context.cwd)
            return ToolResult(message, True, tool_use_id, _elapsed_ms())
        result.content = _redact_cwd(result.content, context.cwd)
        result.tool_use_id = tool_use_id
        result.duration_ms = _elapsed_ms()
        return result


def _object(properties: dict[str, Any], required: list[str]) -> dict[str, Any]:
    return {"type": "object", "properties": properties, "required": required}


def _resolve(cwd: str, raw: str) -> Path:
    root = Path(cwd).resolve()
    candidate = Path(raw)
    target = (candidate if candidate.is_absolute() else root / candidate).resolve()
    if not target.is_relative_to(root):
        raise PermissionError(f"路径越出工作区: {raw}")
    # 后端审查③：拦截 Windows 保留设备名与 NTFS ADS 冒号流
    # （CON/NUL/COM1 读取会挂起；file.txt:hidden 可写隐藏载荷）
    # 后端审查三期（P1-2 自纠）：旧切片 parts[len(anchor):] 用字符数切部件元组——
    # 浅路径下保留名检查整体失效。改为：盘符之后的所有部件统一检查
    # 保留设备名与 NTFS 冒号流（ADS）；POSIX 无盘符则全检查（冒号是合法文件名，
    # 故 ADS 检查仅在存在盘符时启用）。
    comps = target.parts[1:] if target.drive else target.parts
    for part in comps:
        if target.drive and ":" in part:
            raise PermissionError(f"路径含 NTFS 冒号流（ADS）: {raw}")
        cleaned = part.strip(" .")
        stem = cleaned.split(".")[0].strip(" ")
        if stem.upper() in _WINDOWS_RESERVED_STEMS:
            raise PermissionError(f"路径含 Windows 保留设备名: {raw}")
    return target


# 后端审查③：read_file 的敏感文件拒绝列表 —— 注入链下防止密钥/凭据被读入模型上下文
_SENSITIVE_FILE_RE = re.compile(
    r"(^|/|\\)(\.env|\.env\..*|\.envrc|[^/\\]*\.(pem|key|pfx|p12|jks)|id_rsa[^\\/]*|id_ed25519[^\\/]*|"
    r"credentials?\.json|secrets?\.(json|ya?ml|toml)|\.netrc|\.npmrc|\.pypirc|\.git/config)$",
    re.I,
)
_GREP_EXTS = frozenset({
    ".py", ".ts", ".tsx", ".js", ".jsx", ".md", ".json",
    ".toml", ".yaml", ".yml", ".txt", ".html", ".css",
})
_SKIP_DIRS = frozenset({
    "node_modules", ".git", "__pycache__", ".venv", "venv", "dist", "build",
})


def _is_sensitive_rel(root: Path, resolved_target: Path) -> bool:
    try:
        rel = str(resolved_target.relative_to(root)).replace("\\", "/")
    except ValueError:
        return True
    return bool(_SENSITIVE_FILE_RE.search(rel))


def _read_bounded_text(path: Path, max_bytes: int) -> str:
    with path.open("rb") as fh:
        raw = fh.read(max_bytes)
    return raw.decode("utf-8", errors="replace")


async def _read_file(payload: dict[str, Any], context: ToolContext) -> ToolResult:
    root = Path(context.cwd).resolve()
    path = _resolve(context.cwd, str(payload.get("path", "")))
    if not path.is_file():
        return ToolResult(f"文件不存在: {path}", True)
    if _is_sensitive_rel(root, path):
        rel = str(path.relative_to(root)).replace("\\", "/")
        return ToolResult(f"文件受保护（疑似凭据/密钥），拒绝读取: {rel}", True)
    text = await asyncio.to_thread(_read_bounded_text, path, MAX_READ_BYTES)
    return ToolResult(text)


def _atomic_write_text(path: Path, content: str, *, mode: int | None = None, newline: str = "") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{uuid.uuid4().hex}.tmp"
    try:
        data = content.encode("utf-8") if newline == "" else content.replace("\n", newline).encode("utf-8")
        with tmp.open("wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        if mode is not None:
            try:
                os.chmod(tmp, mode)
            except OSError:
                pass
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


async def _write_file(payload: dict[str, Any], context: ToolContext) -> ToolResult:
    path = _resolve(context.cwd, str(payload.get("path", "")))
    content = str(payload.get("content", ""))
    if path.is_symlink():
        return ToolResult("拒绝覆盖符号链接目标，请直接编辑实际文件。", True)
    orig_mode: int | None = None
    try:
        if path.is_file():
            orig_mode = path.stat().st_mode & 0o777
    except OSError:
        pass
    await asyncio.to_thread(_atomic_write_text, path, content, mode=orig_mode)
    return ToolResult(f"已写入 {path}（{len(content)} 字符）")


async def _edit_file(payload: dict[str, Any], context: ToolContext) -> ToolResult:
    root = Path(context.cwd).resolve()
    path = _resolve(context.cwd, str(payload.get("path", "")))
    if not path.is_file():
        return ToolResult(f"文件不存在: {path}", True)
    if path.is_symlink():
        return ToolResult("拒绝编辑符号链接目标，请直接编辑实际文件。", True)
    old_string = str(payload.get("old_string", ""))
    new_string = str(payload.get("new_string", ""))
    replace_all = bool(payload.get("replace_all", False))
    if not old_string:
        return ToolResult("old_string 不能为空", True)
    if old_string == new_string:
        return ToolResult("old_string 与 new_string 相同，无需修改", True)

    def _apply() -> ToolResult:
        st = path.stat()
        if st.st_size > MAX_GREP_FILE_BYTES:
            return ToolResult(f"文件超过 {MAX_GREP_FILE_BYTES} 字节上限，拒绝编辑", True)
        raw = path.read_bytes()
        if b"\x00" in raw:
            return ToolResult("检测到二进制文件（含 NUL 字节），拒绝文本编辑。", True)
        try:
            original = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            return ToolResult(f"文件不是合法 UTF-8 文本（{exc}），拒绝编辑以免损坏原字节。", True)
        uses_crlf = "\r\n" in original
        norm_orig = original.replace("\r\n", "\n") if uses_crlf else original
        norm_old = old_string.replace("\r\n", "\n")
        norm_new = new_string.replace("\r\n", "\n")
        count = norm_orig.count(norm_old)
        if count == 0:
            return ToolResult("未在文件中找到匹配的 old_string，请先 read_file 确认精确内容。", True)
        if count > 1 and not replace_all:
            return ToolResult(
                f"old_string 在文件中匹配到 {count} 处，不唯一；请提供更多上下文或显式设置 replace_all=true。",
                True,
            )
        norm_updated = norm_orig.replace(norm_old, norm_new) if replace_all else norm_orig.replace(norm_old, norm_new, 1)
        replaced = count if replace_all else 1
        final_text = norm_updated.replace("\n", "\r\n") if uses_crlf else norm_updated
        _atomic_write_text(path, final_text, mode=st.st_mode & 0o777)
        rel = str(path.relative_to(root)).replace("\\", "/")
        diff_lines = list(
            difflib.unified_diff(
                norm_orig.splitlines(keepends=True),
                norm_updated.splitlines(keepends=True),
                fromfile=f"a/{rel}",
                tofile=f"b/{rel}",
                n=3,
            )
        )
        diff_text = "".join(diff_lines)
        header = f"已编辑 {rel}（替换 {replaced} 处）"
        body = f"{header}\n{diff_text}" if diff_text else header
        return ToolResult(body[:MAX_OUTPUT_CHARS])

    return await asyncio.to_thread(_apply)


async def _list_dir(payload: dict[str, Any], context: ToolContext) -> ToolResult:
    path = _resolve(context.cwd, str(payload.get("path", ".")))
    if not path.is_dir():
        return ToolResult(f"目录不存在: {path}", True)

    def _scan_dir() -> list[str]:
        rows: list[tuple[str, bool]] = []
        with os.scandir(path) as it:
            for entry in it:
                try:
                    is_dir = entry.is_dir(follow_symlinks=False)
                except OSError:
                    is_dir = False
                rows.append((entry.name, is_dir))
        rows.sort(key=lambda item: item[0])
        return [f"{'[DIR] ' if is_dir else '      '}{name}" for name, is_dir in rows[:200]]

    lines = await asyncio.to_thread(_scan_dir)
    return ToolResult("\n".join(lines) or "(空目录)")


def _match_glob(rel_posix: str, pattern: str) -> bool:
    norm_pat = pattern.replace("\\", "/").lstrip("./")
    if "**" not in norm_pat:
        return fnmatch.fnmatch(rel_posix, norm_pat)
    if norm_pat.startswith("**/") and fnmatch.fnmatch(rel_posix, norm_pat[3:]):
        return True
    return PurePosixPath(rel_posix).match(norm_pat)


async def _glob_files(payload: dict[str, Any], context: ToolContext) -> ToolResult:
    pattern = str(payload.get("pattern", "*")).strip()
    pat_path = Path(pattern)
    if not pattern or pat_path.is_absolute() or bool(pat_path.drive) or ".." in pat_path.parts:
        raise PermissionError(f"非法的 glob 模式（禁止越界路径）: {pattern}")
    root = Path(context.cwd).resolve()
    root_str = str(root)
    recursive = "**" in pattern or "/" in pattern or "\\" in pattern

    def _scan() -> list[str]:
        matched: list[str] = []
        stack: list[tuple[str, str]] = [(root_str, "")]
        while stack and len(matched) < MAX_GLOB_MATCHES:
            cur_dir, rel_prefix = stack.pop()
            subdirs: list[tuple[str, str]] = []
            try:
                with os.scandir(cur_dir) as it:
                    entries = sorted(it, key=lambda e: e.name)
            except OSError:
                continue
            for entry in entries:
                try:
                    name = entry.name
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        if recursive and name not in _SKIP_DIRS:
                            sub_rel = f"{rel_prefix}{name}/"
                            subdirs.append((entry.path, sub_rel))
                        continue
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    rel_posix = f"{rel_prefix}{name}"
                    if not _match_glob(rel_posix, pattern):
                        continue
                    if _SENSITIVE_FILE_RE.search(rel_posix):
                        continue
                    resolved = Path(entry.path).resolve()
                    if not resolved.is_relative_to(root) or _is_sensitive_rel(root, resolved):
                        continue
                    matched.append(rel_posix)
                    if len(matched) >= MAX_GLOB_MATCHES:
                        break
                except (OSError, ValueError):
                    continue
            for sd in reversed(subdirs):
                stack.append(sd)
        matched.sort()
        return matched

    rel = await asyncio.to_thread(_scan)
    return ToolResult("\n".join(rel) or "(无匹配文件)")


async def _grep_code(payload: dict[str, Any], context: ToolContext) -> ToolResult:
    pattern = str(payload.get("pattern", ""))
    if len(pattern) > MAX_GREP_PATTERN_CHARS:
        return ToolResult(f"正则表达式过长（>{MAX_GREP_PATTERN_CHARS} 字符）", True)
    root = Path(context.cwd).resolve()
    sub = _resolve(context.cwd, str(payload.get("path", ".")))
    is_literal = not _REGEX_META_RE.search(pattern)
    needle_lower = pattern.lower()
    matcher: re.Pattern[str] | None = None
    if not is_literal:
        try:
            matcher = re.compile(pattern, re.I)
        except re.error as exc:
            return ToolResult(f"无效的正则表达式: {exc}", True)

    if sub.is_file() and _is_sensitive_rel(root, sub):
        return ToolResult("文件受保护（疑似凭据/密钥），拒绝搜索", True)

    def _search_file(item: Path) -> list[str]:
        local_hits: list[str] = []
        try:
            if item.stat().st_size > MAX_GREP_FILE_BYTES:
                return local_hits
            text = _read_bounded_text(item, MAX_GREP_FILE_BYTES)
            rel = str(item.relative_to(root)).replace("\\", "/")
            for number, line in enumerate(text.splitlines(), 1):
                scan_line = line if len(line) <= MAX_GREP_LINE_CHARS else line[:MAX_GREP_LINE_CHARS]
                hit = (needle_lower in scan_line.lower()) if is_literal else bool(matcher and matcher.search(scan_line))
                if hit:
                    local_hits.append(f"{rel}:{number}: {line.strip()[:200]}")
                    if len(local_hits) >= 100:
                        break
        except (OSError, ValueError):
            pass
        return local_hits

    def _collect_and_search() -> list[str]:
        if sub.is_file():
            files = [sub]
        elif sub.is_dir():
            files = []
            for dirpath, dirnames, filenames in os.walk(sub, followlinks=False):
                dirnames[:] = sorted(
                    d for d in dirnames
                    if d not in _SKIP_DIRS and not Path(dirpath, d).is_symlink()
                )
                for fname in sorted(filenames):
                    p = Path(dirpath, fname)
                    try:
                        if p.is_symlink():
                            continue
                        if p.suffix.lower() not in _GREP_EXTS:
                            continue
                        resolved = p.resolve()
                        if not resolved.is_relative_to(root) or not resolved.is_file():
                            continue
                        if _is_sensitive_rel(root, resolved):
                            continue
                        files.append(p)
                        if len(files) >= MAX_GREP_FILES:
                            break
                    except (OSError, ValueError):
                        continue
                if len(files) >= MAX_GREP_FILES:
                    break
        else:
            return []

        if len(files) <= 4:
            hits: list[str] = []
            for item in files:
                hits.extend(_search_file(item))
                if len(hits) >= 100:
                    return hits[:100]
            return hits

        hits = []
        for file_hits in _GREP_POOL.map(_search_file, files):
            if file_hits:
                hits.extend(file_hits)
                if len(hits) >= 100:
                    return hits[:100]
        return hits

    hits = await asyncio.to_thread(_collect_and_search)
    return ToolResult("\n".join(hits) or "(无匹配)")


# 后端审查②：子进程环境严格白名单（仅继承运行必需变量，凭据与未知变量一律屏蔽）
_ENV_DENY_RE = re.compile(r"(API_KEY|APIKEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)", re.I)
_ENV_ALLOW_KEYS = {
    "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
    "PROGRAMFILES", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES",
    "TEMP", "TMP", "TMPDIR", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "USERNAME", "USER", "LOGNAME",
    "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM",
    "NUMBER_OF_PROCESSORS", "OS", "PROCESSOR_ARCHITECTURE",
    "PUBLIC", "ALLUSERSPROFILE", "DRIVERDATA",
    "PYTHONIOENCODING", "PYTHONUTF8", "NO_COLOR", "FORCE_COLOR",
    "VIRTUAL_ENV", "CONDA_PREFIX",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
}


def _child_env(cwd: str) -> dict[str, str]:
    env: dict[str, str] = {}
    for key, value in os.environ.items():
        if _ENV_DENY_RE.search(key):
            continue
        if key.upper() in _ENV_ALLOW_KEYS:
            env[key] = value
    env["KURO_SANDBOX_CWD"] = cwd
    env.setdefault("PYTHONIOENCODING", "utf-8")
    return env


async def _read_stream_capped(stream: asyncio.StreamReader | None, limit: int) -> tuple[bytes, bool]:
    if stream is None:
        return b"", False
    chunks: list[bytes] = []
    total = 0
    truncated = False
    while True:
        chunk = await stream.read(8192)
        if not chunk:
            break
        remaining = limit - total
        if remaining > 0:
            chunks.append(chunk[:remaining])
            total += min(len(chunk), remaining)
        if len(chunk) > remaining:
            truncated = True
    return b"".join(chunks), truncated


def _decode_cmd_bytes(data: bytes) -> str:
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        if sys.platform == "win32":
            return data.decode("gb18030", errors="replace")
        return data.decode("utf-8", errors="replace")


async def _execute_command(payload: dict[str, Any], context: ToolContext) -> ToolResult:
    command = str(payload.get("command", ""))
    for pattern in DENY_COMMAND_PATTERNS:
        if pattern.search(command):
            return ToolResult(f"命令被安全策略拒绝: {command}", True)
    popen_kwargs: dict[str, Any] = {}
    if sys.platform == "win32":
        # CREATE_SUSPENDED 消除 assign 前 cmd.exe 提前 spawn 子进程的竞态窗口
        popen_kwargs["creationflags"] = (
            getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) | _CREATE_SUSPENDED
        )
    else:
        popen_kwargs["start_new_session"] = True
    process = await asyncio.create_subprocess_shell(
        command,
        cwd=context.cwd,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=_child_env(context.cwd),
        **popen_kwargs,
    )
    job = None
    if sys.platform == "win32":
        resumed = False
        try:
            job = _create_windows_job_object()
            if job is not None and not job.assign(process.pid):
                job.close()
                job = None
        except BaseException:
            if job is not None:
                job.close()
                job = None
            resumed = _resume_process_threads(process.pid)
            if not resumed:
                _kill_process_tree(process)
            raise
        else:
            resumed = _resume_process_threads(process.pid)
        if not resumed:
            if job is not None:
                job.terminate()
                job.close()
                job = None
            else:
                _kill_process_tree(process)
            await process.wait()
            return ToolResult("无法恢复命令子进程执行", True)

    def _stop_process() -> None:
        if job is not None and job.terminate():
            return
        _kill_process_tree(process)

    try:
        (out_b, out_trunc), (err_b, err_trunc), _ = await asyncio.wait_for(
            asyncio.gather(
                _read_stream_capped(process.stdout, MAX_CMD_CAPTURE_BYTES),
                _read_stream_capped(process.stderr, MAX_CMD_CAPTURE_BYTES),
                process.wait(),
            ),
            timeout=_COMMAND_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError:
        await asyncio.to_thread(_stop_process)
        return ToolResult(
            "命令执行超时（55s），已强制终止整个命令进程组。",
            True,
        )
    finally:
        try:
            if process.returncode is None:
                kill_fut = asyncio.to_thread(_stop_process)
                try:
                    await asyncio.shield(kill_fut)
                    await asyncio.wait_for(process.wait(), timeout=2.0)
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001
                    pass
        finally:
            if job is not None:
                job.close()
    text = _decode_cmd_bytes(out_b) + _decode_cmd_bytes(err_b)
    if out_trunc or err_trunc:
        text += "\n... [输出超出上限已截断]"
    return ToolResult(
        f"exit={process.returncode}\n{text[:MAX_OUTPUT_CHARS]}",
        is_error=process.returncode not in (0, None),
    )


def get_builtin_tools() -> list[Tool]:
    return [
        Tool(
            name="read_file",
            description="读取工作区内的文本文件内容。",
            parameters=_object(
                {"path": {"type": "string", "description": "相对工作区的文件路径"}}, ["path"]
            ),
            handler=_read_file,
            required_keys=["path"],
        ),
        Tool(
            name="write_file",
            description="向工作区内写入文本文件（危险操作，需要人工确认）。",
            parameters=_object(
                {
                    "path": {"type": "string", "description": "相对工作区的文件路径"},
                    "content": {"type": "string", "description": "完整文件内容"},
                },
                ["path", "content"],
            ),
            handler=_write_file,
            is_read_only=False,
            requires_approval=True,
            required_keys=["path", "content"],
        ),
        Tool(
            name="edit_file",
            description="精确替换工作区内已有文件的指定片段并返回 unified diff（危险操作，需要人工确认）。",
            parameters=_object(
                {
                    "path": {"type": "string", "description": "相对工作区的文件路径"},
                    "old_string": {"type": "string", "description": "待替换的精确原文片段（默认须在文件中唯一匹配）"},
                    "new_string": {"type": "string", "description": "替换后的新文本"},
                    "replace_all": {"type": "boolean", "description": "是否替换全部匹配项，默认 false"},
                },
                ["path", "old_string", "new_string"],
            ),
            handler=_edit_file,
            is_read_only=False,
            requires_approval=True,
            required_keys=["path", "old_string", "new_string"],
        ),
        Tool(
            name="list_dir",
            description="列出工作区内某个目录的直接子项。",
            parameters=_object(
                {"path": {"type": "string", "description": "目录路径，默认 ."}}, []
            ),
            handler=_list_dir,
        ),
        Tool(
            name="glob_files",
            description="按 glob 模式在工作区内查找文件。",
            parameters=_object(
                {"pattern": {"type": "string", "description": "例如 **/*.py"}}, ["pattern"]
            ),
            handler=_glob_files,
            required_keys=["pattern"],
        ),
        Tool(
            name="grep_code",
            description="在工作区源码中按正则搜索文本，返回 文件路径:行号:内容。",
            parameters=_object(
                {
                    "pattern": {"type": "string", "description": "正则表达式"},
                    "path": {"type": "string", "description": "限定目录或文件"},
                },
                ["pattern"],
            ),
            handler=_grep_code,
            required_keys=["pattern"],
        ),
        Tool(
            name="execute_command",
            description="在工作区执行 shell 命令（危险操作，需要人工确认）。",
            parameters=_object(
                {"command": {"type": "string", "description": "要执行的命令"}}, ["command"]
            ),
            handler=_execute_command,
            is_read_only=False,
            requires_approval=True,
            required_keys=["command"],
        ),
    ]


class ToolRegistry:
    def __init__(self, tools: list[Tool] | None = None) -> None:
        self._tools: dict[str, Tool] = {}
        for tool in tools or get_builtin_tools():
            self._tools[tool.name] = tool

    def get(self, name: str) -> Tool | None:
        return self._tools.get(name)

    def definitions(self) -> list[dict[str, Any]]:
        return [tool.definition() for tool in self._tools.values()]

    def names(self) -> list[str]:
        return list(self._tools)
