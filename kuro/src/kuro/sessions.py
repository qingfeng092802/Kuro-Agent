"""Session persistence for Kuro: SQLite (WAL + FTS5) default, JSONL rollback.

Default storage (`KURO_STORAGE=sqlite`):
    ~/.kuro/sessions/kuro_sessions.db  (shared schema: sessions_schema.sql)

Rollback storage (`KURO_STORAGE=jsonl`):
    ~/.kuro/sessions/<project-hash>/<session-id>.jsonl

Both Python core (`sqlite3`) and Kuro Web server (`node:sqlite`) read/write
the exact same SQLite schema and preserve legacy JSONL compatibility (on-demand
import without deleting source `.jsonl` files).
"""

from __future__ import annotations

import contextlib
import functools
import json
import os
import re
import sqlite3
import time
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from .types import Message

SAFE_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_SENSITIVE_META_RE = re.compile(r"(api_?key|secret|password|auth_?token|credential|authorization)", re.I)
_SECRET_VALUE_RE = re.compile(r"(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})")
_MAX_FTS_TEXT_CHARS = 16_000

_TOOL_NAME_MAP: dict[str, str] = {
    "read_file": "Read",
    "write_file": "Write",
    "edit_file": "Edit",
    "list_dir": "LS",
    "glob_files": "Glob",
    "grep_code": "Grep",
    "execute_command": "Bash",
}


def _map_tool_name(name: str) -> str:
    if name in _TOOL_NAME_MAP:
        return _TOOL_NAME_MAP[name]
    if name.startswith("mcp__"):
        return name
    return "".join(part[:1].upper() + part[1:] for part in name.split("_") if part)


def _iso_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def get_storage_mode() -> str:
    raw = (os.environ.get("KURO_STORAGE") or "").strip().lower()
    return "jsonl" if raw == "jsonl" else "sqlite"


def get_sessions_root() -> Path:
    kuro_home = (os.environ.get("KURO_HOME") or "").strip()
    base = Path(kuro_home) if kuro_home else Path.home()
    return base / ".kuro" / "sessions"


def get_sessions_db_path() -> Path:
    return get_sessions_root() / "kuro_sessions.db"


@functools.lru_cache(maxsize=1)
def _load_schema_sql() -> str:
    return Path(__file__).with_name("sessions_schema.sql").read_text(encoding="utf-8")


def path_to_hash(cwd: str) -> str:
    resolved = str(Path(cwd).resolve()).replace("\\", "/")
    return re.sub(r"[^a-zA-Z0-9]", "-", resolved)


def _redact_preview(text: str) -> str:
    return _SECRET_VALUE_RE.sub(lambda m: m.group(0)[:6] + "***" + m.group(0)[-4:], text)


def assert_safe_session_id(session_id: str) -> str:
    if not isinstance(session_id, str) or not SAFE_SESSION_ID_RE.fullmatch(session_id):
        raise ValueError(f"非法的 session_id（只允许 8-64 位字母数字及 _-）: {session_id!r}")
    return session_id


def _parse_tool_args(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw or "{}")
            return parsed if isinstance(parsed, dict) else {"value": parsed}
        except ValueError:
            return {"raw": raw}
    return {}


def _extract_text(content: Any, *, max_chars: int = _MAX_FTS_TEXT_CHARS) -> str:
    if isinstance(content, str):
        return content[:max_chars]
    if isinstance(content, list):
        parts: list[str] = []
        total = 0
        for item in content:
            if not isinstance(item, dict):
                continue
            txt = item.get("text")
            if isinstance(txt, str) and txt:
                parts.append(txt)
                total += len(txt)
            elif item.get("type") == "tool_result" and isinstance(item.get("content"), str):
                rc = item["content"]
                parts.append(rc)
                total += len(rc)
            if total >= max_chars:
                break
        return "\n".join(parts)[:max_chars]
    return ""


