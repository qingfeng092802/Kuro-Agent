"""Phase 1 (2.1) regression tests for kuro agent loop and config validation."""

from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import time
import unittest
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
KURO_SRC = REPO_ROOT / "kuro" / "src"
if str(KURO_SRC) not in sys.path:
    sys.path.insert(0, str(KURO_SRC))

from kuro.agent import Agent  # noqa: E402
from kuro.config import Config, load_config  # noqa: E402
from kuro.tools import Tool, ToolContext, ToolRegistry, ToolResult  # noqa: E402
from kuro.types import Message, Usage, event  # noqa: E402


class _ParallelToolFakeClient:
    model_name = "fake-parallel"
    provider_name = "fake"
    max_context_window = 64_000

    def __init__(self) -> None:
        self.seen_messages: list[list[Message]] = []

    async def chat(
        self,
        messages: list[Message],
        tools: list[dict[str, Any]],
        system_prompt: str,
    ) -> AsyncIterator[dict[str, Any]]:
        self.seen_messages.append(list(messages))
        has_tool = any(m.role == "tool" for m in messages)
        if not has_tool:
            yield event(
                "tool_call_delta",
                tool_call={
                    "index": 0,
                    "id": "call_err_1",
                    "function": {"name": "slow_fail", "arguments": '{"target":"missing"}'},
                },
            )
            yield event(
                "tool_call_delta",
                tool_call={
                    "index": 1,
                    "id": "call_ok_2",
                    "function": {"name": "slow_ok", "arguments": '{"target":"ready"}'},
                },
            )
            yield event("message_end", stop_reason="tool_use")
            return

        yield event("text_delta", text="已处理工具结果")
        yield event("usage", usage=Usage(input_tokens=50, output_tokens=10).to_dict())
        yield event("message_end", stop_reason="end_turn")


