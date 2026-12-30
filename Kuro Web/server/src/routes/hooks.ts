import { Router, type Router as RouterType } from "express";
import { listHooks, saveHooks } from "../services/hooksService.js";
import {
  requireProjectInRegisteredRoot,
  optionalProjectInRegisteredRoot,
} from "../services/projectRoots.js";
import { sanitizeError } from "../utils/sanitize.js";

const router: RouterType = Router();

type HooksScope = "user" | "project" | "project-local";
const VALID_SCOPES = new Set(["user", "project", "project-local"]);

function parseScope(raw?: string): HooksScope {
  if (raw && VALID_SCOPES.has(raw)) return raw as HooksScope;
  return "user";
}

router.get("/", async (req, res) => {
  const scope = parseScope(req.query.scope as string);
  const project =
    scope === "user"
      ? optionalProjectInRegisteredRoot(req.query.project)
      : requireProjectInRegisteredRoot(req.query.project);
  try {
    const hooks = await listHooks(scope, project);
    res.json({ hooks });
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode || 500;
    res.status(status).json({ error: { code: (err as { code?: string }).code || "HOOKS_READ_ERROR", message: sanitizeError(String(err)) } });
  }
});

router.put("/", async (req, res) => {
  const scope = parseScope(req.query.scope as string);
  const project =
    scope === "user"
      ? optionalProjectInRegisteredRoot(req.query.project)
      : requireProjectInRegisteredRoot(req.query.project);
  try {
    await saveHooks(req.body.hooks || {}, scope, project);
    res.json({ success: true });
  } catch (err) {
    // 后端审查④：校验类错误（400/409）原样回传状态码
    const status = (err as { statusCode?: number }).statusCode || 500;
    res.status(status).json({ error: { code: (err as { code?: string }).code || "HOOKS_WRITE_ERROR", message: sanitizeError(String(err instanceof Error ? err.message : err)) } });
  }
});

export default router;
