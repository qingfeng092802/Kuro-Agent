"""Regression tests for P0/P1 audit fixes and Phase 2 hot-path optimizations."""

from __future__ import annotations

import asyncio
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
KURO_SRC = REPO_ROOT / "kuro" / "src"
if str(KURO_SRC) not in sys.path:
    sys.path.insert(0, str(KURO_SRC))

from kuro.agent import _estimate_tokens, _merge_tool_delta, _trim_to_target  # noqa: E402
from kuro.config import Config  # noqa: E402
from kuro.llm import _parse_chunk  # noqa: E402
from kuro.sessions import SessionStore  # noqa: E402
from kuro.tools import ToolContext, ToolRegistry  # noqa: E402
from kuro.types import Message  # noqa: E402


class AuditFixesTest(unittest.TestCase):
    def test_parse_chunk_preserves_length_finish_reason(self) -> None:
        events = _parse_chunk(
            {
                "choices": [
                    {
                        "delta": {},
                        "finish_reason": "length",
                    }
                ]
            }
        )
        end_events = [e for e in events if e.get("type") == "message_end"]
        self.assertEqual(len(end_events), 1)
        self.assertEqual(end_events[0]["stop_reason"], "length")

    def test_parse_chunk_preserves_missing_tool_index_for_parallel_bucketing(self) -> None:
        chunk = {
            "choices": [
                {
                    "delta": {
                        "tool_calls": [
                            {"id": "call_a", "function": {"name": "read_file", "arguments": '{"path":"a.py"}'}},
                            {"id": "call_b", "function": {"name": "read_file", "arguments": '{"path":"b.py"}'}},
                        ]
                    }
                }
            ]
        }
        events = _parse_chunk(chunk)
        self.assertEqual(len(events), 2)
        self.assertIsNone(events[0]["tool_call"]["index"])
        self.assertIsNone(events[1]["tool_call"]["index"])

        states: dict[int, dict] = {}
        last_idx = -1
        for ev in events:
            last_idx = _merge_tool_delta(states, ev["tool_call"], last_idx)
        self.assertEqual(len(states), 2)
        self.assertEqual(states[0]["id"], "call_a")
        self.assertEqual(states[1]["id"], "call_b")

    def test_estimate_tokens_does_not_double_count_system(self) -> None:
        sys_ascii = "a" * 400
        est = _estimate_tokens([], sys_ascii)
        self.assertEqual(est, 100)

        sys_cjk = "中" * 100
        est_cjk = _estimate_tokens([], sys_cjk)
        self.assertEqual(est_cjk, 100)

    def test_incremental_trim_to_target(self) -> None:
        cfg = Config(context_window=10_000, max_tokens=1_000, reserve_tokens=1_000)
        msgs = [Message(role="user", content="goal")] + [
            Message(role="assistant", content="x" * 2000) for _ in range(25)
        ]
        kept, before, after, trimmed = _trim_to_target(msgs, "", cfg)
        self.assertTrue(trimmed)
        self.assertLess(after, before)
        self.assertEqual(kept[0].content, "goal")

    def test_glob_prunes_node_modules_and_atomic_write(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "src" / "app.ts").write_text("export const x = 1;\n", encoding="utf-8")
            (root / "node_modules" / "pkg").mkdir(parents=True)
            (root / "node_modules" / "pkg" / "index.ts").write_text("export {};\n", encoding="utf-8")

            reg = ToolRegistry()
            ctx = ToolContext(cwd=str(root), approval_callback=self._allow)

            glob_res = asyncio.run(reg.get("glob_files").execute({"pattern": "**/*.ts"}, ctx))
            self.assertFalse(glob_res.is_error)
            self.assertIn("src/app.ts", glob_res.content)
            self.assertNotIn("node_modules", glob_res.content)

            write_res = asyncio.run(
                reg.get("write_file").execute({"path": "src/new.txt", "content": "hello"}, ctx)
            )
            self.assertFalse(write_res.is_error)
            self.assertEqual((root / "src" / "new.txt").read_text(encoding="utf-8"), "hello")

            grep_res = asyncio.run(reg.get("grep_code").execute({"pattern": "export const"}, ctx))
            self.assertFalse(grep_res.is_error)
            self.assertIn("src/app.ts:1:", grep_res.content)

    def test_session_store_tail_seek_last_uuid(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with unittest.mock.patch.dict("os.environ", {"KURO_HOME": str(root)}):
                store = SessionStore(cwd=str(root), session_id="audit_sess_01")
                for i in range(40):
                    store.append_message(Message(role="user", content=f"msg-{i} " + "a" * 600))
                reopened = SessionStore(cwd=str(root), session_id="audit_sess_01")
                self.assertEqual(reopened._last_uuid, store._last_uuid)
                self.assertEqual(len(reopened.load_messages()), 40)

    def test_edit_file_unique_replace_all_diff_and_guards(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "demo.py"
            target.write_text("alpha = 1\nbeta = 2\nalpha = 1\n", encoding="utf-8")

            reg = ToolRegistry()
            edit_tool = reg.get("edit_file")
            self.assertIsNotNone(edit_tool)
            assert edit_tool is not None

            # 无审批通道拒绝
            no_approval = asyncio.run(
                edit_tool.execute(
                    {"path": "demo.py", "old_string": "beta = 2", "new_string": "beta = 20"},
                    ToolContext(cwd=str(root), approval_callback=None),
                )
            )
            self.assertTrue(no_approval.is_error)

            ctx = ToolContext(cwd=str(root), approval_callback=self._allow)

            # 非唯一匹配默认拒绝
            dup_res = asyncio.run(
                edit_tool.execute(
                    {"path": "demo.py", "old_string": "alpha = 1", "new_string": "alpha = 9"},
                    ctx,
                )
            )
            self.assertTrue(dup_res.is_error)
            self.assertIn("匹配到 2 处", dup_res.content)

            # 唯一匹配成功并返回 unified diff
            ok_res = asyncio.run(
                edit_tool.execute(
                    {"path": "demo.py", "old_string": "beta = 2", "new_string": "beta = 20"},
                    ctx,
                )
            )
            self.assertFalse(ok_res.is_error)
            self.assertIn("--- a/demo.py", ok_res.content)
            self.assertIn("-beta = 2", ok_res.content)
            self.assertIn("+beta = 20", ok_res.content)
            self.assertEqual(target.read_text(encoding="utf-8"), "alpha = 1\nbeta = 20\nalpha = 1\n")

            # replace_all=True 替换全部匹配
            all_res = asyncio.run(
                edit_tool.execute(
                    {
                        "path": "demo.py",
                        "old_string": "alpha = 1",
                        "new_string": "alpha = 9",
                        "replace_all": True,
                    },
                    ctx,
                )
            )
            self.assertFalse(all_res.is_error)
            self.assertIn("替换 2 处", all_res.content)
            self.assertEqual(target.read_text(encoding="utf-8"), "alpha = 9\nbeta = 20\nalpha = 9\n")

            # 未命中原文报错
            miss_res = asyncio.run(
                edit_tool.execute(
                    {"path": "demo.py", "old_string": "not_exist", "new_string": "x"},
                    ctx,
                )
            )
            self.assertTrue(miss_res.is_error)

            # 敏感文件编辑触发 [高危] 审批原因
            seen_reasons: list[str] = []

            async def _capture(req: dict) -> str:
                seen_reasons.append(str(req.get("reason", "")))
                return "deny"

            env_file = root / ".env"
            env_file.write_text("A=1\n", encoding="utf-8")
            deny_res = asyncio.run(
                edit_tool.execute(
                    {"path": ".env", "old_string": "A=1", "new_string": "A=2"},
                    ToolContext(cwd=str(root), approval_callback=_capture),
                )
            )
            self.assertTrue(deny_res.is_error)
            self.assertTrue(seen_reasons and "[高危]" in seen_reasons[0])

    @staticmethod
    async def _allow(_req: dict) -> str:
        return "allow"


if __name__ == "__main__":
    unittest.main()
