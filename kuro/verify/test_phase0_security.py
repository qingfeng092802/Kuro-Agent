"""Phase 0 security & sandbox regression tests for kuro kernel & kuro-web."""

from __future__ import annotations

import asyncio
import importlib.util
import io
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
KURO_SRC = REPO_ROOT / "kuro" / "src"
if str(KURO_SRC) not in sys.path:
    sys.path.insert(0, str(KURO_SRC))

from kuro.tools import (  # noqa: E402
    ToolContext,
    ToolRegistry,
    _child_env,
    _execute_command,
    _glob_files,
    _grep_code,
)


def _pid_alive(pid: int) -> bool:
    if sys.platform == "win32":
        res = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
            capture_output=True,
            text=True,
            check=False,
        )
        return str(pid) in res.stdout
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class TestPhase0ToolsSecurity(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.parent = Path(self._tmp.name)
        self.workspace = self.parent / "workspace"
        self.workspace.mkdir()
        (self.parent / "outside_secret.txt").write_text("OUTSIDE_SECRET_123", encoding="utf-8")
        (self.workspace / "app.py").write_text("normal_token = 'ok'\n", encoding="utf-8")
        (self.workspace / ".env").write_text("KURO_API_KEY=sk-secret-env\n", encoding="utf-8")
        (self.workspace / "credentials.json").write_text(
            '{"secret": "AKIA_TEST_CREDENTIAL"}\n', encoding="utf-8"
        )
        nm = self.workspace / "node_modules" / "pkg"
        nm.mkdir(parents=True)
        (nm / "index.js").write_text("normal_token = 'ignored'\n", encoding="utf-8")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    async def test_glob_files_blocks_traversal_and_sensitive_files(self) -> None:
        ctx = ToolContext(cwd=str(self.workspace))
        registry = ToolRegistry()
        glob_tool = registry.get("glob_files")
        assert glob_tool is not None

        res_parent = await glob_tool.execute({"pattern": "../*"}, ctx)
        self.assertTrue(res_parent.is_error, f"Expected error for ../*, got: {res_parent}")
        self.assertNotIn("outside_secret.txt", res_parent.content)

        res_abs = await glob_tool.execute({"pattern": str(self.parent / "*.txt")}, ctx)
        self.assertTrue(res_abs.is_error, f"Expected error for absolute glob, got: {res_abs}")

        res_all = await _glob_files({"pattern": "**/*"}, ctx)
        self.assertFalse(res_all.is_error)
        self.assertIn("app.py", res_all.content)
        self.assertNotIn(".env", res_all.content)
        self.assertNotIn("credentials.json", res_all.content)

    async def test_glob_files_blocks_symlink_escape(self) -> None:
        outside_file = self.parent / "outside_secret.txt"
        link_path = self.workspace / "escape_link.txt"
        ctx = ToolContext(cwd=str(self.workspace))
        try:
            link_path.symlink_to(outside_file)
            res = await _glob_files({"pattern": "*"}, ctx)
            self.assertNotIn("escape_link.txt", res.content)
        except OSError:
            # Windows without Developer Mode blocks real symlink creation;
            # simulate a workspace entry resolving outside root.
            fake_link = self.workspace / "escape_link.txt"
            orig_resolve = Path.resolve

            def fake_resolve(p: Path, strict: bool = False) -> Path:
                if p.name == "escape_link.txt":
                    return outside_file
                return orig_resolve(p, strict=strict)

            with (
                mock.patch.object(Path, "glob", return_value=[fake_link]),
                mock.patch.object(Path, "is_file", return_value=True),
                mock.patch.object(Path, "resolve", fake_resolve),
            ):
                res = await _glob_files({"pattern": "*"}, ctx)
            self.assertNotIn("escape_link.txt", res.content)

    async def test_grep_code_blocks_sensitive_files_and_skips_noise_dirs(self) -> None:
        ctx = ToolContext(cwd=str(self.workspace))

        res_cred = await _grep_code({"pattern": "AKIA_TEST_CREDENTIAL"}, ctx)
        self.assertNotIn("AKIA_TEST_CREDENTIAL", res_cred.content)
        self.assertNotIn("credentials.json", res_cred.content)

        res_env = await _grep_code({"pattern": "sk-secret-env", "path": ".env"}, ctx)
        self.assertNotIn("sk-secret-env", res_env.content)

        res_code = await _grep_code({"pattern": "normal_token"}, ctx)
        self.assertIn("app.py", res_code.content)
        self.assertNotIn("node_modules", res_code.content)

    def test_child_env_strict_whitelist_no_secret_leak(self) -> None:
        injected = {
            "PRIVATE_KEY": "priv-test-value",
            "DATABASE_URL": "postgres://user:pass@localhost/db",
            "AWS_ACCESS_KEY_ID": "AKIA_TEST_KEY",
            "KURO_BASE_URL": "https://private.example.com",
            "KURO_API_KEY": "sk-test-secret",
            "VIRTUAL_ENV": str(self.workspace / ".venv"),
            "http_proxy": "http://127.0.0.1:7890",
        }
        with mock.patch.dict(os.environ, injected, clear=False):
            env = _child_env(str(self.workspace))

        for secret_key in (
            "PRIVATE_KEY",
            "DATABASE_URL",
            "AWS_ACCESS_KEY_ID",
            "KURO_BASE_URL",
            "KURO_API_KEY",
        ):
            self.assertNotIn(secret_key, env, f"{secret_key} leaked into child env")

        self.assertEqual(env.get("KURO_SANDBOX_CWD"), str(self.workspace))
        self.assertEqual(env.get("VIRTUAL_ENV"), injected["VIRTUAL_ENV"])
        # Windows os.environ uppercases keys; POSIX preserves lowercase
        self.assertEqual(
            env.get("http_proxy") or env.get("HTTP_PROXY"),
            injected["http_proxy"],
        )
        if "PATH" in os.environ:
            self.assertTrue("PATH" in env or "Path" in env)

    async def test_execute_command_kills_tree_on_outer_cancel(self) -> None:
        pid_file = self.workspace / "child.pid"
        cmd = (
            f'"{sys.executable}" -c '
            f'"import os, pathlib, time; '
            f'pathlib.Path(r\'{pid_file}\').write_text(str(os.getpid())); '
            f'time.sleep(30)"'
        )
        ctx = ToolContext(cwd=str(self.workspace))
        task = asyncio.create_task(_execute_command({"command": cmd}, ctx))

        deadline = time.monotonic() + 5.0
        while not pid_file.exists() and time.monotonic() < deadline:
            await asyncio.sleep(0.05)
        self.assertTrue(pid_file.exists(), "Test child process did not start")
        child_pid = int(pid_file.read_text(encoding="utf-8").strip())

        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task

        # Give OS process reaper a short moment
        for _ in range(20):
            if not _pid_alive(child_pid):
                break
            await asyncio.sleep(0.05)

        alive = _pid_alive(child_pid)
        if alive:
            # Clean up leaked orphan in Red phase before failing assertion
            if sys.platform == "win32":
                subprocess.run(
                    ["taskkill", "/pid", str(child_pid), "/T", "/F"],
                    capture_output=True,
                    check=False,
                )
            else:
                try:
                    os.kill(child_pid, 9)
                except OSError:
                    pass
        self.assertFalse(alive, f"Orphan child process {child_pid} survived task cancellation")

    @unittest.skipUnless(sys.platform == "win32", "Windows Job Object only")
    async def test_windows_job_object_kills_grandchild_and_closes_idempotently(self) -> None:
        import ctypes

        from kuro.tools import _JobObjectExtendedLimitInfo, _WinJobObject

        if ctypes.sizeof(ctypes.c_void_p) == 8:
            self.assertEqual(ctypes.sizeof(_JobObjectExtendedLimitInfo), 144)

        job = _WinJobObject.create()
        self.assertIsNotNone(job)
        assert job is not None
        job.close()
        job.close()  # 幂等关闭

        pid_file = self.workspace / "grandchild.pid"
        grandchild_py = self.workspace / "grandchild.py"
        parent_py = self.workspace / "parent.py"
        grandchild_py.write_text(
            "import os, pathlib, time\n"
            f"pathlib.Path({str(pid_file)!r}).write_text(str(os.getpid()), encoding='utf-8')\n"
            "time.sleep(30)\n",
            encoding="utf-8",
        )
        parent_py.write_text(
            "import subprocess, sys, time\n"
            f"subprocess.Popen([sys.executable, {str(grandchild_py)!r}])\n"
            "time.sleep(30)\n",
            encoding="utf-8",
        )
        cmd = f'"{sys.executable}" "{parent_py}"'
        ctx = ToolContext(cwd=str(self.workspace))
        task = asyncio.create_task(_execute_command({"command": cmd}, ctx))

        deadline = time.monotonic() + 5.0
        while not pid_file.exists() and time.monotonic() < deadline:
            await asyncio.sleep(0.05)
        self.assertTrue(pid_file.exists(), "Test grandchild process did not start")
        grandchild_pid = int(pid_file.read_text(encoding="utf-8").strip())

        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task

        for _ in range(20):
            if not _pid_alive(grandchild_pid):
                break
            await asyncio.sleep(0.05)

        alive = _pid_alive(grandchild_pid)
        if alive:
            subprocess.run(
                ["taskkill", "/pid", str(grandchild_pid), "/T", "/F"],
                capture_output=True,
                check=False,
            )
        self.assertFalse(alive, f"Grandchild process {grandchild_pid} survived Job Object cleanup")


class TestPhase0KuroWebSecurity(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        spec = importlib.util.spec_from_file_location(
            "kuro_web_server", REPO_ROOT / "archive" / "kuro-web" / "server.py"
        )
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        cls.mod = mod

    def _make_handler(self, headers: dict[str, str] | None = None, body: bytes = b""):
        handler = self.mod.Handler.__new__(self.mod.Handler)
        handler.headers = headers or {}
        handler.rfile = io.BytesIO(body)
        handler.wfile = io.BytesIO()
        responses: list[tuple[int, dict[str, str]]] = []
        handler._responses = responses
        handler._last_headers = {}

        def send_response(code: int, message: str | None = None) -> None:
            handler._last_headers = {}
            responses.append((code, handler._last_headers))

        def send_header(k: str, v: str) -> None:
            handler._last_headers[k.lower()] = v

        def end_headers() -> None:
            pass

        handler.send_response = send_response
        handler.send_header = send_header
        handler.end_headers = end_headers
        return handler

    def test_serve_static_blocks_sibling_prefix_bypass(self) -> None:
        web_root = self.mod.WEB_ROOT.resolve()
        sibling_dir = web_root.parent / f"{web_root.name}-sibling-test"
        sibling_dir.mkdir(exist_ok=True)
        secret_file = sibling_dir / "leak.txt"
        secret_file.write_text("SIBLING_LEAK", encoding="utf-8")
        try:
            handler = self._make_handler()
            handler._serve_static(f"/../{sibling_dir.name}/leak.txt")
            self.assertEqual(handler._responses[0][0], 404)
            self.assertNotIn(b"SIBLING_LEAK", handler.wfile.getvalue())
        finally:
            secret_file.unlink(missing_ok=True)
            sibling_dir.rmdir()

    def test_read_json_rejects_invalid_and_oversized_content_length(self) -> None:
        h_invalid = self._make_handler(headers={"content-length": "not-a-number"})
        with self.assertRaises(ValueError):
            h_invalid._read_json()

        h_huge = self._make_handler(headers={"content-length": str(2 * 1024 * 1024)})
        with self.assertRaises(ValueError):
            h_huge._read_json()


if __name__ == "__main__":
    unittest.main()
