import { Router, type Router as RouterType } from "express";
import { SessionManager } from "../services/sessionManager.js";
import { getAgent } from "../services/agentRegistry.js";
import { assertSafeSessionId } from "../services/sessionGuard.js";
import type { RewindRequest, RewindResult } from "../types/api.js";

const router: RouterType = Router();
const manager = new SessionManager();

/** P1：路径参数统一过 sessionGuard（sessionManager 内部还有第二道） */
const guard = (req: { params: { id: string } }) => assertSafeSessionId(req.params.id);

/** P1：分页参数限幅（负数/NaN/1e9 一律钳制） */
const clampPaging = (q: Record<string, unknown>) => ({
  offset: clamp(Number(q.offset), 0, 1_000_000, 0),
  limit: clamp(Number(q.limit), 1, 200, 50),
});
function clamp(n: number, min: number, max: number, dflt: number): number {
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** P0-1a：统一错误出口 —— 绝对路径不再回显 */
const fail = (res: { status(c: number): { json(b: unknown): void } }, err: unknown) => {
  const status =
    typeof (err as { statusCode?: number }).statusCode === "number"
      ? (err as { statusCode: number }).statusCode
      : 500;
  const exposed = Boolean((err as { exposed?: boolean }).exposed);
  res.status(status).json({
    code: (err as { code?: string }).code ?? "SESSION_ERROR",
    error: exposed ? (err as Error).message : "Session operation failed",
  });
};

router.get("/", async (req, res) => {
  // Pass projectPath to filter by project, or undefined to return all sessions
  const project = (req.query.project as string) || undefined;
  const sessions = await manager.listSessions(project);
  res.json({ sessions });
});

// GET /api/sessions/search — FTS5 full-text search (falls back to JSONL scan under KURO_STORAGE=jsonl)
router.get("/search", async (req, res) => {
  try {
    const q = String(req.query.q ?? "");
    const project = (req.query.project as string) || undefined;
    const limit = clamp(Number(req.query.limit), 1, 100, 20);
    const hits = await manager.searchSessions(q, project, limit);
    res.json({ hits });
  } catch (err) {
    fail(res, err);
  }
});

// GET /api/sessions/:id/messages — load historical messages for display
// Query params: offset (skip last N), limit (page size, default 50)
router.get("/:id/messages", async (req, res) => {
  try {
    guard(req);
    const { offset, limit } = clampPaging(req.query);
    const messages = await manager.getSessionMessages(req.params.id, { offset, limit });
    // Extract total count tagged on first returned message (populated for every non-empty page).
    const total = (messages[0] as { total?: number })?.total ?? (offset > 0 ? offset + messages.length : messages.length);
    res.json({ messages, total });
  } catch (err) {
    fail(res, err);
  }
});

// GET /api/sessions/:id/checkpoints — list file-history-snapshot entries
router.get("/:id/checkpoints", async (req, res) => {
  try {
    guard(req);
    const result = await manager.getSessionCheckpoints(req.params.id);
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

// POST /api/sessions/:id/rollback — restore files from a checkpoint snapshot
router.post("/:id/rollback", async (req, res) => {
  try {
    guard(req);
    const { messageId } = req.body as { messageId?: string };
    if (!messageId) {
      return res.status(400).json({ success: false, fileResults: [], error: "messageId is required" });
    }
    const result = await manager.rollbackToCheckpoint(req.params.id, messageId);
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

// POST /api/sessions/:id/rewind — SDK rewindFiles (preferred) or fallback to manual rollback
router.post("/:id/rewind", async (req, res) => {
  try {
    guard(req);
    const { messageUuid, dryRun } = req.body as RewindRequest;
    if (!messageUuid) {
      return res.status(400).json({ canRewind: false, error: "messageUuid is required", method: "sdk" } satisfies RewindResult);
    }

    // 尝试 SDK rewindFiles（需要活跃的 stream）
    // 本工程已摘除 Agent SDK，registry 恒为空 → 直接落 file-history 手动回滚分支。
    const service = getAgent(req.params.id);
    if (service && service.isRunning(req.params.id)) {
      const sdkResult = await service.rewindFiles(req.params.id, messageUuid, dryRun);
      return res.json({ ...sdkResult, method: "sdk" } satisfies RewindResult);
    }

    // Fallback: 手动 file-history 回滚（session 已结束时）
    if (dryRun) {
      // dryRun fallback: 只返回 checkpoint 中的文件列表
      const cpResult = await manager.getSessionCheckpoints(req.params.id);
      const cp = cpResult.checkpoints.find((c) => c.messageId === messageUuid);
      if (!cp) {
        return res.json({ canRewind: false, error: "Checkpoint not found", method: "fallback" } satisfies RewindResult);
      }
      return res.json({
        canRewind: true,
        filesChanged: cp.changedFiles.map((f) => f.path),
        method: "fallback",
      } satisfies RewindResult);
    }

    const rollbackResult = await manager.rollbackToCheckpoint(req.params.id, messageUuid);
    const filesChanged = rollbackResult.fileResults
      .filter((f) => f.action !== "skipped")
      .map((f) => f.path);
    return res.json({
      canRewind: rollbackResult.success,
      error: rollbackResult.error,
      filesChanged,
      method: "fallback",
    } satisfies RewindResult);
  } catch (err) {
    fail(res, err);
  }
});

// PATCH /api/sessions/:id — rename a session
router.patch("/:id", async (req, res) => {
  try {
    guard(req);
    const { name } = req.body as { name?: string };
    if (!name) return res.status(400).json({ error: "name is required" });
    const ok = await manager.renameSession(req.params.id, name);
    res.json({ success: ok });
  } catch (err) {
    fail(res, err);
  }
});

router.delete("/:id", async (req, res) => {
  try {
    guard(req);
    const ok = await manager.deleteSession(req.params.id);
    res.json({ success: ok });
  } catch (err) {
    fail(res, err);
  }
});

export default router;
