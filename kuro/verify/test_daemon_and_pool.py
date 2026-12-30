from __future__ import annotations

import http.server
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
KURO_SRC = REPO_ROOT / "kuro" / "src"
KURO_ENTRY = REPO_ROOT / "kuro" / "kuro.py"
if str(KURO_SRC) not in sys.path:
    sys.path.insert(0, str(KURO_SRC))

from kuro.config import Config  # noqa: E402
from kuro.llm import OpenAICompatibleClient  # noqa: E402
from kuro.types import Message  # noqa: E402


class TestDaemonAndKeepAlivePool(unittest.IsolatedAsyncioTestCase):
    def test_daemon_ping_concurrent_mock_runs_and_shutdown(self) -> None:
        with tempfile.TemporaryDirectory(prefix="kuro_daemon_test_") as tmp:
            env = dict(os.environ)
            env["KURO_HOME"] = tmp
            env["PYTHONIOENCODING"] = "utf-8"

            proc = subprocess.Popen(
                [sys.executable, str(KURO_ENTRY), "--daemon"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                env=env,
            )
            try:
                assert proc.stdin is not None and proc.stdout is not None

                # 1. daemon_ready
                ready_line = proc.stdout.readline()
                self.assertTrue(ready_line, "daemon should emit daemon_ready")
                ready = json.loads(ready_line)
                self.assertEqual(ready.get("type"), "daemon_ready")

                # 2. ping / pong
                proc.stdin.write(json.dumps({"cmd": "ping", "id": "p1"}) + "\n")
                proc.stdin.flush()
                pong = json.loads(proc.stdout.readline())
                self.assertEqual(pong.get("type"), "pong")
                self.assertEqual(pong.get("id"), "p1")

                # 3. Two concurrent mock runs multiplexed by run_id
                for rid, sid in (("run_a", "session_alpha"), ("run_b", "session_beta")):
                    proc.stdin.write(
                        json.dumps(
                            {
                                "cmd": "run",
                                "run_id": rid,
                                "session_id": sid,
                                "cwd": tmp,
                                "prompt": f"hello from {rid}",
                                "mock": True,
                            }
                        )
                        + "\n"
                    )
                proc.stdin.flush()

                closed: dict[str, int] = {}
                seen_complete: set[str] = set()
                while len(closed) < 2:
                    line = proc.stdout.readline()
                    self.assertTrue(line, "unexpected EOF while waiting for daemon runs")
                    ev = json.loads(line)
                    rid = ev.get("run_id")
                    if ev.get("type") == "done" and isinstance(rid, str):
                        seen_complete.add(rid)
                    elif ev.get("type") == "run_closed" and isinstance(rid, str):
                        closed[rid] = int(ev.get("code", -1))

                self.assertEqual(closed, {"run_a": 0, "run_b": 0})
                self.assertEqual(seen_complete, {"run_a", "run_b"})

                # 4. Graceful shutdown
                proc.stdin.write(json.dumps({"cmd": "shutdown"}) + "\n")
                proc.stdin.flush()
                proc.stdin.close()
                rc = proc.wait(timeout=10)
                self.assertEqual(rc, 0)
            finally:
                if proc.poll() is None:
                    if sys.platform == "win32":
                        subprocess.run(["taskkill", "/pid", str(proc.pid), "/T", "/F"], capture_output=True)
                    else:
                        proc.kill()
                    proc.wait(timeout=5)

    def test_daemon_abort_cancels_inflight_run(self) -> None:
        def _pid_alive(pid: int) -> bool:
            if sys.platform == "win32":
                import ctypes

                kernel32 = ctypes.windll.kernel32
                handle = kernel32.OpenProcess(0x1000, False, pid)
                if not handle:
                    return False
                try:
                    exit_code = ctypes.c_ulong()
                    if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                        return False
                    return exit_code.value == 259  # STILL_ACTIVE
                finally:
                    kernel32.CloseHandle(handle)
            try:
                os.kill(pid, 0)
                return True
            except OSError:
                return False

        release_sse = threading.Event()
        with tempfile.TemporaryDirectory(prefix="kuro_daemon_abort_") as tmp:
            pid_file = Path(tmp) / "child.pid"
            child_script = (
                "import os, pathlib, time; "
                "pathlib.Path('child.pid').write_text(str(os.getpid()), encoding='utf-8'); "
                "time.sleep(30)"
            )
            sleep_cmd = f'{sys.executable} -c "{child_script}"'

            class AbortMockHandler(http.server.BaseHTTPRequestHandler):
                protocol_version = "HTTP/1.1"

                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    return

                def do_POST(self) -> None:  # noqa: N802
                    length = int(self.headers.get("Content-Length") or "0")
                    body = json.loads(self.rfile.read(length).decode("utf-8"))
                    prompt_text = json.dumps(body.get("messages", []), ensure_ascii=False)
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    if "sse_hang" in prompt_text:
                        chunk = json.dumps(
                            {"choices": [{"index": 0, "delta": {"content": "started"}, "finish_reason": None}]}
                        )
                        self.wfile.write(f"data: {chunk}\n\n".encode("utf-8"))
                        self.wfile.flush()
                        release_sse.wait(timeout=15)
                        return
                    # Trigger execute_command tool call so we verify child tree termination
                    tc = {
                        "choices": [
                            {
                                "index": 0,
                                "delta": {
                                    "tool_calls": [
                                        {
                                            "index": 0,
                                            "id": "call_cmd_1",
                                            "function": {
                                                "name": "execute_command",
                                                "arguments": json.dumps({"command": sleep_cmd}),
                                            },
                                        }
                                    ]
                                },
                                "finish_reason": "tool_calls",
                            }
                        ]
                    }
                    self.wfile.write(f"data: {json.dumps(tc)}\n\n".encode("utf-8"))
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()

            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), AbortMockHandler)
            server_thread = threading.Thread(target=server.serve_forever, daemon=True)
            server_thread.start()
            env = dict(os.environ)
            env["KURO_HOME"] = tmp
            env["PYTHONIOENCODING"] = "utf-8"

            # Patch load_config inside test subprocess only so production HTTPS SSRF guard stays intact
            runner_code = (
                f"import asyncio, sys; sys.path.insert(0, r'{KURO_SRC}'); "
                f"import kuro.config as kc, kuro.daemon as kd; "
                f"from pathlib import Path; "
                f"kd.load_config = lambda cwd=None, overrides=None: kc.Config("
                f"api_key=str((overrides or {{}}).get('api_key', 'test-key')), "
                f"base_url=str((overrides or {{}}).get('base_url', '')), "
                f"model=str((overrides or {{}}).get('model', 'test-model')), "
                f"mock=bool((overrides or {{}}).get('mock', False)), "
                f"cwd=str(Path(cwd or '.').resolve())); "
                f"raise SystemExit(asyncio.run(kd.run_daemon()))"
            )
            proc = subprocess.Popen(
                [sys.executable, "-c", runner_code],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                env=env,
            )
            lines_q: queue.Queue[str | None] = queue.Queue()

            def _reader() -> None:
                assert proc.stdout is not None
                for raw in proc.stdout:
                    lines_q.put(raw)
                lines_q.put(None)

            threading.Thread(target=_reader, daemon=True).start()

            def _next_event(timeout: float = 5.0) -> dict[str, object]:
                raw = lines_q.get(timeout=timeout)
                self.assertIsNotNone(raw, "unexpected EOF from daemon stdout")
                return json.loads(raw)  # type: ignore[arg-type]

            try:
                assert proc.stdin is not None
                ready = _next_event()
                self.assertEqual(ready.get("type"), "daemon_ready")
                self.assertEqual(ready.get("pid"), proc.pid)

                port = server.server_address[1]
                # Case 1: abort in-flight SSE stream
                proc.stdin.write(
                    json.dumps(
                        {
                            "cmd": "run",
                            "run_id": "run_sse_abort",
                            "session_id": "session_sse_abort",
                            "cwd": tmp,
                            "prompt": "sse_hang please",
                            "base_url": f"http://127.0.0.1:{port}/v1",
                            "api_key": "test-key",
                            "model": "test-model",
                            "mock": False,
                        }
                    )
                    + "\n"
                )
                proc.stdin.flush()

                saw_delta = False
                deadline = time.monotonic() + 5.0
                while not saw_delta and time.monotonic() < deadline:
                    ev = _next_event(timeout=max(0.1, deadline - time.monotonic()))
                    if ev.get("run_id") == "run_sse_abort":
                        if ev.get("type") == "text_delta":
                            saw_delta = True
                        elif ev.get("type") in {"error", "run_closed"}:
                            self.fail(f"unexpected early termination before text_delta: {ev}")
                self.assertTrue(saw_delta, "expected text_delta before aborting SSE stream")

                t_abort = time.monotonic()
                proc.stdin.write(json.dumps({"cmd": "abort", "run_id": "run_sse_abort"}) + "\n")
                proc.stdin.flush()

                sse_closed_code = None
                deadline = time.monotonic() + 5.0
                while sse_closed_code is None and time.monotonic() < deadline:
                    ev = _next_event(timeout=max(0.1, deadline - time.monotonic()))
                    if ev.get("run_id") == "run_sse_abort" and ev.get("type") == "run_closed":
                        sse_closed_code = ev.get("code")
                self.assertEqual(sse_closed_code, 130)
                self.assertLess(time.monotonic() - t_abort, 3.0)

                # Case 2: abort in-flight execute_command child process tree
                proc.stdin.write(
                    json.dumps(
                        {
                            "cmd": "run",
                            "run_id": "run_cmd_abort",
                            "session_id": "session_cmd_abort",
                            "cwd": tmp,
                            "prompt": "run slow cmd",
                            "base_url": f"http://127.0.0.1:{port}/v1",
                            "api_key": "test-key",
                            "model": "test-model",
                            "mock": False,
                        }
                    )
                    + "\n"
                )
                proc.stdin.flush()

                seen_cmd_events: list[dict[str, object]] = []
                deadline = time.monotonic() + 8.0
                while not pid_file.is_file() and time.monotonic() < deadline:
                    try:
                        ev = lines_q.get(timeout=0.1)
                    except queue.Empty:
                        continue
                    self.assertIsNotNone(ev, "unexpected EOF waiting for permission_request")
                    parsed = json.loads(ev)  # type: ignore[arg-type]
                    if parsed.get("run_id") == "run_cmd_abort":
                        seen_cmd_events.append(parsed)
                        if parsed.get("type") == "permission_request":
                            proc.stdin.write(
                                json.dumps(
                                    {
                                        "cmd": "permission_response",
                                        "id": parsed["id"],
                                        "decision": "allow",
                                    }
                                )
                                + "\n"
                            )
                            proc.stdin.flush()
                        elif parsed.get("type") in {"tool_result", "error", "run_closed"}:
                            self.fail(f"command exited before creating child.pid: {seen_cmd_events}")

                self.assertTrue(pid_file.is_file(), f"child command did not write its PID file in time; events={seen_cmd_events}")
                child_pid = int(pid_file.read_text(encoding="utf-8").strip())
                self.assertTrue(_pid_alive(child_pid), "expected child process to be alive before abort")

                proc.stdin.write(json.dumps({"cmd": "abort", "run_id": "run_cmd_abort"}) + "\n")
                proc.stdin.flush()

                cmd_closed_code = None
                deadline = time.monotonic() + 5.0
                while cmd_closed_code is None and time.monotonic() < deadline:
                    ev = _next_event(timeout=max(0.1, deadline - time.monotonic()))
                    if ev.get("run_id") == "run_cmd_abort" and ev.get("type") == "run_closed":
                        cmd_closed_code = ev.get("code")
                self.assertEqual(cmd_closed_code, 130)

                kill_deadline = time.monotonic() + 3.0
                while _pid_alive(child_pid) and time.monotonic() < kill_deadline:
                    time.sleep(0.05)
                self.assertFalse(_pid_alive(child_pid), f"child process {child_pid} should be terminated after abort")

                # Daemon remains responsive after cancellations
                proc.stdin.write(json.dumps({"cmd": "ping", "id": "after_abort"}) + "\n")
                proc.stdin.flush()
                pong = _next_event(timeout=3.0)
                self.assertEqual(pong.get("type"), "pong")
                self.assertEqual(pong.get("id"), "after_abort")

                proc.stdin.write(json.dumps({"cmd": "shutdown"}) + "\n")
                proc.stdin.flush()
                proc.stdin.close()
                self.assertEqual(proc.wait(timeout=10), 0)
            finally:
                release_sse.set()
                server.shutdown()
                server.server_close()
                if pid_file.is_file():
                    try:
                        pid = int(pid_file.read_text(encoding="utf-8").strip())
                        if _pid_alive(pid):
                            if sys.platform == "win32":
                                subprocess.run(["taskkill", "/pid", str(pid), "/T", "/F"], capture_output=True)
                            else:
                                os.kill(pid, 9)
                    except (OSError, ValueError):
                        pass
                if proc.poll() is None:
                    if sys.platform == "win32":
                        subprocess.run(["taskkill", "/pid", str(proc.pid), "/T", "/F"], capture_output=True)
                    else:
                        proc.kill()
                    proc.wait(timeout=5)

    async def test_keep_alive_pool_reuses_http11_socket(self) -> None:
        client_ports: list[int] = []
        sse_body = (
            b'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n'
            b'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
            b"data: [DONE]\n\n"
        )

        class KeepAliveHandler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length") or "0")
                if length > 0:
                    self.rfile.read(length)
                client_ports.append(self.client_address[1])
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(sse_body)))
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                self.wfile.write(sse_body)
                self.wfile.flush()

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), KeepAliveHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            cfg = Config(
                api_key="test-key",
                base_url=f"http://127.0.0.1:{port}/v1",
                model="test-model",
            )
            client = OpenAICompatibleClient(cfg)

            for _ in range(2):
                chunks = [
                    ev
                    async for ev in client.chat(
                        messages=[Message(role="user", content="ping")],
                        tools=[],
                        system_prompt="sys",
                    )
                ]
                self.assertTrue(any(ev.get("type") == "text_delta" for ev in chunks))

            self.assertEqual(len(client_ports), 2)
            self.assertEqual(
                len(set(client_ports)),
                1,
                f"Expected Keep-Alive TCP socket reuse (1 client port), got ports={client_ports}",
            )
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