def _derive_session_name(text: str) -> str | None:
    trimmed = text.strip()
    if not trimmed:
        return None
    if trimmed.startswith(("[", "<", "This session is being continued")):
        return None
    return trimmed[:60] + ("…" if len(trimmed) > 60 else "")


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _open_sqlite(db_path: Path, *, init_schema: bool = True) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    if init_schema:
        conn.executescript(_load_schema_sql())
    return conn


def search_sessions_sqlite(
    query: str,
    *,
    project_cwd: str | None = None,
    limit: int = 20,
) -> list[dict[str, Any]]:
    trimmed = (query or "").strip()
    if not trimmed:
        return []
    db_path = get_sessions_db_path()
    if not db_path.is_file():
        return []
    cap = max(1, min(100, int(limit)))
    project_hash = path_to_hash(project_cwd).lower() if project_cwd else None
    conn = _open_sqlite(db_path, init_schema=False)
    try:
        params: list[Any] = []
        where_project = ""
        if project_hash:
            where_project = " AND LOWER(s.project_hash) = ?"
            params.append(project_hash)
        if len(trimmed) >= 3:
            fts_query = '"' + trimmed.replace('"', '""') + '"'
            sql = (
                "SELECT m.session_id, s.name, s.cwd, m.role, m.timestamp, "
                "snippet(messages_fts, 1, '', '', '…', 32) AS snippet "
                "FROM messages_fts "
                "JOIN messages m ON m.id = messages_fts.rowid "
                "JOIN sessions s ON s.session_id = m.session_id "
                f"WHERE messages_fts MATCH ?{where_project} "
                "ORDER BY m.id DESC LIMIT ?"
            )
            rows = conn.execute(sql, [fts_query, *params, cap]).fetchall()
        else:
            like_pat = f"%{_escape_like(trimmed)}%"
            sql = (
                "SELECT m.session_id, s.name, s.cwd, m.role, m.timestamp, "
                "substr(m.content_text, 1, 160) AS snippet "
                "FROM messages m "
                "JOIN sessions s ON s.session_id = m.session_id "
                f"WHERE m.content_text LIKE ? ESCAPE '\\'{where_project} "
                "ORDER BY m.id DESC LIMIT ?"
            )
            rows = conn.execute(sql, [like_pat, *params, cap]).fetchall()
        return [
            {
                "sessionId": str(r["session_id"]),
                "name": r["name"],
                "projectPath": r["cwd"],
                "role": str(r["role"]),
                "timestamp": str(r["timestamp"]),
                "snippet": str(r["snippet"] or ""),
            }
            for r in rows
        ]
    except sqlite3.Error:
        return []
    finally:
        conn.close()


