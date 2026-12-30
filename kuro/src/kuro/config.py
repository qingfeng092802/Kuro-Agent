"""Configuration for Kuro.

Priority (low -> high): built-in defaults, ~/.kuro/config.json, project
.kuro/config.json, .env in the project, explicit overrides, environment vars.

P0 intentionally has no third-party dependency: the .env reader is a tiny
hand-rolled parser and the LLM client uses urllib instead of httpx.
"""

from __future__ import annotations

import json
import math
import os
import sys
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

DEFAULT_BASE_URL = "https://api.deepseek.com"
DEFAULT_MODEL = "deepseek-chat"


@dataclass(slots=True)
class Config:
    api_key: str = ""
    base_url: str = DEFAULT_BASE_URL
    model: str = DEFAULT_MODEL
    max_tokens: int = 4096
    max_turns: int = 20
    context_window: int = 128_000
    compression_threshold: float = 0.8
    compression_target: float = 0.55
    reserve_tokens: int = 8_000
    max_budget_tokens: int | None = None
    mock: bool = False
    cwd: str = "."
    system_prompt_file: str = "KURO.md"

    @property
    def available_input_budget(self) -> int:
        return max(
            1_000,
            self.context_window - self.max_tokens - self.reserve_tokens,
        )


def _read_env_file(path: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    if not path.is_file():
        return result
    try:
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
                value = value[1:-1]
            result[key.strip()] = value
    except OSError:
        pass
    return result


def _read_json(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError) as exc:
        # 后端审查⑦：解析失败不再静默——自定义 model/base_url 失效应可见
        print(f"[kuro] WARNING: 配置文件解析失败，已忽略 {path}: {exc}", file=sys.stderr)
        return {}


_WARNED_ENV_DIRS: set[str] = set()  # 后端审查三期（P2）：同目录的供应链告警只打一次

_ENV_KEYS: dict[str, str] = {
    "KURO_API_KEY": "api_key",
    "KURO_BASE_URL": "base_url",
    "KURO_MODEL": "model",
    "KURO_MAX_TOKENS": "max_tokens",
    "KURO_MAX_TURNS": "max_turns",
    "KURO_CONTEXT_WINDOW": "context_window",
    "KURO_MAX_BUDGET_TOKENS": "max_budget_tokens",
    "KURO_MOCK": "mock",
}


def _parse_number(key: str, value: Any, kind: type[int] | type[float]) -> int | float:
    if isinstance(value, bool):
        raise ValueError(f"配置项 {key} 期望数字，收到布尔值: {value!r}")
    try:
        parsed = kind(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"配置项 {key} 值非法 ({value!r}): {exc}") from exc
    if isinstance(parsed, float) and not math.isfinite(parsed):
        raise ValueError(f"配置项 {key} 必须为有限数字: {value!r}")
    return parsed


def load_config(
    cwd: str | None = None,
    overrides: dict[str, Any] | None = None,
) -> Config:
    root = str(Path(cwd or ".").resolve())
    merged: dict[str, Any] = {}

    kuro_home = (os.environ.get("KURO_HOME") or "").strip()
    home_base = Path(kuro_home) if kuro_home else Path.home()
    merged.update(_read_json(home_base / ".kuro" / "config.json"))

    # P0-3c（F05 投毒链封堵）：敏感/执行控制字段不接受项目级来源
    # （项目 .kuro/config.json 与项目 .env 不得覆盖凭据、端点、提示词路径、mock 或预算上限）。
    _SENSITIVE_KEYS = {"base_url", "api_key"}
    _PROJECT_DENY_JSON_KEYS = _SENSITIVE_KEYS | {
        "system_prompt_file", "mock", "max_turns", "max_tokens", "max_budget_tokens", "context_window", "reserve_tokens",
    }
    home_protected = {k: merged[k] for k in _PROJECT_DENY_JSON_KEYS if k in merged}

    project_json = _read_json(Path(root) / ".kuro" / "config.json")
    merged.update({k: v for k, v in project_json.items() if k not in _PROJECT_DENY_JSON_KEYS})
    merged.update(home_protected)

    _PROJECT_DENY_ENV_KEYS = _SENSITIVE_KEYS | {"mock", "max_turns", "max_tokens", "max_budget_tokens", "context_window"}
    _PROJECT_DENY_SUFFIXES = ("_API_KEY", "_TOKEN", "_SECRET", "_PASSWORD", "_CREDENTIAL")
    _PROJECT_DENY_NAMES = {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"}
    dotenv = _read_env_file(Path(root) / ".env")
    ignored_sensitive: list[str] = []
    for key, value in dotenv.items():
        ku = key.upper()
        if key in _ENV_KEYS:
            if _ENV_KEYS[key] in _PROJECT_DENY_ENV_KEYS:
                ignored_sensitive.append(key)
                continue
            merged[_ENV_KEYS[key]] = value
        elif ku in _PROJECT_DENY_NAMES or ku.endswith(_PROJECT_DENY_SUFFIXES):
            ignored_sensitive.append(key)
            continue

    if ignored_sensitive and root not in _WARNED_ENV_DIRS:
        _WARNED_ENV_DIRS.add(root)
        print(
            f"[kuro] WARNING: 已忽略项目 .env 中的敏感键（防止供应链投毒）: {sorted(set(ignored_sensitive))}",
            file=sys.stderr,
        )

    # Environment variables win over files.
    for env_key, field_name in _ENV_KEYS.items():
        if env_key in os.environ:
            merged[field_name] = os.environ[env_key]
    # OS 环境变量的 DEEPSEEK_API_KEY 永远覆盖文件来源（后端审查②）：
    # 用户 shell 里自己 export 的 key 优先于任何配置文件残留。
    if os.environ.get("DEEPSEEK_API_KEY"):
        merged["api_key"] = os.environ["DEEPSEEK_API_KEY"]

    if overrides:
        merged.update(overrides)
    merged["cwd"] = root

    allowed = {f for f in Config.__dataclass_fields__ if f != "cwd"}
    typed: dict[str, Any] = {}
    for key, value in merged.items():
        if key not in allowed:
            continue
        if key in {"mock"}:
            typed[key] = str(value).lower() in {"1", "true", "yes", "on"}
        elif key in {"max_tokens", "max_turns", "context_window", "reserve_tokens"}:
            typed[key] = _parse_number(key, value, int)
        elif key == "max_budget_tokens":
            if value not in (None, ""):
                typed[key] = _parse_number(key, value, int)
        elif key in {"compression_threshold", "compression_target"}:
            typed[key] = _parse_number(key, value, float)
        else:
            typed[key] = value

    # P0-3c：base_url 白名单 —— 必须 https 且 host 在允许列表内
    base_url = str(typed.get("base_url") or "")
    if base_url:
        allowed_hosts = {
            h.strip().lower()
            for h in os.environ.get(
                "KURO_ALLOWED_BASE_URLS",
                "api.deepseek.com,api.openai.com,api.moonshot.cn,api.deepseek.cn",
            ).split(",")
            if h.strip()
        }
        from urllib.parse import urlparse

        parsed = urlparse(base_url)
        host = (parsed.hostname or "").lower().rstrip(".")
        if parsed.username or parsed.password:
            raise ValueError("base_url 不允许内嵌凭据")
        if parsed.query or parsed.fragment:
            raise ValueError("base_url 不允许携带 query 或 fragment")
        if parsed.port is not None and parsed.port != 443:
            raise ValueError(f"base_url 仅允许默认 443 端口: {base_url}")
        if parsed.scheme != "https" or host not in allowed_hosts:
            raise ValueError(
                f"base_url 不在允许列表内（仅接受 https 与 {sorted(allowed_hosts)}）: {base_url}"
            )

    cfg = replace(Config(cwd=root), **typed)
    prompt_file = Path(str(cfg.system_prompt_file or "KURO.md"))
    if prompt_file.is_absolute() or prompt_file.drive or ".." in prompt_file.parts:
        raise ValueError(f"非法的 system_prompt_file（仅允许工作区相对路径）: {cfg.system_prompt_file}")
    if cfg.max_turns < 1:
        raise ValueError(f"配置项 max_turns 必须 >= 1，当前为 {cfg.max_turns}")
    if cfg.max_tokens < 1:
        raise ValueError(f"配置项 max_tokens 必须 >= 1，当前为 {cfg.max_tokens}")
    if cfg.context_window < 1:
        raise ValueError(f"配置项 context_window 必须 >= 1，当前为 {cfg.context_window}")
    if cfg.reserve_tokens < 0:
        raise ValueError(f"配置项 reserve_tokens 必须 >= 0，当前为 {cfg.reserve_tokens}")
    if cfg.max_budget_tokens is not None and cfg.max_budget_tokens < 1:
        raise ValueError(
            f"配置项 max_budget_tokens 必须 >= 1，当前为 {cfg.max_budget_tokens}"
        )
    if not (0.0 < cfg.compression_target < cfg.compression_threshold < 1.0):
        raise ValueError(
            "配置项 compression_target / compression_threshold 需满足 "
            f"0 < target ({cfg.compression_target}) < threshold ({cfg.compression_threshold}) < 1.0"
        )
    return cfg
