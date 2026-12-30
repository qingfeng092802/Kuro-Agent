"""LLM clients for Kuro.

P0 deliberately uses only the Python standard library. An ``urllib`` worker
thread reads the SSE stream line-by-line and pushes payloads onto an asyncio
queue, so the agent loop stays a normal async generator.

Two details that break naive implementations and are handled here:

1. ``tool_calls[].function.arguments`` arrives as *string fragments* across many
   deltas; the agent merges them by ``index`` before parsing JSON.
2. OpenAI-compatible providers emit a usage-only chunk with ``choices: []``
   when ``stream_options.include_usage`` is on. It must not be dropped.
"""

from __future__ import annotations

import asyncio
import collections
import concurrent.futures
import email.utils
import http.client
import json
import os
import random
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import AsyncIterator
from typing import Any

from .config import Config
from .types import Message, Usage, event

# P1（#12/复验补漏）：分层超时 + 重试退避 + 取消信号 + 有界自适应批处理队列
_PER_READ_TIMEOUT = 30        # 单次阻塞读超时（秒）
_OVERALL_DEADLINE = 300       # 整体 deadline（秒），覆盖全部重试
_QUEUE_MAXSIZE = 500          # 有界队列：消费者跟不上时产生背压而非无界堆积
_MAX_DRAIN_BYTES = 65_536     # [DONE] 后排空残余字节上限，防恶意上游挂死或 OOM
_MAX_ATTEMPTS = 3
_RETRYABLE_STATUS = {429, 500, 502, 503, 504}
_MAX_POOL_PER_HOST = 8


class _KeepAlivePool:
    """Thread-safe HTTP/HTTPS Keep-Alive connection pool using stdlib http.client."""

    def __init__(self, max_per_host: int = _MAX_POOL_PER_HOST) -> None:
        self._max_per_host = max_per_host
        self._lock = threading.Lock()
        self._pools: dict[tuple[str, str, int], collections.deque[http.client.HTTPConnection]] = {}
        self._ssl_ctx = ssl.create_default_context()

    def acquire(self, scheme: str, host: str, port: int, timeout: float) -> tuple[http.client.HTTPConnection, bool]:
        key = (scheme, host, port)
        with self._lock:
            dq = self._pools.get(key)
            while dq:
                conn = dq.pop()
                if conn.sock is not None:
                    conn.timeout = timeout
                    try:
                        conn.sock.settimeout(timeout)
                    except OSError:
                        conn.close()
                        continue
                    return conn, True
        if scheme == "https":
            return http.client.HTTPSConnection(host, port, timeout=timeout, context=self._ssl_ctx), False
        return http.client.HTTPConnection(host, port, timeout=timeout), False

    def release(self, scheme: str, host: str, port: int, conn: http.client.HTTPConnection) -> None:
        if conn.sock is None:
            return
        key = (scheme, host, port)
        with self._lock:
            dq = self._pools.setdefault(key, collections.deque())
            if len(dq) < self._max_per_host:
                dq.append(conn)
                return
        try:
            conn.close()
        except OSError:
            pass

    def close_all(self) -> None:
        with self._lock:
            for dq in self._pools.values():
                while dq:
                    try:
                        dq.pop().close()
                    except OSError:
                        pass
            self._pools.clear()


_GLOBAL_HTTP_POOL = _KeepAlivePool()


