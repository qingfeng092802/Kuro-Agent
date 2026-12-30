"""Phase 1 (2.3) regression tests for session persistence, --resume, compact, and token budget."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
KURO_SRC = REPO_ROOT / "kuro" / "src"
if str(KURO_SRC) not in sys.path:
    sys.path.insert(0, str(KURO_SRC))

from kuro.agent import Agent, _compact  # noqa: E402
from kuro.cli import main as cli_main  # noqa: E402
from kuro.config import Config  # noqa: E402
from kuro.tools import ToolRegistry  # noqa: E402
from kuro.types import Message, Usage, event  # noqa: E402


class TestPhase1SessionsAndCompact(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.root = Path(self._tmp.name)
        self.home = self.root / "home"
        self.cwd = self.root / "proj"
        self.home.mkdir()
        self.cwd.mkdir()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_cli_session_persist_resume_and_compact_only(self) -> None:
        sid = "sess_persist_001"
        with mock.patch.dict(os.environ, {"KURO_HOME": str(self.home)}, clear=False):
            # Turn 1: create session
            code1 = cli_main(
                [
                    "--mock",
                    "--ndjson",
                    "--cwd",
                    str(self.cwd),
                    "--session-id",
                    sid,
                    "-p",
                    "请检查项目结构",
                ]
            )
            self.assertEqual(code1, 0)

            db_path = self.home / ".kuro" / "sessions" / "kuro_sessions.db"
            self.assertTrue(db_path.is_file(), f"expected SQLite DB at {db_path}")

            # Compact via --compact-only
            code2 = cli_main(
                [
                    "--mock",
                    "--ndjson",
                    "--cwd",
                    str(self.cwd),
                    "--session-id",
                    sid,
                    "--resume",
                    "--compact-only",
                ]
            )
            self.assertEqual(code2, 0)
            import sqlite3

            conn = sqlite3.connect(str(db_path))
            try:
                rows = conn.execute(
                    "SELECT entry_type, subtype FROM messages WHERE session_id = ? ORDER BY seq ASC",
                    (sid,),
                ).fetchall()
            finally:
                conn.close()
            self.assertTrue(
                any(etype == "system" and subtype == "compact_boundary" for etype, subtype in rows),
                "expected compact_boundary entry in SQLite after --compact-only",
            )

    def test_compact_preserves_first_user_goal_and_keeps_tool_pairs(self) -> None:
        cfg = Config(
            context_window=2000,
            max_tokens=500,
            reserve_tokens=500,
            compression_threshold=0.5,
            compression_target=0.3,
        )
        # available_input_budget = 1000, trigger = 500, target = 300
        goal = Message(role="user", content="首要目标：重构登录模块")
        filler = "x" * 1600
        tc1 = {"id": "call_1", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}
        messages = [
            goal,
            Message(role="assistant", content="", tool_calls=[tc1]),
            Message(role="tool", content=filler, tool_call_id="call_1"),
            Message(role="assistant", content="中间分析 " + ("y" * 1600)),
            Message(role="user", content="继续"),
            Message(role="assistant", content="完成"),
        ]
        kept, before, after, compressed = _compact(messages, "system", cfg)
        self.assertTrue(compressed)
        self.assertLess(after, before)
        self.assertEqual(kept[0].role, "user")
        self.assertEqual(kept[0].content, goal.content, "first user goal must be preserved")
        # Must never start immediately after goal with an orphan tool message
        for idx, msg in enumerate(kept):
            if msg.role == "tool":
                self.assertGreater(idx, 0)
                self.assertEqual(kept[idx - 1].role, "assistant")
                self.assertTrue(kept[idx - 1].tool_calls)

    async def test_resume_passes_previous_history_to_next_turn(self) -> None:
        from kuro.sessions import SessionStore

        sid = "sess_resume_002"
        with mock.patch.dict(os.environ, {"KURO_HOME": str(self.home)}, clear=False):
            seen_first_contents: list[list[str]] = []

            class _CaptureClient:
                model_name = "capture"
                provider_name = "fake"
                max_context_window = 64_000

                async def chat(
                    self, messages: list[Message], tools: list[dict[str, Any]], system_prompt: str
                ) -> AsyncIterator[dict[str, Any]]:
                    seen_first_contents.append([f"{m.role}:{m.content}" for m in messages])
                    yield event("text_delta", text=f"reply-{len(seen_first_contents)}")
                    yield event("message_end", stop_reason="end_turn")

            store = SessionStore(cwd=str(self.cwd), session_id=sid)
            agent1 = Agent(
                client=_CaptureClient(),
                registry=ToolRegistry(),
                config=Config(max_turns=3),
                cwd=str(self.cwd),
                session_store=store,
            )
            _ = [ev async for ev in agent1.run("第一轮问题：记住暗号 42")]

            history = store.load_messages()
            agent2 = Agent(
                client=_CaptureClient(),
                registry=ToolRegistry(),
                config=Config(max_turns=3),
                cwd=str(self.cwd),
                session_store=store,
            )
            _ = [ev async for ev in agent2.run("第二轮问题：暗号是什么", history=history)]

            self.assertEqual(len(seen_first_contents), 2)
            self.assertTrue(
                any("暗号 42" in item for item in seen_first_contents[1]),
                f"turn 2 must see turn 1 history, got {seen_first_contents[1]}",
            )

    async def test_max_budget_tokens_triggers_budget_exceeded(self) -> None:
        class _ExpensiveClient:
            model_name = "fake-cost"
            provider_name = "fake"
            max_context_window = 128_000

            async def chat(
                self, messages: list[Message], tools: list[dict[str, Any]], system_prompt: str
            ) -> AsyncIterator[dict[str, Any]]:
                yield event(
                    "tool_call_delta",
                    tool_call={
                        "index": 0,
                        "id": "c1",
                        "function": {"name": "list_dir", "arguments": '{"path":"."}'},
                    },
                )
                yield event("usage", usage=Usage(input_tokens=400, output_tokens=150).to_dict())
                yield event("message_end", stop_reason="tool_use")

        cfg = Config(max_turns=5, max_budget_tokens=500)
        agent = Agent(client=_ExpensiveClient(), registry=ToolRegistry(), config=cfg, cwd=str(self.cwd))
        events = [ev async for ev in agent.run("hi")]
        err = next((ev for ev in events if ev["type"] == "error"), None)
        self.assertIsNotNone(err)
        self.assertEqual(err.get("code"), "BUDGET_EXCEEDED")

    async def test_compact_with_llm_summary_and_run_summary_snapshot(self) -> None:
        from kuro.agent import _compact_with_summary
        from kuro.sessions import SessionStore

        class _SummaryClient:
            model_name = "fake-summarizer"
            provider_name = "fake"
            max_context_window = 64_000

            async def chat(
                self, messages: list[Message], tools: list[dict[str, Any]], system_prompt: str
            ) -> AsyncIterator[dict[str, Any]]:
                yield event("text_delta", text="已完成登录与测试骨架，下一步接入校验")
                yield event("message_end", stop_reason="end_turn")

        cfg = Config(api_key="sk-should-never-leak-to-jsonl", max_turns=3)
        history = [
            Message(role="user", content="首要目标：完善鉴权"),
            Message(role="assistant", content="先读 auth.py"),
            Message(role="user", content="结果如何"),
            Message(role="assistant", content="发现了空指针"),
            Message(role="user", content="修一下"),
            Message(role="assistant", content="已修复"),
        ]
        rebuilt, _, _, did_compact, summary, _ = await _compact_with_summary(
            _SummaryClient(), history, "sys", cfg, instructions="保留关键文件名", force=True
        )
        self.assertTrue(did_compact)
        self.assertIn("已完成登录与测试骨架", summary)
        self.assertEqual(rebuilt[0].content, "首要目标：完善鉴权")
        self.assertIn("[上下文摘要]", str(rebuilt[1].content))

        # Run agent with SessionStore (default sqlite) and verify runs table excludes api_key
        with mock.patch.dict(os.environ, {"KURO_HOME": str(self.home)}, clear=False):
            store = SessionStore(cwd=str(self.cwd), session_id="sess_summary_01")
            agent = Agent(
                client=_SummaryClient(),
                registry=ToolRegistry(),
                config=cfg,
                cwd=str(self.cwd),
                session_store=store,
            )
            _ = [ev async for ev in agent.run("总结变更")]
            self.assertTrue(store.db_path.is_file())
            import sqlite3

            conn = sqlite3.connect(str(store.db_path))
            try:
                mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
                self.assertEqual(str(mode).lower(), "wal")
                row = conn.execute(
                    "SELECT status, config_json, prompt_preview FROM runs WHERE session_id = ?",
                    ("sess_summary_01",),
                ).fetchone()
                self.assertIsNotNone(row)
                self.assertNotIn("sk-should-never-leak-to-jsonl", str(row))
            finally:
                conn.close()

    def test_sqlite_fts5_migration_and_jsonl_rollback(self) -> None:
        from kuro.sessions import SessionStore, search_sessions_sqlite

        sid = "sess_migrate_01"
        # 1. Write legacy JSONL under KURO_STORAGE=jsonl rollback switch
        with mock.patch.dict(
            os.environ,
            {"KURO_HOME": str(self.home), "KURO_STORAGE": "jsonl"},
            clear=False,
        ):
            jstore = SessionStore(cwd=str(self.cwd), session_id=sid)
            self.assertEqual(jstore.storage_mode, "jsonl")
            jstore.append_meta({"model": "legacy-model"})
            jstore.append_message(Message(role="user", content="请排查量子鉴权故障 code42"))
            jstore.append_message(Message(role="assistant", content="已定位 token 过期边界"))
            jstore.close()
            self.assertTrue(jstore.file_path.is_file())
            legacy_hits = jstore.search_messages("量子")
            self.assertEqual(len(legacy_hits), 1)

        # 2. Switch back to default sqlite: auto-migrates without deleting legacy .jsonl
        env_clean = {k: v for k, v in os.environ.items() if k != "KURO_STORAGE"}
        env_clean["KURO_HOME"] = str(self.home)
        with mock.patch.dict(os.environ, env_clean, clear=True):
            sstore = SessionStore(cwd=str(self.cwd), session_id=sid)
            self.assertEqual(sstore.storage_mode, "sqlite")
            msgs = sstore.load_messages()
            self.assertEqual(len(msgs), 2)
            self.assertTrue(jstore.file_path.is_file(), "legacy JSONL must stay intact for rollback")

            # FTS5 trigram (>=3 chars) + short-term LIKE (<3 chars) + punctuation safety
            trigram_hits = search_sessions_sqlite("量子鉴权", project_cwd=str(self.cwd))
            self.assertTrue(any(h["sessionId"] == sid for h in trigram_hits))
            short_hits = search_sessions_sqlite("故障", project_cwd=str(self.cwd))
            self.assertTrue(any(h["sessionId"] == sid for h in short_hits))
            self.assertEqual(search_sessions_sqlite('"unclosed%', project_cwd=str(self.cwd)), [])
            sstore.close()

    def test_cli_ndjson_forces_utf8_on_windows_pipe(self) -> None:
        import subprocess

        clean_env = {
            k: v
            for k, v in os.environ.items()
            if k not in ("PYTHONIOENCODING", "PYTHONUTF8")
        }
        clean_env["KURO_HOME"] = str(self.home)
        kuro_entry = REPO_ROOT / "kuro" / "kuro.py"
        proc = subprocess.Popen(
            [
                sys.executable,
                str(kuro_entry),
                "--mock",
                "--ndjson",
                "-p",
                "写文件测试权限",
                "--cwd",
                str(self.cwd),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=clean_env,
        )
        assert proc.stdin is not None and proc.stdout is not None
        lines: list[dict[str, Any]] = []
        replied = False
        try:
            for raw in iter(proc.stdout.readline, b""):
                text = raw.decode("utf-8")
                self.assertNotIn("\ufffd", text)
                ev = json.loads(text)
                lines.append(ev)
                if ev.get("type") == "permission_request" and not replied:
                    replied = True
                    reply = json.dumps(
                        {"type": "permission_response", "id": ev["id"], "decision": "deny"}
                    )
                    proc.stdin.write((reply + "\n").encode("utf-8"))
                    proc.stdin.flush()
            proc.wait(timeout=15)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual(proc.returncode, 0)
        denied = next((ev for ev in lines if ev.get("type") == "tool_result"), None)
        self.assertIsNotNone(denied)
        self.assertIn("拒绝", str(denied.get("result")))


if __name__ == "__main__":
    unittest.main()
