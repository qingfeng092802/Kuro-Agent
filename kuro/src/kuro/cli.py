"""Kuro command line entry point.

Examples:
    python kuro.py -p "读取 README 并总结" --json
    python kuro.py -p "..." --ndjson          # event stream for the Web bridge
    python kuro.py -p "..." --mock --ndjson   # no API key needed
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from typing import Any

from .agent import Agent
from .banner import print_banner
from .config import load_config
from .llm import create_client
from .ndjson import NdjsonBridge
from .sessions import SessionStore, assert_safe_session_id
from .tools import ToolRegistry
from .types import json_safe


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="kuro", description="Kuro Agent - terminal AI agent core"
    )
    parser.add_argument("-p", "--prompt", help="单次提问；不给则要求 stdin 输入")
    parser.add_argument("--cwd", default=".", help="工作区目录")
    parser.add_argument("--model", help="覆盖模型名")
    parser.add_argument("--base-url", help="覆盖 OpenAI-compatible base URL")
    parser.add_argument("--api-key", help="覆盖 API Key")
    parser.add_argument("--max-turns", type=int, help="最大 ReAct 轮数")
    parser.add_argument("--max-budget-tokens", type=int, help="单次任务累计 token 预算上限")
    parser.add_argument("--session-id", help="指定持久化会话 ID（写入 ~/.kuro/sessions）")
    parser.add_argument("--resume", action="store_true", help="结合 --session-id 从已保存历史恢复上下文")
    parser.add_argument("--compact-only", action="store_true", help="仅对指定会话执行上下文压缩后退出")
    parser.add_argument("--compact-instructions", default="", help="附加给 --compact-only 的压缩指令")
    parser.add_argument("--json", action="store_true", help="输出最终结果 JSON")
    parser.add_argument("--ndjson", action="store_true", help="逐行输出事件流")
    parser.add_argument("--daemon", action="store_true", help="常驻多路复用 Worker 模式")
    parser.add_argument("--mock", action="store_true", help="使用确定性 mock 模型")
    parser.add_argument("--banner", action="store_true", help="只打印 Kuro 终端 logo 后退出")
    parser.add_argument("--version", action="version", version="kuro 0.1.0")
    return parser


def _overrides(args: argparse.Namespace) -> dict[str, Any]:
    values: dict[str, Any] = {}
    if args.model:
        values["model"] = args.model
    if args.base_url:
        values["base_url"] = args.base_url
    if args.api_key:
        values["api_key"] = args.api_key
    if args.max_turns is not None:
        values["max_turns"] = args.max_turns
    if args.max_budget_tokens is not None:
        values["max_budget_tokens"] = args.max_budget_tokens
    if args.mock:
        values["mock"] = True
    return values


def _prepare_session(args: argparse.Namespace, cwd: str) -> tuple[SessionStore | None, list[Any]]:
    if not args.session_id:
        return None, []
    sid = assert_safe_session_id(args.session_id)
    store = SessionStore(cwd=cwd, session_id=sid)
    history = store.load_messages() if args.resume else []
    return store, history


async def _run_ndjson(args: argparse.Namespace, config: Any) -> int:
    bridge = NdjsonBridge()
    session_store, history = _prepare_session(args, config.cwd)
    agent = Agent(
        client=create_client(config),
        registry=ToolRegistry(),
        config=config,
        cwd=config.cwd,
        approval_callback=bridge.approval,
        session_store=session_store,
    )
    prompt = args.prompt or ""
    try:
        stream = (
            agent.compact_session(
                history,
                session_id=args.session_id,
                instructions=args.compact_instructions or "",
            )
            if args.compact_only
            else agent.run(prompt, session_id=args.session_id, history=history)
        )
        async for item in stream:
            bridge.emit(item)
    except Exception as exc:  # noqa: BLE001 - always emit a machine-readable error
        bridge.emit({"type": "error", "code": "AGENT_ERROR", "message": str(exc)})
        bridge.stderr(f"[kuro] {type(exc).__name__}: {exc}")
        return 1
    finally:
        if session_store is not None:
            session_store.close()
    return 0


async def _run_plain(args: argparse.Namespace, config: Any) -> int:
    # Banner only on a real interactive terminal. --json and pipes must stay
    # machine-readable, and --ndjson never reaches this function.
    if sys.stdout.isatty() and not args.json:
        print_banner()
    session_store, history = _prepare_session(args, config.cwd)
    agent = Agent(
        client=create_client(config),
        registry=ToolRegistry(),
        config=config,
        cwd=config.cwd,
        approval_callback=None,  # no approval channel -> dangerous tools are denied
        session_store=session_store,
    )
    prompt = args.prompt
    if not prompt and not args.compact_only and not sys.stdin.isatty():
        prompt = sys.stdin.read().strip()
    prompt = prompt or ""
    text = ""
    final: dict[str, Any] = {}
    stream = (
        agent.compact_session(
            history,
            session_id=args.session_id,
            instructions=args.compact_instructions or "",
        )
        if args.compact_only
        else agent.run(prompt, session_id=args.session_id, history=history)
    )
    async for item in stream:
        kind = item.get("type")
        if kind == "text_delta":
            piece = str(item.get("text") or "")
            text += piece
            if not args.json:
                sys.stdout.write(piece)
                sys.stdout.flush()
        elif kind == "done":
            final = json_safe(item)
        elif kind == "error":
            message = str(item.get("message") or item.get("error"))
            sys.stderr.write(f"[kuro] {message}\n")
            return 1
    if args.json:
        print(json.dumps({"text": text, **{
            k: final.get(k) for k in ("total_turns", "total_tokens", "usage", "cost")
        }}, ensure_ascii=False))
    elif not text.endswith("\n"):
        print()
    if session_store is not None:
        session_store.close()
    return 0


def _ensure_utf8_stdio() -> None:
    """Force UTF-8 on stdio streams so Windows cp936 pipes never corrupt CJK JSON."""
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass


def main(argv: list[str] | None = None) -> int:
    _ensure_utf8_stdio()
    args = build_parser().parse_args(argv)
    if args.banner:
        print_banner()
        return 0
    if args.daemon:
        from .daemon import run_daemon

        return asyncio.run(run_daemon())
    if args.compact_only and not args.session_id:
        print("kuro: --compact-only 需要 --session-id", file=sys.stderr)
        return 2
    if not args.prompt and args.ndjson and not args.compact_only:
        print("kuro: --ndjson 需要 -p 提供 prompt", file=sys.stderr)
        return 2
    config = load_config(cwd=args.cwd, overrides=_overrides(args))
    if not config.api_key and not config.mock:
        print(
            "kuro: 未配置 API Key。设置环境变量 KURO_API_KEY / DEEPSEEK_API_KEY，"
            "或写入 ~/.kuro/config.json 的 api_key 字段"
            "（注意：项目 .env 中的密钥会被供应链安全策略忽略）；"
            "纯协议验证可加 --mock。",
            file=sys.stderr,
        )
        return 2
    return asyncio.run(_run_ndjson(args, config) if args.ndjson else _run_plain(args, config))
