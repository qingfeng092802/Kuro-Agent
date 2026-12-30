import { Router, type Router as RouterType } from "express";
import { SkillService } from "../services/skillService.js";
import {
  requireProjectInRegisteredRoot,
  optionalProjectInRegisteredRoot,
} from "../services/projectRoots.js";
import { sanitizeError } from "../utils/sanitize.js";

const router: RouterType = Router();
const service = new SkillService();

router.get("/", async (req, res) => {
  const project = optionalProjectInRegisteredRoot(req.query.project) ?? "";
  const skills = await service.listSkills(project);
  res.json(skills);
});

router.post("/generate", async (req, res) => {
  const { description, model } = req.body;
  if (!description || typeof description !== "string") {
    return res.status(400).json({ error: { code: "INVALID_INPUT", message: "description is required" } });
  }
  try {
    const result = await service.generateSkill(description, model);
    res.json(result);
  } catch (err) {
    const msg = sanitizeError(err instanceof Error ? err.message : String(err));
    const isAbort = msg.includes("abort") || (err as Error)?.name === "AbortError";
    res.status(isAbort ? 408 : 500).json({
      error: { code: isAbort ? "TIMEOUT" : "PROCESS_ERROR", message: msg },
    });
  }
});

router.get("/:scope/:name", async (req, res) => {
  const scope = req.params.scope as "project" | "user";
  const project =
    scope === "user"
      ? (optionalProjectInRegisteredRoot(req.query.project) ?? "")
      : requireProjectInRegisteredRoot(req.query.project);
  const skill = await service.getSkill(scope, req.params.name, project);
  if (!skill) {
    return res.status(404).json({ error: { code: "FILE_NOT_FOUND", message: "Skill not found" } });
  }
  res.json(skill);
});

router.post("/", async (req, res) => {
  const { scope, name, frontmatter, content } = req.body;
  const project =
    scope === "user"
      ? (optionalProjectInRegisteredRoot(req.query.project) ?? "")
      : requireProjectInRegisteredRoot(req.query.project);
  try {
    const skillPath = await service.saveSkill(scope, name, frontmatter, content, project);
    res.json({ success: true, path: skillPath });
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
    await service.saveSkill(scope, req.params.name, frontmatter, content, project);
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
  const ok = await service.deleteSkill(scope, req.params.name, project);
  res.json({ success: ok });
});

export default router;
