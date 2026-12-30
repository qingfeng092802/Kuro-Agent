"""Resident multiplexed daemon mode for Kuro (`kuro --daemon`).

Reads NDJSON commands on stdin, runs multiple concurrent `run_id` tasks on a
single asyncio event loop (sharing the HTTP/HTTPS Keep-Alive pool), and emits
`run_id`-tagged NDJSON events on stdout.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
import uuid
from typing import Any

from .agent import Agent
from .config import load_config
from .llm import create_client
from .sessions import SessionStore, assert_safe_session_id
from .tools import ToolRegistry
from .types import event, json_safe


_MAX_STDIN_LINE_BYTES = 2_000_000
_MAX_CMD_QUEUE = 256


class _DaemonIO:
    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop
        self._queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self._sem = threading.Semaphore(_MAX_CMD_QUEUE)
        self._write_lock = threading.Lock()
        threading.Thread(target=self._read_stdin, daemon=True, name="kuro-daemon-stdin").start()

    def _safe_push(self, item: dict[str, Any] | None) -> None:
        if item is not None:
            self._sem.acquire()
        try:
            self._loop.call_soon_threadsafe(self._queue.put_nowait, item)
        except RuntimeError:
            if item is not None:
                self._sem.release()

    def _read_stdin(self) -> None:
        try:
            while True:
                raw = sys.stdin.readline(_MAX_STDIN_LINE_BYTES + 1)
                if not raw:
                    break
                if len(raw) > _MAX_STDIN_LINE_BYTES:
                    # Drop oversized line without buffering it fully in memory.
                    if not raw.endswith("\n"):
                        while True:
                            chunk = sys.stdin.readline(_MAX_STDIN_LINE_BYTES)
                            if not chunk or chunk.endswith("\n"):
                                break
                    continue
                line = raw.strip()
                if not line:
                    continue
                try:
                    cmd = json.loads(line)
                except ValueError:
                    continue
                if isinstance(cmd, dict):
                    self._safe_push(cmd)
        except (OSError, ValueError):
            pass
        finally:
            self._safe_push(None)

    async def next_command(self) -> dict[str, Any] | None:
        item = await self._queue.get()
        if item is not None:
            self._sem.release()
        return item

    def emit(self, payload: dict[str, Any]) -> None:
        try:
            encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
        except TypeError:
            encoded = json.dumps(json_safe(payload), ensure_ascii=False, separators=(",", ":")) + "\n"
        with self._write_lock:
            sys.stdout.write(encoded)
            sys.stdout.flush()


async def run_daemon() -> int:
    loop = asyncio.get_running_loop()
    io = _DaemonIO(loop)

    active_tasks: dict[str, asyncio.Task[None]] = {}
    pending_permissions: dict[str, tuple[str, asyncio.Future[str]]] = {}

    io.emit(event("daemon_ready", pid=os.getpid()))

    def _make_approval(run_id: str):
        async def _approval(request: dict[str, Any]) -> str:
            req_id = f"perm_{uuid.uuid4().hex}"
            fut: asyncio.Future[str] = loop.create_future()
            pending_permissions[req_id] = (run_id, fut)
            io.emit(
                event(
                    "permission_request",
                    run_id=run_id,
                    id=req_id,
                    name=request.get("name", "unknown"),
                    input=request.get("input", {}),
                    reason=request.get("reason", "危险操作需要确认"),
                )
            )
            try:
                return await asyncio.wait_for(fut, timeout=60.0)
            except asyncio.TimeoutError:
                io.emit(event("permission_timeout", run_id=run_id, id=req_id))
                return "deny"
            finally:
                pending_permissions.pop(req_id, None)

        return _approval

    async def _execute_job(cmd: dict[str, Any], compact_only: bool) -> None:
        run_id = str(cmd.get("run_id") or f"run_{uuid.uuid4().hex[:12]}")
        exit_code = 0
        try:
            cwd = str(cmd.get("cwd") or ".")
            overrides: dict[str, Any] = {}
            for key in ("model", "base_url", "api_key", "max_turns", "max_budget_tokens"):
                if cmd.get(key) is not None and cmd.get(key) != "":
                    overrides[key] = cmd[key]
            if cmd.get("mock") is True:
                overrides["mock"] = True
            elif cmd.get("mock") is False:
                overrides["mock"] = False

            config = load_config(cwd=cwd, overrides=overrides)
            if not config.api_key and not config.mock:
                io.emit(
                    event(
                        "error",
                        run_id=run_id,
                        code="NO_API_KEY",
                        message="未配置 API Key，请在设置页填写或启用 mock 模式。",
                    )
                )
                exit_code = 2
                return

            session_store: SessionStore | None = None
            history = []
            raw_sid = cmd.get("session_id")
            if isinstance(raw_sid, str) and raw_sid.strip():
                sid = assert_safe_session_id(raw_sid.strip())
                session_store = SessionStore(cwd=config.cwd, session_id=sid)
                if bool(cmd.get("resume")):
                    history = session_store.load_messages()

            agent = Agent(
                client=create_client(config),
                registry=ToolRegistry(),
                config=config,
                cwd=config.cwd,
                approval_callback=_make_approval(run_id),
                session_store=session_store,
            )

            stream = (
                agent.compact_session(
                    history,
                    session_id=raw_sid if isinstance(raw_sid, str) else None,
                    instructions=str(cmd.get("compact_instructions") or ""),
                )
                if compact_only
                else agent.run(
                    str(cmd.get("prompt") or ""),
                    session_id=raw_sid if isinstance(raw_sid, str) else None,
                    history=history,
                )
            )
            async for item in stream:
                tagged = dict(item)
                tagged["run_id"] = run_id
                io.emit(tagged)
        except asyncio.CancelledError:
            exit_code = 130
            raise
        except Exception as exc:  # noqa: BLE001
            exit_code = 1
            io.emit(event("error", run_id=run_id, code="AGENT_ERROR", message=str(exc)))
        finally:
            if session_store is not None:
                session_store.close()
            active_tasks.pop(run_id, None)
            # Clean up any orphaned permission futures for this run
            for rid, (owner_run, fut) in list(pending_permissions.items()):
                if owner_run == run_id:
                    pending_permissions.pop(rid, None)
                    if not fut.done():
                        fut.set_result("deny")
            io.emit(event("run_closed", run_id=run_id, code=exit_code))

    try:
        while True:
            cmd = await io.next_command()
            if cmd is None:
                break
            action = str(cmd.get("cmd") or cmd.get("type") or "")
            if action == "ping":
                io.emit(event("pong", id=str(cmd.get("id") or "")))
            elif action in {"run", "compact"}:
                run_id = str(cmd.get("run_id") or f"run_{uuid.uuid4().hex[:12]}")
                cmd["run_id"] = run_id
                if run_id in active_tasks:
                    io.emit(
                        event(
                            "error",
                            run_id=run_id,
                            code="DUPLICATE_RUN_ID",
                            message=f"run_id 已在运行中: {run_id}",
                        )
                    )
                    continue
                task = asyncio.create_task(_execute_job(cmd, compact_only=(action == "compact")))
                active_tasks[run_id] = task

                def _ensure_closed(done_task: asyncio.Task[None], rid: str = run_id) -> None:
                    if rid in active_tasks:
                        active_tasks.pop(rid, None)
                        code = 130 if done_task.cancelled() else 1
                        io.emit(event("run_closed", run_id=rid, code=code))

                task.add_done_callback(_ensure_closed)
            elif action == "abort":
                target_id = str(cmd.get("run_id") or "")
                task = active_tasks.get(target_id)
                if task and not task.done():
                    task.cancel()
            elif action == "permission_response":
                req_id = str(cmd.get("id") or "")
                entry = pending_permissions.get(req_id)
                if entry is not None:
                    owner_run, fut = entry
                    target_run = cmd.get("run_id")
                    if isinstance(target_run, str) and target_run and target_run != owner_run:
                        continue
                    if not fut.done():
                        fut.set_result("allow" if cmd.get("decision") == "allow" else "deny")
            elif action == "shutdown":
                break
    finally:
        for task in list(active_tasks.values()):
            if not task.done():
                task.cancel()
        if active_tasks:
            await asyncio.gather(*active_tasks.values(), return_exceptions=True)

    return 0
