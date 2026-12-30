"""NDJSON bridge: one JSON event per stdout line, permission replies on stdin.

This is the seam between the Python agent core and the Node/Web adapter.
stdout is reserved for events only; all diagnostics go to stderr.
"""

from __future__ import annotations

import asyncio
import json
import sys
import threading
import time
import uuid
from typing import Any

from .types import event, json_safe


class NdjsonBridge:
    def __init__(self) -> None:
        self._queue: asyncio.Queue[str | None] = asyncio.Queue()
        self._loop = asyncio.get_running_loop()
        threading.Thread(
            target=self._read_stdin, daemon=True, name="kuro-stdin"
        ).start()

    def _read_stdin(self) -> None:
        try:
            for raw in sys.stdin:
                line = raw.strip()
                if line:
                    self._loop.call_soon_threadsafe(self._queue.put_nowait, line)
        except (OSError, ValueError):
            pass
        finally:
            self._loop.call_soon_threadsafe(self._queue.put_nowait, None)

    def emit(self, payload: dict[str, Any]) -> None:
        encoded = json.dumps(json_safe(payload), ensure_ascii=False, separators=(",", ":")) + "\n"
        sys.stdout.write(encoded)
        sys.stdout.flush()

    def stderr(self, message: str) -> None:
        sys.stderr.write(message.rstrip() + "\n")
        sys.stderr.flush()

    async def approval(self, request: dict[str, Any]) -> str:
        request_id = f"perm_{uuid.uuid4().hex}"
        self.emit(
            event(
                "permission_request",
                id=request_id,
                name=request.get("name", "unknown"),
                input=request.get("input", {}),
                reason=request.get("reason", "危险操作需要确认"),
            )
        )
        deadline = time.monotonic() + 60.0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                self.emit(event("permission_timeout", id=request_id))
                return "deny"
            try:
                raw = await asyncio.wait_for(self._queue.get(), timeout=remaining)
            except asyncio.TimeoutError:
                self.emit(event("permission_timeout", id=request_id))
                return "deny"
            if raw is None:
                return "deny"
            try:
                data = json.loads(raw)
            except ValueError:
                continue
            if (
                data.get("type") == "permission_response"
                and str(data.get("id") or "") == request_id
            ):
                return "allow" if data.get("decision") == "allow" else "deny"
