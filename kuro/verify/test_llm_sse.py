"""Phase 1 (2.1) regression tests for OpenAICompatibleClient SSE error/cancel handling."""

from __future__ import annotations

import asyncio
import http.server
import json
import sys
import threading
import time
import unittest
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
KURO_SRC = REPO_ROOT / "kuro" / "src"
if str(KURO_SRC) not in sys.path:
    sys.path.insert(0, str(KURO_SRC))

from kuro.config import Config  # noqa: E402
from kuro.llm import OpenAICompatibleClient  # noqa: E402
from kuro.types import Message  # noqa: E402


class _MockServer:
    def __init__(self, handler_fn: Any) -> None:
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length") or "0")
                _ = self.rfile.read(length)
                handler_fn(self, outer)

            def log_message(self, format: str, *args: Any) -> None:
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.requests = 0

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class TestPhase1LlmSse(unittest.IsolatedAsyncioTestCase):
    async def test_http_200_non_sse_json_raises_error_event(self) -> None:
        def handler(req: http.server.BaseHTTPRequestHandler, srv: _MockServer) -> None:
            body = json.dumps({"error": {"message": "bad token in 200"}}).encode("utf-8")
            req.send_response(200)
            req.send_header("Content-Type", "application/json")
            req.send_header("Content-Length", str(len(body)))
            req.end_headers()
            req.wfile.write(body)

        srv = _MockServer(handler)
        try:
            client = OpenAICompatibleClient(
                Config(base_url=f"http://127.0.0.1:{srv.port}", api_key="test-key")
            )
            events = [
                ev
                async for ev in client.chat([Message(role="user", content="hi")], [], "sys")
            ]
        finally:
            srv.close()

        err = next((ev for ev in events if ev["type"] == "error"), None)
        self.assertIsNotNone(err, f"expected error event on HTTP 200 non-SSE body, got {events}")
        self.assertIn("bad token in 200", str(err["error"]))

    async def test_http_200_html_raises_error_event(self) -> None:
        def handler(req: http.server.BaseHTTPRequestHandler, srv: _MockServer) -> None:
            body = b"<html><body>Gateway Auth Required</body></html>"
            req.send_response(200)
            req.send_header("Content-Type", "text/html")
            req.send_header("Content-Length", str(len(body)))
            req.end_headers()
            req.wfile.write(body)

        srv = _MockServer(handler)
        try:
            client = OpenAICompatibleClient(
                Config(base_url=f"http://127.0.0.1:{srv.port}", api_key="test-key")
            )
            events = [
                ev
                async for ev in client.chat([Message(role="user", content="hi")], [], "sys")
            ]
        finally:
            srv.close()

        err = next((ev for ev in events if ev["type"] == "error"), None)
        self.assertIsNotNone(err, f"expected error event on HTML body, got {events}")

    async def test_cancel_while_queue_full_terminates_worker_promptly(self) -> None:
        stop_sending = threading.Event()

        def handler(req: http.server.BaseHTTPRequestHandler, srv: _MockServer) -> None:
            req.send_response(200)
            req.send_header("Content-Type", "text/event-stream")
            req.end_headers()
            chunk = json.dumps({"choices": [{"delta": {"content": "x"}}]}).encode("utf-8")
            line = b"data: " + chunk + b"\n\n"
            try:
                # Flood well past _QUEUE_MAXSIZE so worker blocks inside enqueue()
                for _ in range(1200):
                    if stop_sending.is_set():
                        break
                    req.wfile.write(line)
                req.wfile.flush()
                stop_sending.wait(timeout=10)
            except OSError:
                pass

        srv = _MockServer(handler)
        before_threads = set(threading.enumerate())
        try:
            client = OpenAICompatibleClient(
                Config(base_url=f"http://127.0.0.1:{srv.port}", api_key="test-key")
            )
            gen = client.chat([Message(role="user", content="hi")], [], "sys")
            first = await gen.__anext__()
            self.assertEqual(first["type"], "text_delta")

            # Give worker time to fill the bounded queue and block in enqueue().
            await asyncio.sleep(0.15)
            sse_threads = [
                t for t in threading.enumerate()
                if t not in before_threads and t.name == "kuro-sse"
            ]
            self.assertTrue(sse_threads, "expected kuro-sse worker thread")

            await gen.aclose()
            deadline = time.monotonic() + 2.0
            while any(t.is_alive() for t in sse_threads) and time.monotonic() < deadline:
                await asyncio.sleep(0.05)

            self.assertFalse(
                any(t.is_alive() for t in sse_threads),
                "kuro-sse worker remained blocked after consumer cancel",
            )
        finally:
            stop_sending.set()
            srv.close()

    async def test_no_retry_after_partial_stream_disconnect(self) -> None:
        def handler(req: http.server.BaseHTTPRequestHandler, srv: _MockServer) -> None:
            srv.requests += 1
            req.send_response(200)
            req.send_header("Content-Type", "text/event-stream")
            req.end_headers()
            payload = json.dumps({"choices": [{"delta": {"content": "partial"}}]}).encode("utf-8")
            req.wfile.write(b"data: " + payload + b"\n\n")
            req.wfile.flush()
            # Drop mid-stream before finish_reason or [DONE] without valid completion?
            # Force ConnectionError on client next read by shutting down socket abruptly.
            req.connection.close()

        srv = _MockServer(handler)
        try:
            client = OpenAICompatibleClient(
                Config(base_url=f"http://127.0.0.1:{srv.port}", api_key="test-key")
            )
            events = [
                ev
                async for ev in client.chat([Message(role="user", content="hi")], [], "sys")
            ]
        finally:
            srv.close()

        self.assertEqual(srv.requests, 1, "partial stream must not be retried")
        self.assertTrue(any(ev["type"] == "text_delta" for ev in events))

    async def test_usage_only_chunk_with_empty_choices_is_preserved(self) -> None:
        def handler(req: http.server.BaseHTTPRequestHandler, srv: _MockServer) -> None:
            req.send_response(200)
            req.send_header("Content-Type", "text/event-stream")
            req.end_headers()
            chunks = [
                {"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]},
                {"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 12, "prompt_cache_hit_tokens": 40}},
            ]
            for c in chunks:
                req.wfile.write(b"data: " + json.dumps(c).encode("utf-8") + b"\n\n")
            req.wfile.write(b"data: [DONE]\n\n")
            req.wfile.flush()

        srv = _MockServer(handler)
        try:
            client = OpenAICompatibleClient(
                Config(base_url=f"http://127.0.0.1:{srv.port}", api_key="test-key")
            )
            events = [
                ev
                async for ev in client.chat([Message(role="user", content="hi")], [], "sys")
            ]
        finally:
            srv.close()

        usage_ev = next((ev for ev in events if ev["type"] == "usage"), None)
        self.assertIsNotNone(usage_ev)
        self.assertEqual(usage_ev["usage"]["input_tokens"], 100)
        self.assertEqual(usage_ev["usage"]["cache_hit_tokens"], 40)

    async def test_retry_429_before_start_and_no_retry_after_delta(self) -> None:
        def handler_retry_ok(req: http.server.BaseHTTPRequestHandler, srv: _MockServer) -> None:
            srv.requests += 1
            if srv.requests == 1:
                body = b'{"error":"rate limited"}'
                req.send_response(429)
                req.send_header("Retry-After", "0")
                req.send_header("Content-Length", str(len(body)))
                req.end_headers()
                req.wfile.write(body)
                return
            req.send_response(200)
            req.send_header("Content-Type", "text/event-stream")
            req.end_headers()
            payload = json.dumps(
                {"choices": [{"delta": {"content": "ok-after-429"}, "finish_reason": "stop"}]}
            ).encode("utf-8")
            req.wfile.write(b"data: " + payload + b"\n\ndata: [DONE]\n\n")
            req.wfile.flush()

        srv = _MockServer(handler_retry_ok)
        try:
            client = OpenAICompatibleClient(
                Config(base_url=f"http://127.0.0.1:{srv.port}", api_key="test-key")
            )
            events = [
                ev
                async for ev in client.chat([Message(role="user", content="hi")], [], "sys")
            ]
        finally:
            srv.close()

        self.assertEqual(srv.requests, 2)
        self.assertEqual(
            "".join(ev["text"] for ev in events if ev["type"] == "text_delta"),
            "ok-after-429",
        )


if __name__ == "__main__":
    unittest.main()
