import { Router, type Router as RouterType } from "express";
import { WorkflowService } from "../services/workflowService.js";
import { requireProjectInRegisteredRoot } from "../services/projectRoots.js";
import { sanitizeError } from "../utils/sanitize.js";

const router: RouterType = Router();
const service = new WorkflowService();

router.get("/", async (req, res) => {
  const project = requireProjectInRegisteredRoot(req.query.project);
  const workflows = await service.listWorkflows(project);
  res.json({ workflows });
});

router.get("/:id", async (req, res) => {
  const project = requireProjectInRegisteredRoot(req.query.project);
  const workflow = await service.getWorkflow(project, req.params.id);
  if (!workflow) {
    return res.status(404).json({ error: { code: "FILE_NOT_FOUND", message: "Workflow not found" } });
  }
  res.json(workflow);
});

router.post("/", async (req, res) => {
  const project = requireProjectInRegisteredRoot(req.query.project);
  try {
    const id = await service.saveWorkflow(project, req.body);
    res.json({ id });
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode || 500;
    res.status(status).json({ error: { code: (err as { code?: string }).code || "PROCESS_ERROR", message: sanitizeError(String(err)) } });
  }
});

router.delete("/:id", async (req, res) => {
  const project = requireProjectInRegisteredRoot(req.query.project);
  const ok = await service.deleteWorkflow(project, req.params.id);
  res.json({ success: ok });
});

export default router;
