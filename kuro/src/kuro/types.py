"""Kuro core data types and fast token estimation helpers.

All entrypoints (plain CLI, NDJSON bridge, Web BFF) communicate through flat
event dictionaries with a ``type`` discriminator.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any


def estimate_text_tokens(text: str) -> int:
    """Fast C-level UTF-8 byte-delta token estimate.

    ASCII characters are 1 byte in UTF-8 (~4 chars/token); CJK characters are
    3 bytes in UTF-8 (~1 char/token). Using ``len(s.encode('utf-8')) - len(s)``
    avoids slow per-character Python loops while staying accurate for CJK.
    """
    if not text:
        return 0
    char_len = len(text)
    byte_len = len(text.encode("utf-8"))
    non_ascii = (byte_len - char_len) // 2
    ascii_chars = max(0, char_len - non_ascii)
    return non_ascii + ascii_chars // 4


def _clamp_int(raw: Any) -> int:
    try:
        val = int(raw or 0)
        return val if val > 0 else 0
    except (TypeError, ValueError):
        return 0


def _pick_int(src: dict[str, Any], keys: tuple[str, ...], default: Any = 0) -> int:
    for k in keys:
        if k in src and src[k] is not None:
            return _clamp_int(src[k])
    return _clamp_int(default)


@dataclass(slots=True)
class Message:
    role: str
    content: str | list[dict[str, Any]]
    name: str | None = None
    tool_call_id: str | None = None
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    _cached_tokens: int | None = field(default=None, init=False, repr=False, compare=False)
    _cached_key: tuple[int, int] | None = field(default=None, init=False, repr=False, compare=False)

    def to_api(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"role": self.role, "content": self.content}
        if self.tool_calls:
            payload["tool_calls"] = self.tool_calls
        if self.tool_call_id:
            payload["tool_call_id"] = self.tool_call_id
        if self.name:
            payload["name"] = self.name
        return payload

    @classmethod
    def from_api(cls, raw: dict[str, Any]) -> "Message":
        return cls(
            role=str(raw.get("role") or "user"),
            content=raw.get("content") if raw.get("content") is not None else "",
            name=raw.get("name"),
            tool_call_id=raw.get("tool_call_id"),
            tool_calls=list(raw.get("tool_calls") or []),
        )

    def estimate_tokens(self) -> int:
        content_len = len(self.content) if isinstance(self.content, (str, list)) else 0
        key = (content_len, len(self.tool_calls))
        if self._cached_tokens is None or self._cached_key != key:
            raw_content = self.content if isinstance(self.content, str) else json.dumps(self.content, ensure_ascii=False, separators=(",", ":"))
            total = estimate_text_tokens(raw_content)
            for call in self.tool_calls:
                total += estimate_text_tokens(json.dumps(call, ensure_ascii=False, separators=(",", ":")))
            self._cached_tokens = total
            self._cached_key = key
        return self._cached_tokens


@dataclass(slots=True)
class Usage:
    input_tokens: int = 0
    output_tokens: int = 0
    cache_hit_tokens: int = 0
    cache_miss_tokens: int = 0
    reasoning_tokens: int = 0
    total_tokens: int = 0

    def __post_init__(self) -> None:
        self.input_tokens = _clamp_int(self.input_tokens)
        self.output_tokens = _clamp_int(self.output_tokens)
        self.cache_hit_tokens = _clamp_int(self.cache_hit_tokens)
        self.cache_miss_tokens = _clamp_int(self.cache_miss_tokens)
        self.reasoning_tokens = _clamp_int(self.reasoning_tokens)
        self.total_tokens = _clamp_int(self.total_tokens)
        if self.input_tokens == 0 and (self.cache_hit_tokens or self.cache_miss_tokens):
            self.input_tokens = self.cache_hit_tokens + self.cache_miss_tokens
        if self.total_tokens == 0:
            self.total_tokens = self.input_tokens + self.output_tokens

    @classmethod
    def from_mapping(cls, raw: dict[str, Any] | None) -> "Usage":
        src = raw if isinstance(raw, dict) else {}
        details = src.get("completion_tokens_details")
        reasoning_fallback = details.get("reasoning_tokens") if isinstance(details, dict) else 0
        return cls(
            input_tokens=_pick_int(src, ("input_tokens", "prompt_tokens")),
            output_tokens=_pick_int(src, ("output_tokens", "completion_tokens")),
            cache_hit_tokens=_pick_int(src, ("cache_hit_tokens", "prompt_cache_hit_tokens")),
            cache_miss_tokens=_pick_int(src, ("cache_miss_tokens", "prompt_cache_miss_tokens")),
            reasoning_tokens=_pick_int(src, ("reasoning_tokens",), default=reasoning_fallback),
            total_tokens=_pick_int(src, ("total_tokens",)),
        )

    def __add__(self, other: "Usage") -> "Usage":
        if not isinstance(other, Usage):
            return NotImplemented
        return Usage(
            input_tokens=self.input_tokens + other.input_tokens,
            output_tokens=self.output_tokens + other.output_tokens,
            cache_hit_tokens=self.cache_hit_tokens + other.cache_hit_tokens,
            cache_miss_tokens=self.cache_miss_tokens + other.cache_miss_tokens,
            reasoning_tokens=self.reasoning_tokens + other.reasoning_tokens,
            total_tokens=self.total_tokens + other.total_tokens,
        )

    def to_dict(self) -> dict[str, int]:
        return {
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cache_hit_tokens": self.cache_hit_tokens,
            "cache_miss_tokens": self.cache_miss_tokens,
            "reasoning_tokens": self.reasoning_tokens,
            "total_tokens": self.total_tokens,
        }


def event(kind: str, **payload: Any) -> dict[str, Any]:
    return {"type": kind, **payload}


def json_safe(value: Any) -> Any:
    """Recursively convert dataclasses / exceptions to JSON-serializable data."""
    if isinstance(value, Message):
        return value.to_api()
    if isinstance(value, Usage):
        return value.to_dict()
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)