def _has_proxy_for(host: str) -> bool:
    host_l = host.lower().rstrip(".")
    if host_l in {"127.0.0.1", "localhost", "::1"}:
        return False
    no_proxy = os.environ.get("NO_PROXY") or os.environ.get("no_proxy") or ""
    if no_proxy:
        for entry in no_proxy.split(","):
            pat = entry.strip().lower().lstrip(".")
            if not pat:
                continue
            if pat == "*" or host_l == pat or host_l.endswith("." + pat):
                return False
    return any(os.environ.get(k) for k in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"))


def _parse_retry_after(raw: str | None) -> float:
    if not raw:
        return 0.0
    try:
        return max(float(raw), 0.0)
    except ValueError:
        pass
    try:
        dt = email.utils.parsedate_to_datetime(raw)
        return max(dt.timestamp() - time.time(), 0.0)
    except (TypeError, ValueError, OverflowError):
        return 0.0


class LLMError(RuntimeError):
    pass


def _parse_chunk(chunk: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not isinstance(chunk, dict):
        return out
    if chunk.get("error"):
        detail = chunk["error"]
        message = detail.get("message") if isinstance(detail, dict) else str(detail)
        out.append(event("error", error=LLMError(str(message))))
        return out

    raw_usage = chunk.get("usage")
    if isinstance(raw_usage, dict) and raw_usage:
        out.append(event("usage", usage=Usage.from_mapping(raw_usage).to_dict()))

    choices = chunk.get("choices") or []
    if not choices:
        return out
    choice = choices[0] or {}
    delta = choice.get("delta") or {}

    content = delta.get("content")
    if content:
        out.append(event("text_delta", text=str(content)))
    reasoning = delta.get("reasoning_content") or delta.get("reasoning")
    if reasoning:
        out.append(event("thinking_delta", thinking=str(reasoning)))

    for call in delta.get("tool_calls") or []:
        function = call.get("function") or {}
        raw_index = call.get("index")
        index_value: int | None
        if raw_index is None:
            index_value = None
        else:
            try:
                index_value = int(raw_index)
            except (TypeError, ValueError):
                index_value = None
        out.append(
            event(
                "tool_call_delta",
                tool_call={
                    "index": index_value,
                    "id": call.get("id") or "",
                    "function": {
                        "name": function.get("name") or "",
                        "arguments": function.get("arguments") or "",
                    },
                },
            )
        )

    finish = choice.get("finish_reason")
    if finish:
        if finish in {"tool_calls", "function_call"}:
            stop = "tool_use"
        elif finish in {"length", "content_filter"}:
            stop = str(finish)
        else:
            stop = "end_turn"
        out.append(event("message_end", stop_reason=stop))
    return out


class OpenAICompatibleClient:
    def __init__(self, config: Config) -> None:
        self.config = config
        parsed = urllib.parse.urlsplit(config.base_url)
        clean_path = parsed.path.rstrip("/")
        if not clean_path.endswith("/chat/completions"):
            clean_path = f"{clean_path}/chat/completions"
        self.url = urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, clean_path, parsed.query, ""))
        self._scheme = parsed.scheme
        self._host = parsed.hostname or ""
        self._port = parsed.port or (443 if parsed.scheme == "https" else 80)
        self._req_path = f"{clean_path}?{parsed.query}" if parsed.query else clean_path
        self._pool_headers = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "Authorization": f"Bearer {self.config.api_key}",
            "Connection": "keep-alive",
        }

    @property
    def model_name(self) -> str:
        return self.config.model

    @property
    def provider_name(self) -> str:
        return "openai-compatible"

    @property
    def max_context_window(self) -> int:
        return self.config.context_window

    async def chat(
        self,
        messages: list[Message],
        tools: list[dict[str, Any]],
        system_prompt: str,
    ) -> AsyncIterator[dict[str, Any]]:
        api_messages = [{"role": "system", "content": system_prompt}]
        api_messages.extend(message.to_api() for message in messages)
        body: dict[str, Any] = {
            "model": self.config.model,
            "messages": api_messages,
            "stream": True,
            "stream_options": {"include_usage": True},
            "max_tokens": self.config.max_tokens,
        }
        if tools:
            body["tools"] = tools
            body["tool_choice"] = "auto"

        payload = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[Any] = asyncio.Queue()
        buf: collections.deque[Any] = collections.deque()
        cond = threading.Condition()
        scheduled = False
        in_flight = 0
        cancel = threading.Event()  # P1：消费端退出（断连/abort）→ worker 停止
        resp_lock = threading.Lock()
        active_responses: list[Any] = []

        def _drain_to_loop() -> None:
            nonlocal scheduled
            with cond:
                batch = list(buf)
                buf.clear()
                scheduled = False
            if batch:
                queue.put_nowait(batch)

        def enqueue(item: Any, *, critical: bool = False) -> None:
            """自适应批处理 + 严格有界背压（in_flight = buf + queue <= _QUEUE_MAXSIZE）。"""
            nonlocal scheduled, in_flight
            if not critical and cancel.is_set():
                return
            with cond:
                if not critical:
                    deadline_wait = time.monotonic() + 30.0
                    while in_flight >= _QUEUE_MAXSIZE and not cancel.is_set():
                        rem = deadline_wait - time.monotonic()
                        if rem <= 0:
                            return
                        cond.wait(timeout=min(rem, 0.25))
                    if cancel.is_set():
                        return
                buf.append(item)
                in_flight += 1
                should_schedule = not scheduled
                if should_schedule:
                    scheduled = True
            if should_schedule:
                try:
                    loop.call_soon_threadsafe(_drain_to_loop)
                except RuntimeError:
                    return

        def worker() -> None:
            deadline = time.monotonic() + _OVERALL_DEADLINE
            attempt = 0
            # 后端审查③：仅在向消费者发出真实增量内容后置 started=True，
            # 避免空心跳块禁用合法重试，同时确保中途不重复拼接。
            started = False

            def emit(item: Any) -> None:
                nonlocal started
                if not started and (
                    '"tool_calls"' in item
                    or '"reasoning' in item
                    or (
                        '"content":' in item
                        and '"content":""' not in item
                        and '"content": ""' not in item
                        and '"content":null' not in item
                        and '"content": null' not in item
                    )
                ):
                    started = True
                enqueue(item)

            use_pool = self._scheme in {"http", "https"} and not _has_proxy_for(self._host)

            def _open_response() -> tuple[Any, http.client.HTTPConnection | None, bool]:
                if not use_pool:
                    request = urllib.request.Request(
                        self.url,
                        data=payload,
                        method="POST",
                        headers={
                            "Content-Type": "application/json",
                            "Accept": "text/event-stream",
                            "Authorization": f"Bearer {self.config.api_key}",
                        },
                    )
                    return urllib.request.urlopen(request, timeout=_PER_READ_TIMEOUT), None, False
                conn, reused = _GLOBAL_HTTP_POOL.acquire(
                    self._scheme, self._host, self._port, _PER_READ_TIMEOUT
                )
                with resp_lock:
                    if cancel.is_set():
                        conn.close()
                        raise ConnectionAbortedError("request cancelled")
                    active_responses.append(conn)
                try:
                    conn.request("POST", self._req_path, body=payload, headers=self._pool_headers)
                    resp = conn.getresponse()
                    return resp, conn, reused
                except (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError):
                    with resp_lock:
                        if conn in active_responses:
                            active_responses.remove(conn)
                    conn.close()
                    if reused and not cancel.is_set():
                        fresh, _ = _GLOBAL_HTTP_POOL.acquire(
                            self._scheme, self._host, self._port, _PER_READ_TIMEOUT
                        )
                        with resp_lock:
                            if cancel.is_set():
                                fresh.close()
                                raise ConnectionAbortedError("request cancelled")
                            active_responses.append(fresh)
                        fresh.request("POST", self._req_path, body=payload, headers=self._pool_headers)
                        return fresh.getresponse(), fresh, False
                    raise

            try:
                while True:
                    if cancel.is_set():
                        return
                    if time.monotonic() > deadline:
                        enqueue(LLMError("LLM 请求整体超时（300s），已中止"), critical=True)
                        return
                    attempt += 1
                    conn: http.client.HTTPConnection | None = None
                    response: Any = None
                    reusable = False
                    try:
                        response, conn, _ = _open_response()
                        with resp_lock:
                            active_responses.append(response)
                            if conn is not None and conn not in active_responses:
                                active_responses.append(conn)

                        status_code = getattr(response, "status", 200)
                        if status_code >= 400:
                            detail = ""
                            try:
                                detail = response.read(500).decode("utf-8", "replace")
                            except Exception:  # noqa: BLE001
                                detail = f"HTTP {status_code}"
                            retry_after = response.headers.get("Retry-After") if getattr(response, "headers", None) else None
                            if (
                                status_code in _RETRYABLE_STATUS
                                and attempt < _MAX_ATTEMPTS
                                and not cancel.is_set()
                                and not started
                            ):
                                delay = _parse_retry_after(retry_after)
                                if not delay:
                                    delay = (2 ** (attempt - 1)) + random.uniform(0, 0.5)
                                if cancel.wait(timeout=min(delay, 30)):
                                    return
                                continue
                            enqueue(LLMError(f"HTTP {status_code}: {detail}"), critical=True)
                            return

                        parsed_any_data = False
                        saw_done = False
                        non_sse_parts: list[str] = []
                        non_sse_chars = 0
                        while True:
                            if cancel.is_set():
                                return
                            if time.monotonic() > deadline:
                                raise LLMError("LLM 请求整体超时（300s）")
                            raw_line = response.readline()
                            if not raw_line:
                                break
                            line = raw_line.decode("utf-8", "replace").strip()
                            if not line:
                                continue
                            if not line.startswith("data:"):
                                if not line.startswith((":", "event:", "id:", "retry:")) and non_sse_chars < 500:
                                    piece = line[: 500 - non_sse_chars]
                                    non_sse_parts.append(piece)
                                    non_sse_chars += len(piece)
                                continue
                            data = line[5:].strip()
                            if data == "[DONE]":
                                saw_done = True
                                # 有界排空残余字节，防止恶意/异常上游挂死或 OOM
                                try:
                                    drained = 0
                                    while drained < _MAX_DRAIN_BYTES and time.monotonic() <= deadline and not cancel.is_set():
                                        extra = response.read(4096)
                                        if not extra:
                                            break
                                        drained += len(extra)
                                    clean_eof = drained < _MAX_DRAIN_BYTES
                                except Exception:  # noqa: BLE001
                                    clean_eof = False
                                reusable = clean_eof and conn is not None and not getattr(response, "will_close", True)
                                break
                            if data:
                                parsed_any_data = True
                                emit(data)

                        if cancel.is_set():
                            return
                        if not parsed_any_data:
                            preview = "\n".join(non_sse_parts).strip()
                            if preview:
                                detail = preview[:300]
                                try:
                                    obj = json.loads(preview)
                                    if isinstance(obj, dict):
                                        err_field = obj.get("error")
                                        if isinstance(err_field, dict) and err_field.get("message"):
                                            detail = str(err_field["message"])
                                        elif err_field:
                                            detail = str(err_field)
                                        elif obj.get("message") or obj.get("msg") or obj.get("detail"):
                                            detail = str(obj.get("message") or obj.get("msg") or obj.get("detail"))
                                except ValueError:
                                    pass
                                raise LLMError(f"服务端返回非 SSE 响应 (HTTP {status_code}): {detail}")
                            if not saw_done:
                                raise LLMError("LLM 返回空响应（未收到任何 SSE 数据）")
                        elif not saw_done:
                            # 流中途 EOF 且未收到 [DONE]：视为异常截断，严禁复用脏连接
                            reusable = False
                            if attempt < _MAX_ATTEMPTS and not started and not cancel.is_set():
                                delay = (2 ** (attempt - 1)) + random.uniform(0, 0.5)
                                if cancel.wait(timeout=delay):
                                    return
                                continue
                            raise LLMError("SSE 流中途异常断开（未收到 [DONE] 终止符）")
                        return  # 流正常结束
                    except urllib.error.HTTPError as exc:
                        detail = ""
                        try:
                            detail = exc.read(500).decode("utf-8", "replace")
                        except Exception:  # noqa: BLE001
                            detail = str(exc)
                        finally:
                            try:
                                exc.close()
                            except Exception:  # noqa: BLE001
                                pass
                        if (
                            exc.code in _RETRYABLE_STATUS
                            and attempt < _MAX_ATTEMPTS
                            and not cancel.is_set()
                            and not started
                        ):
                            retry_after = exc.headers.get("Retry-After") if exc.headers else None
                            delay = _parse_retry_after(retry_after)
                            if not delay:
                                delay = (2 ** (attempt - 1)) + random.uniform(0, 0.5)
                            if cancel.wait(timeout=min(delay, 30)):
                                return
                            continue
                        enqueue(LLMError(f"HTTP {exc.code}: {detail}"), critical=True)
                        return
                    except LLMError as exc:
                        enqueue(exc, critical=True)
                        return
                    except (
                        urllib.error.URLError,
                        http.client.HTTPException,
                        TimeoutError,
                        ConnectionError,
                        OSError,
                        ValueError,
                    ) as exc:
                        if cancel.is_set():
                            return
                        if attempt < _MAX_ATTEMPTS and not cancel.is_set() and not started:
                            delay = (2 ** (attempt - 1)) + random.uniform(0, 0.5)
                            if cancel.wait(timeout=delay):
                                return
                            continue
                        enqueue(LLMError(f"连接失败: {exc}"), critical=True)
                        return
                    finally:
                        with resp_lock:
                            if response is not None and response in active_responses:
                                active_responses.remove(response)
                            if conn is not None and conn in active_responses:
                                active_responses.remove(conn)
                        if conn is not None:
                            if reusable and not cancel.is_set():
                                _GLOBAL_HTTP_POOL.release(self._scheme, self._host, self._port, conn)
                            else:
                                try:
                                    conn.close()
                                except Exception:  # noqa: BLE001
                                    pass
                        elif response is not None:
                            try:
                                response.close()
                            except Exception:  # noqa: BLE001
                                pass
            except Exception as exc:  # noqa: BLE001 - surfaced as an event
                enqueue(LLMError(str(exc)), critical=True)
            finally:
                enqueue(None, critical=True)

        threading.Thread(target=worker, daemon=True, name="kuro-sse").start()

        try:
            while True:
                batch = await queue.get()
                with cond:
                    in_flight = max(0, in_flight - len(batch))
                    cond.notify_all()
                for item in batch:
                    if item is None:
                        return
                    if isinstance(item, Exception):
                        yield event("error", error=item)
                        return
                    try:
                        chunk = json.loads(item)
                    except ValueError:
                        continue
                    for parsed in _parse_chunk(chunk):
                        yield parsed
        finally:
            cancel.set()
            with cond:
                cond.notify_all()
            with resp_lock:
                # 先中断底层 socket（涵盖 conn.sock 与 response.fp.raw._sock，避免唤醒盲区）。
                items = list(active_responses)
                socks: list[Any] = []
                for obj in items:
                    s = getattr(obj, "sock", None)
                    if s is not None:
                        socks.append(s)
                    fp = getattr(obj, "fp", None)
                    raw_sock = getattr(getattr(fp, "raw", None), "_sock", None)
                    if raw_sock is not None:
                        socks.append(raw_sock)
                seen_socks: set[int] = set()
                for sock in socks:
                    if id(sock) in seen_socks:
                        continue
                    seen_socks.add(id(sock))
                    try:
                        sock.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    try:
                        sock.close()
                    except OSError:
                        pass
                conns = [x for x in items if isinstance(x, http.client.HTTPConnection)]
                for resp in items:
                    if resp in conns or not isinstance(resp, http.client.HTTPResponse):
                        try:
                            resp.close()
                        except Exception:  # noqa: BLE001
                            pass


