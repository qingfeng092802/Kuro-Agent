import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { DatabaseSync } from "node:sqlite";
import type { SessionInfo } from "../types/api.js";
import { logger } from "../utils/logger.js";

export type StorageMode = "sqlite" | "jsonl";

export interface SessionSearchHit {
  sessionId: string;
  name: string | null;
  projectPath: string | null;
  role: string;
  timestamp: string;
  snippet: string;
}

export function getStorageMode(): StorageMode {
  return process.env.KURO_STORAGE?.trim().toLowerCase() === "jsonl"
    ? "jsonl"
    : "sqlite";
}

export function getSessionsDbPath(): string {
  const kuroHome = (process.env.KURO_HOME || "").trim() || os.homedir();
  return path.join(kuroHome, ".kuro", "sessions", "kuro_sessions.db");
}

let cachedSchemaSql: string | null = null;
function loadSchemaSql(): string {
  if (cachedSchemaSql !== null) return cachedSchemaSql;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../../kuro/src/kuro/sessions_schema.sql"),
    path.resolve(here, "../../../../../kuro/src/kuro/sessions_schema.sql"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      cachedSchemaSql = fs.readFileSync(candidate, "utf-8");
      return cachedSchemaSql;
    }
  }
  throw new Error(`Shared SQLite schema not found: ${candidates.join(", ")}`);
}

let cachedDb: DatabaseSync | null = null;
let cachedDbPath: string | null = null;

export function closeSessionSqlite(): void {
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {
      /* ignore close errors */
    }
    cachedDb = null;
    cachedDbPath = null;
  }
}

function getDb(createIfMissing: boolean): DatabaseSync | null {
  const dbPath = getSessionsDbPath();
  if (cachedDb && cachedDbPath === dbPath && fs.existsSync(dbPath)) {
    return cachedDb;
  }
  closeSessionSqlite();
  if (!createIfMissing && !fs.existsSync(dbPath)) {
    return null;
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(loadSchemaSql());
  cachedDb = db;
  cachedDbPath = dbPath;
  return db;
}

function escapeLike(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export function listSqliteSessions(projectHashLower?: string): SessionInfo[] {
  try {
    const db = getDb(false);
    if (!db) return [];
    const sql = projectHashLower
      ? `SELECT session_id, cwd, name, summary, model, git_branch, parent_session_id,
                is_plan_execution, message_count, created_at, updated_at
         FROM sessions
         WHERE LOWER(project_hash) = ?
         ORDER BY updated_at DESC`
      : `SELECT session_id, cwd, name, summary, model, git_branch, parent_session_id,
                is_plan_execution, message_count, created_at, updated_at
         FROM sessions
         ORDER BY updated_at DESC`;
    const rows = (projectHashLower
      ? db.prepare(sql).all(projectHashLower)
      : db.prepare(sql).all()) as Record<string, unknown>[];

    return rows.map((row) => {
      const cwd = typeof row.cwd === "string" ? row.cwd : null;
      return {
        id: String(row.session_id),
        name: typeof row.name === "string" ? row.name : null,
        model: typeof row.model === "string" ? row.model : null,
        projectPath: cwd,
        projectPathValid: cwd ? fs.existsSync(cwd) : false,
        messageCount: Number(row.message_count ?? 0),
        createdAt: String(row.created_at ?? ""),
        updatedAt: String(row.updated_at ?? ""),
        isActive: false,
        summary: typeof row.summary === "string" ? row.summary : null,
        gitBranch: typeof row.git_branch === "string" ? row.git_branch : null,
        parentSessionId: typeof row.parent_session_id === "string" ? row.parent_session_id : null,
        isPlanExecution: Boolean(row.is_plan_execution),
      };
    });
  } catch (err) {
    logger.warn(`[sessionSqlite] listSqliteSessions failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

export function getSqliteSessionDisplayLines(sessionId: string): string[] | null {
  try {
    const db = getDb(false);
    if (!db) return null;
    const exists = db
      .prepare("SELECT 1 AS ok FROM sessions WHERE session_id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!exists) return null;
    const rows = db
      .prepare("SELECT display_json FROM messages WHERE session_id = ? ORDER BY seq ASC")
      .all(sessionId) as Record<string, unknown>[];
    return rows
      .map((r) => (typeof r.display_json === "string" ? r.display_json : ""))
      .filter(Boolean);
  } catch (err) {
    logger.warn(`[sessionSqlite] getSqliteSessionDisplayLines failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export function renameSqliteSession(sessionId: string, name: string): boolean {
  try {
    const db = getDb(false);
    if (!db) return false;
    const res = db
      .prepare("UPDATE sessions SET summary = ?, updated_at = ? WHERE session_id = ?")
      .run(name, new Date().toISOString(), sessionId);
    return Number(res.changes) > 0;
  } catch (err) {
    logger.warn(`[sessionSqlite] renameSqliteSession failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export function deleteSqliteSession(sessionId: string): boolean {
  try {
    const db = getDb(false);
    if (!db) return false;
    const res = db
      .prepare("DELETE FROM sessions WHERE session_id = ?")
      .run(sessionId);
    return Number(res.changes) > 0;
  } catch (err) {
    logger.warn(`[sessionSqlite] deleteSqliteSession failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export function searchSqliteSessions(
  query: string,
  projectHashLower?: string,
  limit = 20,
): SessionSearchHit[] {
  const trimmed = (query || "").trim();
  if (!trimmed) return [];
  try {
    const db = getDb(false);
    if (!db) return [];
    const cap = Math.max(1, Math.min(100, Math.round(limit)));
    const params: (string | number)[] = [];
    const whereProject = projectHashLower ? " AND LOWER(s.project_hash) = ?" : "";
    let sql: string;
    if (trimmed.length >= 3) {
      const ftsQuery = `"${trimmed.replace(/"/g, '""')}"`;
      params.push(ftsQuery);
      if (projectHashLower) params.push(projectHashLower);
      params.push(cap);
      sql = `
        SELECT m.session_id, s.name, s.cwd, m.role, m.timestamp,
               snippet(messages_fts, 1, '', '', '…', 32) AS snippet
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.rowid
        JOIN sessions s ON s.session_id = m.session_id
        WHERE messages_fts MATCH ?${whereProject}
        ORDER BY m.id DESC
        LIMIT ?
      `;
    } else {
      params.push(`%${escapeLike(trimmed)}%`);
      if (projectHashLower) params.push(projectHashLower);
      params.push(cap);
      sql = `
        SELECT m.session_id, s.name, s.cwd, m.role, m.timestamp,
               substr(m.content_text, 1, 160) AS snippet
        FROM messages m
        JOIN sessions s ON s.session_id = m.session_id
        WHERE m.content_text LIKE ? ESCAPE '\\'${whereProject}
        ORDER BY m.id DESC
        LIMIT ?
      `;
    }
    const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      name: typeof row.name === "string" ? row.name : null,
      projectPath: typeof row.cwd === "string" ? row.cwd : null,
      role: String(row.role ?? ""),
      timestamp: String(row.timestamp ?? ""),
      snippet: String(row.snippet ?? ""),
    }));
  } catch (err) {
    logger.warn(`[sessionSqlite] searchSqliteSessions failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}
