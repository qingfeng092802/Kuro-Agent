-- Shared SQLite schema for Kuro Python core (sqlite3) and Node BFF (node:sqlite).
-- Keep this file as the single source of truth; both runtimes execute it idempotently.

CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    project_hash TEXT NOT NULL,
    cwd TEXT NOT NULL,
    name TEXT,
    summary TEXT,
    model TEXT,
    git_branch TEXT,
    parent_session_id TEXT,
    is_plan_execution INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    last_uuid TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_sessions_project_updated
    ON sessions(project_hash, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    uuid TEXT,
    parent_uuid TEXT,
    logical_parent_uuid TEXT,
    entry_type TEXT NOT NULL,
    subtype TEXT,
    role TEXT NOT NULL,
    is_compact_summary INTEGER NOT NULL DEFAULT 0,
    is_error INTEGER NOT NULL DEFAULT 0,
    content_text TEXT NOT NULL DEFAULT '',
    display_json TEXT NOT NULL,
    kuro_json TEXT,
    kuro_compacted_json TEXT,
    usage_json TEXT,
    timestamp TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_session_seq
    ON messages(session_id, seq);

CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    error_code TEXT,
    model TEXT,
    provider TEXT,
    prompt_preview TEXT,
    total_turns INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    config_json TEXT NOT NULL DEFAULT '{}',
    timestamp TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    session_id UNINDEXED,
    content_text,
    content='messages',
    content_rowid='id',
    tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, session_id, content_text)
    VALUES (new.id, new.session_id, new.content_text);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, session_id, content_text)
    VALUES ('delete', old.id, old.session_id, old.content_text);
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, session_id, content_text)
    VALUES ('delete', old.id, old.session_id, old.content_text);
    INSERT INTO messages_fts(rowid, session_id, content_text)
    VALUES (new.id, new.session_id, new.content_text);
END;