class MockClient:
    """Deterministic two-turn script used to verify the whole event pipeline."""

    def __init__(self, config: Config) -> None:
        self.config = config

    @property
    def model_name(self) -> str:
        return f"{self.config.model} (mock)"

    @property
    def provider_name(self) -> str:
        return "mock"

    @property
    def max_context_window(self) -> int:
        return self.config.context_window

    async def chat(
        self,
        messages: list[Message],
        tools: list[dict[str, Any]],
        system_prompt: str,
    ) -> AsyncIterator[dict[str, Any]]:
        has_tool_result = any(message.role == "tool" for message in messages)
        prompt = next(
            (str(m.content) for m in messages if m.role == "user"), ""
        )
        dangerous = any(
            marker in prompt for marker in ("写文件", "危险", "permission")
        )
        if not has_tool_result:
            yield event("thinking_delta", thinking="先列一下工作目录，再给出结论。")
            for piece in ("我先", "看一下项目结构", "，然后回答。\n"):
                yield event("text_delta", text=piece)
                await asyncio.sleep(0)
            # Deliberately split the JSON arguments across two deltas.
            if dangerous:
                first = '{"path":"verify/_kuro_smoke.txt","content":"'
                second = 'ok"}'
                tool_name = "write_file"
            else:
                first = '{"path":'
                second = '"."}'
                tool_name = "list_dir"
            yield event(
                "tool_call_delta",
                tool_call={
                    "index": 0,
                    "id": "call_kuro_1",
                    "function": {"name": tool_name, "arguments": first},
                },
            )
            yield event(
                "tool_call_delta",
                tool_call={
                    "index": 0,
                    "id": "",
                    "function": {"name": "", "arguments": second},
                },
            )
            yield event(
                "usage",
                usage=Usage(
                    input_tokens=120,
                    output_tokens=18,
                    cache_hit_tokens=64,
                    cache_miss_tokens=56,
                ).to_dict(),
            )
            yield event("message_end", stop_reason="tool_use")
            return

        for piece in (
            "已完成。",
            "这是 Kuro Agent 的 mock 链路验证：",
            "流式文本、工具调用、结果回灌与 usage 统计均已跑通。",
        ):
            yield event("text_delta", text=piece)
            await asyncio.sleep(0)
        yield event(
            "usage",
            usage=Usage(
                input_tokens=210,
                output_tokens=32,
                cache_hit_tokens=180,
                cache_miss_tokens=30,
            ).to_dict(),
        )
        yield event("message_end", stop_reason="end_turn")


def create_client(config: Config) -> OpenAICompatibleClient | MockClient:
    return MockClient(config) if config.mock else OpenAICompatibleClient(config)
