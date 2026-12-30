import { Router, type Router as RouterType } from "express";
import { AgentService } from "../services/agentService.js";
import {
  requireProjectInRegisteredRoot,
  optionalProjectInRegisteredRoot,
} from "../services/projectRoots.js";
import { sanitizeError } from "../utils/sanitize.js";

const router: RouterType = Router();
const service = new AgentService();

router.get("/", async (req, res) => {
  const project = optionalProjectInRegisteredRoot(req.query.project) ?? "";
  const agents = await service.listAgents(project);
  res.json(agents);
});

router.get("/:scope/:name", async (req, res) => {
  const scope = req.params.scope as "project" | "user";
  const project =
    scope === "user"
      ? (optionalProjectInRegisteredRoot(req.query.project) ?? "")
      : requireProjectInRegisteredRoot(req.query.project);
  const agent = await service.getAgent(scope, req.params.name, project);
  if (!agent) {
    return res.status(404).json({ error: { code: "AGENT_NOT_FOUND", message: "Agent not found" } });
  }
  res.json(agent);
});

router.post("/", async (req, res) => {
  const { scope, name, frontmatter, content } = req.body;
  const project =
    scope === "user"
      ? (optionalProjectInRegisteredRoot(req.query.project) ?? "")
      : requireProjectInRegisteredRoot(req.query.project);
  try {
    const agentPath = await service.saveAgent(scope, name, frontmatter, content, project);
    res.json({ success: true, path: agentPath });
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode || 500;
    res.status(status).json({ error: { code: (err as { code?: string }).code || "PROCESS_ERROR", message: sanitizeError(String(err)) } });
  }
});

router.put("/:scope/:name", async (req, res) => {
  const scope = req.params.scope as "project" | "user";
  const project =
    scope === "user"
      ? (optionalProjectInRegisteredRoot(req.query.project) ?? "")
      : requireProjectInRegisteredRoot(req.query.project);
  const { frontmatter, content } = req.body;
  try {
    await service.saveAgent(scope, req.params.name, frontmatter, content, project);
    res.json({ success: true });
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode || 500;
    res.status(status).json({ error: { code: (err as { code?: string }).code || "PROCESS_ERROR", message: sanitizeError(String(err)) } });
  }
});

router.delete("/:scope/:name", async (req, res) => {
  const scope = req.params.scope as "project" | "user";
  const project =
    scope === "user"
      ? (optionalProjectInRegisteredRoot(req.query.project) ?? "")
      : requireProjectInRegisteredRoot(req.query.project);
  const ok = await service.deleteAgent(scope, req.params.name, project);
  res.json({ success: ok });
});

export default router;