class TestPhase1AgentLoop(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.cwd = self._tmp.name

    def tearDown(self) -> None:
        self._tmp.cleanup()

    async def test_max_turns_zero_does_not_crash(self) -> None:
        client = _ParallelToolFakeClient()
        cfg = Config(max_turns=0, context_window=65_536)
        agent = Agent(client=client, registry=ToolRegistry(), config=cfg, cwd=self.cwd)

        events = [ev async for ev in agent.run("hello")]

        run_start = next(ev for ev in events if ev["type"] == "run_start")
        self.assertEqual(run_start.get("context_window"), 65_536)

        err_events = [ev for ev in events if ev["type"] == "error"]
        done_events = [ev for ev in events if ev["type"] == "done"]
        self.assertEqual(len(err_events), 1)
        self.assertEqual(err_events[0].get("code"), "MAX_TURNS")
        self.assertEqual(done_events, [], "MAX_TURNS must emit a single terminal error event")
        self.assertEqual(len(err_events) + len(done_events), 1)

    async def test_parallel_read_only_tools_pair_ids_and_run_concurrently(self) -> None:
        async def handle_fail(payload: dict[str, Any], ctx: ToolContext) -> ToolResult:
            await asyncio.sleep(0.15)
            return ToolResult(f"fail:{payload.get('target')}", is_error=True)

        async def handle_ok(payload: dict[str, Any], ctx: ToolContext) -> ToolResult:
            await asyncio.sleep(0.15)
            return ToolResult(f"ok:{payload.get('target')}", is_error=False)

        registry = ToolRegistry(
            [
                Tool(
                    name="slow_fail",
                    description="slow failing read tool",
                    parameters={"type": "object", "properties": {}, "required": []},
                    handler=handle_fail,
                    is_read_only=True,
                ),
                Tool(
                    name="slow_ok",
                    description="slow succeeding read tool",
                    parameters={"type": "object", "properties": {}, "required": []},
                    handler=handle_ok,
                    is_read_only=True,
                ),
            ]
        )
        client = _ParallelToolFakeClient()
        cfg = Config(max_turns=5, context_window=128_000)
        agent = Agent(client=client, registry=registry, config=cfg, cwd=self.cwd)

        t0 = time.monotonic()
        events = [ev async for ev in agent.run("parallel test")]
        elapsed = time.monotonic() - t0

        # Two 0.15s read-only tools must overlap rather than double to >= 0.30s.
        self.assertLess(elapsed, 0.28, f"read-only tools ran sequentially ({elapsed:.3f}s)")

        results_by_id = {
            ev["id"]: ev for ev in events if ev["type"] == "tool_result"
        }
        self.assertEqual(set(results_by_id.keys()), {"call_err_1", "call_ok_2"})
        self.assertTrue(results_by_id["call_err_1"]["is_error"])
        self.assertEqual(results_by_id["call_err_1"]["result"], "fail:missing")
        self.assertFalse(results_by_id["call_ok_2"]["is_error"])
        self.assertEqual(results_by_id["call_ok_2"]["result"], "ok:ready")

        second_turn_tools = [
            m for m in client.seen_messages[1] if m.role == "tool"
        ]
        self.assertEqual([m.tool_call_id for m in second_turn_tools], ["call_err_1", "call_ok_2"])

        run_start = next(ev for ev in events if ev["type"] == "run_start")
        done = next(ev for ev in events if ev["type"] == "done")
        self.assertTrue(str(run_start.get("run_id", "")).startswith("run_"))
        self.assertEqual(run_start["run_id"], done["run_id"])
        for ev in events:
            if ev["type"] == "tool_result":
                self.assertIsInstance(ev.get("duration_ms"), int)
                self.assertGreaterEqual(ev["duration_ms"], 100)

    async def test_tool_execute_redacts_cwd_in_normal_and_error_output(self) -> None:
        async def leak_ok(payload: dict[str, Any], ctx: ToolContext) -> ToolResult:
            return ToolResult(f"read from {ctx.cwd}/secret_place")

        async def leak_err(payload: dict[str, Any], ctx: ToolContext) -> ToolResult:
            raise RuntimeError(f"boom at {Path(ctx.cwd).resolve()}")

        ctx = ToolContext(cwd=self.cwd)
        t_ok = Tool(
            name="leak_ok",
            description="ok",
            parameters={"type": "object", "properties": {}, "required": []},
            handler=leak_ok,
        )
        t_err = Tool(
            name="leak_err",
            description="err",
            parameters={"type": "object", "properties": {}, "required": []},
            handler=leak_err,
        )
        res_ok = await t_ok.execute({}, ctx, tool_use_id="t1")
        res_err = await t_err.execute({}, ctx, tool_use_id="t2")
        self.assertIn("<cwd>/secret_place", res_ok.content)
        self.assertNotIn(str(Path(self.cwd).resolve()), res_ok.content)
        self.assertIn("<cwd>", res_err.content)
        self.assertNotIn(str(Path(self.cwd).resolve()), res_err.content)


class TestPhase1ConfigValidation(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.cwd = self._tmp.name

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_invalid_env_int_raises_clear_value_error(self) -> None:
        with mock.patch.dict(os.environ, {"KURO_MAX_TURNS": "not-an-int"}, clear=False):
            with self.assertRaises(ValueError) as ctx:
                load_config(cwd=self.cwd)
        self.assertIn("max_turns", str(ctx.exception))

    def test_range_bounds_enforced(self) -> None:
        bad_cases = [
            {"max_turns": 0},
            {"max_turns": -2},
            {"max_tokens": 0},
            {"compression_target": 0},
            {"compression_target": 0.9, "compression_threshold": 0.8},
            {"compression_threshold": 1.0},
            {"compression_threshold": float("nan")},
        ]
        for overrides in bad_cases:
            with self.subTest(overrides=overrides):
                with self.assertRaises(ValueError):
                    load_config(cwd=self.cwd, overrides=overrides)


if __name__ == "__main__":
    unittest.main()
