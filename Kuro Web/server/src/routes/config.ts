import { Router, type Router as RouterType } from "express";
import { ConfigService } from "../services/configService.js";
import { sanitizeError } from "../utils/sanitize.js";

const router: RouterType = Router();
const service = new ConfigService();

router.get("/", async (_req, res) => {
  const config = await service.getConfig();
  res.json(config);
});

router.patch("/", async (req, res) => {
  try {
    // 后端审查⑤：body 必须是对象（此前任意 JSON 直入 settings.json）
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      res.status(400).json({ code: "INVALID_CONFIG", error: { code: "INVALID_CONFIG", message: "body 必须为对象" } });
      return;
    }
    await service.updateConfig(req.body);
    res.json({ success: true });
  } catch (err) {
    // 后端审查④：校验类错误（400/409）原样回传状态码，不再统一 500
    const status = (err as { statusCode?: number }).statusCode || 500;
    res.status(status).json({
      code: (err as { code?: string }).code || "CONFIG_WRITE_ERROR",
      error: {
        code: (err as { code?: string }).code || "CONFIG_WRITE_ERROR",
        message: sanitizeError(String(err instanceof Error ? err.message : err)),
      },
    });
  }
});

export default router;