class SessionStore:
    def __init__(self, cwd: str, session_id: str) -> None:
        self.cwd = str(Path(cwd).resolve())
        self.project_hash = path_to_hash(self.cwd)
        self.session_id = assert_safe_session_id(session_id)
        self.storage_mode = get_storage_mode()
        self.root = get_sessions_root().resolve()
        self.project_dir = (self.root / self.project_hash).resolve()
        if not self.project_dir.is_relative_to(self.root):
            raise ValueError("会话目录越出 sessions 根目录")
        self.file_path = self._locate_existing() or (self.project_dir / f"{self.session_id}.jsonl")
        self.db_path = get_sessions_db_path()
        self._dir_ensured = False
        self._fh: Any = None
        self._db: sqlite3.Connection | None = None
        self._batch_depth = 0
        self._migrated_checked = False
        self._last_uuid: str | None = self._init_last_uuid()

    def begin_batch(self) -> None:
        """Keep the append handle / SQLite connection open across a run."""
        self._batch_depth += 1

    def end_batch(self) -> None:
        self._batch_depth = max(0, self._batch_depth - 1)
        if self._batch_depth == 0:
            self.close()

    @contextlib.contextmanager
    def batch_writer(self) -> Iterator[None]:
        self.begin_batch()
        try:
            yield
        finally:
            self.end_batch()

    def close(self) -> None:
        fh = self._fh
        self._fh = None
        if fh is not None:
            try:
                fh.close()
            except OSError:
                pass
        db = self._db
        self._db = None
        if db is not None:
            try:
                db.close()
            except sqlite3.Error:
                pass

    def _locate_existing(self) -> Path | None:
        direct = (self.project_dir / f"{self.session_id}.jsonl").resolve()
        if direct.is_file() and direct.is_relative_to(self.root):
            return direct
        return None

    @contextlib.contextmanager
    def _sqlite_conn(self, *, init_schema: bool = True) -> Iterator[sqlite3.Connection]:
        if self._batch_depth > 0:
            if self._db is None:
                self._db = _open_sqlite(self.db_path, init_schema=init_schema)
            elif init_schema:
                self._db.executescript(_load_schema_sql())
            yield self._db
            return
        conn = _open_sqlite(self.db_path, init_schema=init_schema)
        try:
            yield conn
        finally:
            conn.close()

    def _init_last_uuid(self) -> str | None:
        if self.storage_mode == "sqlite":
            if self.db_path.is_file():
                try:
                    with self._sqlite_conn(init_schema=False) as conn:
                        row = conn.execute(
                            "SELECT last_uuid FROM sessions WHERE session_id = ?",
                            (self.session_id,),
                        ).fetchone()
                        if row is not None:
                            self._migrated_checked = True
                            return row["last_uuid"] if isinstance(row["last_uuid"], str) else None
                except sqlite3.Error:
                    pass
            if self.file_path.is_file():
                self._migrate_jsonl_if_needed()
                if self.db_path.is_file():
                    try:
                        with self._sqlite_conn(init_schema=False) as conn:
                            row = conn.execute(
                                "SELECT last_uuid FROM sessions WHERE session_id = ?",
                                (self.session_id,),
                            ).fetchone()
                            if row is not None:
                                return row["last_uuid"] if isinstance(row["last_uuid"], str) else None
                    except sqlite3.Error:
                        pass
            return None
        return self._read_last_uuid_jsonl()

    def _ensure_session_row(
        self,
        conn: sqlite3.Connection,
        *,
        timestamp: str | None = None,
        name: str | None = None,
        model: str | None = None,
        meta_json: str | None = None,
    ) -> bool:
        now = timestamp or _iso_now()
        cur = conn.execute(
            "INSERT OR IGNORE INTO sessions("
            "session_id, project_hash, cwd, name, model, created_at, updated_at, meta_json"
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                self.session_id,
                self.project_hash,
                self.cwd,
                name,
                model,
                now,
                now,
                meta_json or "{}",
            ),
        )
        return cur.rowcount == 1

    def _migrate_jsonl_if_needed(self) -> None:
        if self._migrated_checked or self.storage_mode != "sqlite":
            return
        self._migrated_checked = True
        if not self.file_path.is_file():
            return
        with self._sqlite_conn(init_schema=True) as conn:
            exists = conn.execute(
                "SELECT 1 FROM sessions WHERE session_id = ?",
                (self.session_id,),
            ).fetchone()
            if exists is not None:
                return

            now = _iso_now()
            created = self._ensure_session_row(conn, timestamp=now)
            if not created:
                conn.commit()
                return

            seq = 0
            msg_count = 0
            last_uuid: str | None = None
            name: str | None = None
            model: str | None = None
            meta: dict[str, Any] = {}
            first_ts: str | None = None
            last_ts: str | None = None

            try:
                with self.file_path.open("r", encoding="utf-8", errors="replace") as fh:
                    for raw_line in fh:
                        if not raw_line.strip():
                            continue
                        try:
                            entry = json.loads(raw_line)
                        except ValueError:
                            continue
                        if not isinstance(entry, dict):
                            continue
                        etype = str(entry.get("type") or "")
                        ts = str(entry.get("timestamp") or now)
                        if first_ts is None:
                            first_ts = ts
                        last_ts = ts

                        if etype == "kuro_meta":
                            for k, v in entry.items():
                                if k in {"type", "sessionId", "cwd", "timestamp"}:
                                    continue
                                if not _SENSITIVE_META_RE.search(k):
                                    meta[k] = v
                            if isinstance(entry.get("model"), str):
                                model = entry["model"]
                            continue

                        if etype == "kuro_run_summary":
                            run_id = str(entry.get("runId") or f"run_{uuid.uuid4().hex[:12]}")
                            cfg = entry.get("config") if isinstance(entry.get("config"), dict) else {}
                            safe_cfg = {k: v for k, v in cfg.items() if not _SENSITIVE_META_RE.search(k)}
                            conn.execute(
                                "INSERT OR IGNORE INTO runs("
                                "run_id, session_id, status, error_code, model, provider, "
                                "prompt_preview, total_turns, total_tokens, duration_ms, config_json, timestamp"
                                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                (
                                    run_id,
                                    self.session_id,
                                    str(entry.get("status") or "done"),
                                    entry.get("errorCode"),
                                    entry.get("model"),
                                    entry.get("provider"),
                                    _redact_preview(str(entry.get("promptPreview") or "")[:200]),
                                    int(entry.get("totalTurns") or 0),
                                    int(entry.get("totalTokens") or 0),
                                    int(entry.get("durationMs") or 0),
                                    json.dumps(safe_cfg, ensure_ascii=False, separators=(",", ":")),
                                    ts,
                                ),
                            )
                            continue

                        if etype not in {"user", "assistant", "system"}:
                            continue

                        msg_obj = entry.get("message") if isinstance(entry.get("message"), dict) else {}
                        role = str(msg_obj.get("role") or ("system" if etype == "system" else etype))
                        is_compact = 1 if entry.get("isCompactSummary") is True else 0
                        kuro_raw = entry.get("kuro")
                        kuro_comp = entry.get("kuro_compacted")
                        if isinstance(kuro_raw, dict) and kuro_raw.get("role") == "tool":
                            role = "tool"
                            content_text = _extract_text(kuro_raw.get("content"))
                            is_err = 1 if (
                                isinstance(msg_obj.get("content"), list)
                                and msg_obj["content"]
                                and isinstance(msg_obj["content"][0], dict)
                                and bool(msg_obj["content"][0].get("is_error"))
                            ) else 0
                        else:
                            content_text = _extract_text(msg_obj.get("content"))
                            is_err = 0

                        if name is None and etype == "user" and role == "user" and not is_compact:
                            name = _derive_session_name(content_text)

                        e_uuid = entry.get("uuid") if isinstance(entry.get("uuid"), str) else None
                        p_uuid = entry.get("parentUuid") if isinstance(entry.get("parentUuid"), str) else None
                        lp_uuid = (
                            entry.get("logicalParentUuid")
                            if isinstance(entry.get("logicalParentUuid"), str)
                            else None
                        )
                        seq += 1
                        msg_count += 1
                        if e_uuid:
                            last_uuid = e_uuid
                        conn.execute(
                            "INSERT INTO messages("
                            "session_id, seq, uuid, parent_uuid, logical_parent_uuid, "
                            "entry_type, subtype, role, is_compact_summary, is_error, "
                            "content_text, display_json, kuro_json, kuro_compacted_json, usage_json, timestamp"
                            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            (
                                self.session_id,
                                seq,
                                e_uuid,
                                p_uuid,
                                lp_uuid,
                                etype,
                                entry.get("subtype"),
                                role,
                                is_compact,
                                is_err,
                                content_text,
                                json.dumps(entry, ensure_ascii=False, separators=(",", ":")),
                                json.dumps(kuro_raw, ensure_ascii=False, separators=(",", ":"))
                                if isinstance(kuro_raw, dict)
                                else None,
                                json.dumps(kuro_comp, ensure_ascii=False, separators=(",", ":"))
                                if isinstance(kuro_comp, list)
                                else None,
                                json.dumps(msg_obj.get("usage"), ensure_ascii=False, separators=(",", ":"))
                                if isinstance(msg_obj.get("usage"), dict)
                                else None,
                                ts,
                            ),
                        )
            except OSError:
                conn.rollback()
                return

            conn.execute(
                "UPDATE sessions SET name=?, model=?, message_count=?, last_uuid=?, "
                "created_at=?, updated_at=?, meta_json=? WHERE session_id=?",
                (
                    name,
                    model,
                    msg_count,
                    last_uuid,
                    first_ts or now,
                    last_ts or now,
                    json.dumps(meta, ensure_ascii=False, separators=(",", ":")),
                    self.session_id,
                ),
            )
            conn.commit()
            self._last_uuid = last_uuid

    def _read_last_uuid_jsonl(self) -> str | None:
        if not self.file_path.is_file():
            return None
        try:
            size = self.file_path.stat().st_size
            if size == 0:
                return None
            chunk_size = 65_536
            pos = size
            carry = b""
            with self.file_path.open("rb") as fh:
                while pos > 0:
                    read_len = min(chunk_size, pos)
                    pos -= read_len
                    fh.seek(pos)
                    data = fh.read(read_len) + carry
                    lines = data.split(b"\n")
                    if pos > 0:
                        carry = lines[0]
                        lines = lines[1:]
                    else:
                        carry = b""
                    for raw_line in reversed(lines):
                        if not raw_line.strip():
                            continue
                        try:
                            entry = json.loads(raw_line.decode("utf-8", errors="replace"))
                            if isinstance(entry, dict) and isinstance(entry.get("uuid"), str):
                                return entry["uuid"]
                        except ValueError:
                            continue
            return None
        except OSError:
            return None

    def _append_entry_jsonl(self, entry: dict[str, Any]) -> None:
        line = json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n"
        if not self._dir_ensured:
            self.file_path.parent.mkdir(parents=True, exist_ok=True)
            self._dir_ensured = True
        if self._batch_depth > 0:
            if self._fh is None or self._fh.closed:
                self._fh = self.file_path.open("a", encoding="utf-8", buffering=65_536)
            self._fh.write(line)
            self._fh.flush()
            return
        with self.file_path.open("a", encoding="utf-8") as fh:
            fh.write(line)

    def _insert_message_sqlite(
        self,
        *,
        entry: dict[str, Any],
        role: str,
        content_text: str,
        kuro_raw: dict[str, Any] | None = None,
        kuro_compacted: list[dict[str, Any]] | None = None,
        usage: dict[str, Any] | None = None,
        is_error: bool = False,
        is_compact_summary: bool = False,
        subtype: str | None = None,
        logical_parent_uuid: str | None = None,
        derived_name: str | None = None,
    ) -> None:
        self._migrate_jsonl_if_needed()
        ts = str(entry.get("timestamp") or _iso_now())
        e_uuid = entry.get("uuid") if isinstance(entry.get("uuid"), str) else None
        p_uuid = entry.get("parentUuid") if isinstance(entry.get("parentUuid"), str) else None
        with self._sqlite_conn(init_schema=True) as conn:
            self._ensure_session_row(conn, timestamp=ts)
            next_seq_row = conn.execute(
                "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages WHERE session_id = ?",
                (self.session_id,),
            ).fetchone()
            next_seq = int(next_seq_row["next_seq"]) if next_seq_row else 1
            conn.execute(
                "INSERT INTO messages("
                "session_id, seq, uuid, parent_uuid, logical_parent_uuid, "
                "entry_type, subtype, role, is_compact_summary, is_error, "
                "content_text, display_json, kuro_json, kuro_compacted_json, usage_json, timestamp"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    self.session_id,
                    next_seq,
                    e_uuid,
                    p_uuid,
                    logical_parent_uuid,
                    str(entry.get("type") or role),
                    subtype,
                    role,
                    1 if is_compact_summary else 0,
                    1 if is_error else 0,
                    content_text[:_MAX_FTS_TEXT_CHARS],
                    json.dumps(entry, ensure_ascii=False, separators=(",", ":")),
                    json.dumps(kuro_raw, ensure_ascii=False, separators=(",", ":"))
                    if kuro_raw is not None
                    else None,
                    json.dumps(kuro_compacted, ensure_ascii=False, separators=(",", ":"))
                    if kuro_compacted is not None
                    else None,
                    json.dumps(usage, ensure_ascii=False, separators=(",", ":"))
                    if usage is not None
                    else None,
                    ts,
                ),
            )
            conn.execute(
                "UPDATE sessions SET message_count = message_count + 1, "
                "last_uuid = COALESCE(?, last_uuid), "
                "name = COALESCE(name, ?), "
                "updated_at = ? "
                "WHERE session_id = ?",
                (e_uuid, derived_name, ts, self.session_id),
            )
            conn.commit()

    def append_meta(self, meta: dict[str, Any]) -> None:
        safe_meta = {k: v for k, v in meta.items() if not _SENSITIVE_META_RE.search(k)}
        ts = _iso_now()
        if self.storage_mode == "jsonl":
            self._append_entry_jsonl(
                {
                    "type": "kuro_meta",
                    "sessionId": self.session_id,
                    "cwd": self.cwd,
                    "timestamp": ts,
                    **safe_meta,
                }
            )
            return
        self._migrate_jsonl_if_needed()
        with self._sqlite_conn(init_schema=True) as conn:
            self._ensure_session_row(conn, timestamp=ts)
            row = conn.execute(
                "SELECT meta_json, model FROM sessions WHERE session_id = ?",
                (self.session_id,),
            ).fetchone()
            existing_meta: dict[str, Any] = {}
            if row and isinstance(row["meta_json"], str):
                try:
                    parsed = json.loads(row["meta_json"])
                    if isinstance(parsed, dict):
                        existing_meta = parsed
                except ValueError:
                    pass
            existing_meta.update(safe_meta)
            model = safe_meta.get("model") if isinstance(safe_meta.get("model"), str) else (
                row["model"] if row else None
            )
            conn.execute(
                "UPDATE sessions SET meta_json = ?, model = COALESCE(?, model), updated_at = ? "
                "WHERE session_id = ?",
                (
                    json.dumps(existing_meta, ensure_ascii=False, separators=(",", ":")),
                    model,
                    ts,
                    self.session_id,
                ),
            )
            conn.commit()

    def append_run_summary(
        self,
        *,
        run_id: str,
        status: str,
        model: str,
        provider: str,
        prompt: str,
        total_turns: int,
        total_tokens: int,
        duration_ms: int,
        config_snapshot: dict[str, Any],
        error_code: str | None = None,
    ) -> None:
        safe_cfg = {
            k: v
            for k, v in config_snapshot.items()
            if not _SENSITIVE_META_RE.search(k)
        }
        ts = _iso_now()
        preview = _redact_preview(prompt[:200])
        if self.storage_mode == "jsonl":
            payload: dict[str, Any] = {
                "type": "kuro_run_summary",
                "runId": run_id,
                "sessionId": self.session_id,
                "status": status,
                "model": model,
                "provider": provider,
                "promptPreview": preview,
                "totalTurns": total_turns,
                "totalTokens": total_tokens,
                "durationMs": duration_ms,
                "config": safe_cfg,
                "timestamp": ts,
            }
            if error_code:
                payload["errorCode"] = error_code
            self._append_entry_jsonl(payload)
            return
        self._migrate_jsonl_if_needed()
        with self._sqlite_conn(init_schema=True) as conn:
            self._ensure_session_row(conn, timestamp=ts, model=model)
            conn.execute(
                "INSERT OR REPLACE INTO runs("
                "run_id, session_id, status, error_code, model, provider, "
                "prompt_preview, total_turns, total_tokens, duration_ms, config_json, timestamp"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    run_id,
                    self.session_id,
                    status,
                    error_code,
                    model,
                    provider,
                    preview,
                    total_turns,
                    total_tokens,
                    duration_ms,
                    json.dumps(safe_cfg, ensure_ascii=False, separators=(",", ":")),
                    ts,
                ),
            )
            conn.execute(
                "UPDATE sessions SET model = COALESCE(?, model), updated_at = ? WHERE session_id = ?",
                (model, ts, self.session_id),
            )
            conn.commit()

    def append_message(
        self,
        message: Message,
        *,
        usage: dict[str, int] | None = None,
        is_error: bool = False,
    ) -> None:
        entry_uuid = uuid.uuid4().hex
        parent_uuid = self._last_uuid
        self._last_uuid = entry_uuid
        ts = _iso_now()

        if message.role == "user":
            entry = {
                "type": "user",
                "uuid": entry_uuid,
                "parentUuid": parent_uuid,
                "userType": "external",
                "cwd": self.cwd,
                "timestamp": ts,
                "message": {"role": "user", "content": message.content},
                "kuro": message.to_api(),
            }
            if self.storage_mode == "jsonl":
                self._append_entry_jsonl(entry)
                return
            content_text = _extract_text(message.content)
            self._insert_message_sqlite(
                entry=entry,
                role="user",
                content_text=content_text,
                kuro_raw=message.to_api(),
                derived_name=_derive_session_name(content_text),
            )
            return

        if message.role == "assistant":
            blocks: list[dict[str, Any]] = []
            if isinstance(message.content, str) and message.content:
                blocks.append({"type": "text", "text": message.content})
            for call in message.tool_calls:
                fn = call.get("function") or {}
                blocks.append(
                    {
                        "type": "tool_use",
                        "id": str(call.get("id") or ""),
                        "name": _map_tool_name(str(fn.get("name") or "unknown")),
                        "input": _parse_tool_args(fn.get("arguments")),
                    }
                )
            msg_body: dict[str, Any] = {"role": "assistant", "content": blocks}
            mapped_usage: dict[str, int] | None = None
            if usage:
                mapped_usage = {
                    "input_tokens": usage.get("input_tokens", 0),
                    "output_tokens": usage.get("output_tokens", 0),
                    "cache_read_input_tokens": usage.get("cache_hit_tokens", 0),
                    "cache_creation_input_tokens": usage.get("cache_miss_tokens", 0),
                }
                msg_body["usage"] = mapped_usage
            entry = {
                "type": "assistant",
                "uuid": entry_uuid,
                "parentUuid": parent_uuid,
                "timestamp": ts,
                "message": msg_body,
                "kuro": message.to_api(),
            }
            if self.storage_mode == "jsonl":
                self._append_entry_jsonl(entry)
                return
            self._insert_message_sqlite(
                entry=entry,
                role="assistant",
                content_text=_extract_text(message.content),
                kuro_raw=message.to_api(),
                usage=mapped_usage,
            )
            return

        if message.role == "tool":
            entry = {
                "type": "user",
                "uuid": entry_uuid,
                "parentUuid": parent_uuid,
                "timestamp": ts,
                "message": {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": message.tool_call_id or "",
                            "content": message.content,
                            "is_error": is_error,
                        }
                    ],
                },
                "kuro": message.to_api(),
            }
            if self.storage_mode == "jsonl":
                self._append_entry_jsonl(entry)
                return
            self._insert_message_sqlite(
                entry=entry,
                role="tool",
                content_text=_extract_text(message.content),
                kuro_raw=message.to_api(),
                is_error=is_error,
            )

    def append_compact(
        self,
        *,
        before_tokens: int,
        after_tokens: int,
        summary: str,
        compacted_messages: list[Message],
    ) -> None:
        boundary_uuid = uuid.uuid4().hex
        logical_parent = self._last_uuid
        ts = _iso_now()
        boundary_entry = {
            "type": "system",
            "subtype": "compact_boundary",
            "uuid": boundary_uuid,
            "parentUuid": None,
            "logicalParentUuid": logical_parent,
            "timestamp": ts,
            "compactMetadata": {
                "preTokens": before_tokens,
                "postTokens": after_tokens,
            },
        }
        summary_uuid = uuid.uuid4().hex
        compacted_api = [m.to_api() for m in compacted_messages]
        summary_entry = {
            "type": "user",
            "isCompactSummary": True,
            "uuid": summary_uuid,
            "parentUuid": boundary_uuid,
            "timestamp": ts,
            "message": {"role": "user", "content": summary},
            "kuro_compacted": compacted_api,
        }
        self._last_uuid = summary_uuid
        if self.storage_mode == "jsonl":
            self._append_entry_jsonl(boundary_entry)
            self._append_entry_jsonl(summary_entry)
            return
        self._insert_message_sqlite(
            entry=boundary_entry,
            role="system",
            content_text="",
            subtype="compact_boundary",
            logical_parent_uuid=logical_parent,
        )
        self._insert_message_sqlite(
            entry=summary_entry,
            role="user",
            content_text=_extract_text(summary),
            kuro_compacted=compacted_api,
            is_compact_summary=True,
        )

    def load_messages(self) -> list[Message]:
        if self.storage_mode == "jsonl":
            return self._load_messages_jsonl()
        self._migrate_jsonl_if_needed()
        if not self.db_path.is_file():
            return []
        messages: list[Message] = []
        try:
            with self._sqlite_conn(init_schema=False) as conn:
                rows = conn.execute(
                    "SELECT is_compact_summary, kuro_json, kuro_compacted_json "
                    "FROM messages WHERE session_id = ? ORDER BY seq ASC",
                    (self.session_id,),
                ).fetchall()
            for row in rows:
                if row["is_compact_summary"] and row["kuro_compacted_json"]:
                    try:
                        comp = json.loads(row["kuro_compacted_json"])
                        if isinstance(comp, list):
                            messages = [
                                _message_from_api(item)
                                for item in comp
                                if isinstance(item, dict)
                            ]
                            continue
                    except ValueError:
                        continue
                if row["kuro_json"]:
                    try:
                        raw = json.loads(row["kuro_json"])
                        if isinstance(raw, dict) and raw.get("role"):
                            messages.append(_message_from_api(raw))
                    except ValueError:
                        continue
        except sqlite3.Error:
            return []
        return messages

    def _load_messages_jsonl(self) -> list[Message]:
        if not self.file_path.is_file():
            return []
        messages: list[Message] = []
        try:
            with self.file_path.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        entry = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(entry, dict):
                        continue
                    if entry.get("isCompactSummary") is True and isinstance(entry.get("kuro_compacted"), list):
                        messages = [
                            _message_from_api(item)
                            for item in entry["kuro_compacted"]
                            if isinstance(item, dict)
                        ]
                        continue
                    raw = entry.get("kuro")
                    if isinstance(raw, dict) and raw.get("role"):
                        messages.append(_message_from_api(raw))
        except OSError:
            return []
        return messages

    def search_messages(self, query: str, *, limit: int = 20) -> list[dict[str, Any]]:
        if self.storage_mode == "sqlite":
            hits = search_sessions_sqlite(query, project_cwd=self.cwd, limit=limit)
            return [h for h in hits if h["sessionId"] == self.session_id]
        needle = (query or "").strip().lower()
        if not needle:
            return []
        results: list[dict[str, Any]] = []
        for msg in self._load_messages_jsonl():
            text = _extract_text(msg.content)
            if needle in text.lower():
                results.append(
                    {
                        "sessionId": self.session_id,
                        "name": None,
                        "projectPath": self.cwd,
                        "role": msg.role,
                        "timestamp": _iso_now(),
                        "snippet": text[:160],
                    }
                )
                if len(results) >= limit:
                    break
        return results


def _message_from_api(raw: dict[str, Any]) -> Message:
    return Message.from_api(raw)
