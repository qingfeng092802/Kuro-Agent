import { Router, type Router as RouterType } from "express";
import multer from "multer";
import { extname } from "path";
import { saveFile, deleteFile } from "../services/attachmentService.js";
import { isInRegisteredRoot } from "../services/projectRoots.js";
import { sanitizeError } from "../utils/sanitize.js";

const router: RouterType = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
});

// 后端审查⑤：附件扩展名白名单 —— 拒绝可执行/脚本类载荷
const ALLOWED_ATTACH_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp",
  ".pdf", ".txt", ".md", ".json", ".csv", ".log", ".yaml", ".yml",
  ".ts", ".tsx", ".js", ".jsx", ".py", ".css", ".html", ".toml",
]);

// POST /api/attachments/upload?project=...
// P0-1c（复验补漏）：project 必须是「已注册项目根」—— 任意目录写入关闭
router.post("/upload", (req, res, next) => {
  // 后端审查⑤：MulterError（超限等）单独映射 413/400，不再落 500
  upload.single("file")(req, res, (err: unknown) => {
    if (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (err instanceof multer.MulterError || code === "LIMIT_FILE_SIZE") {
        res.status(413).json({ code: "PAYLOAD_TOO_LARGE", message: "附件超过 10MB 上限" });
      } else {
        res.status(400).json({ code: "UPLOAD_FAILED", message: sanitizeError(String(err)) });
      }
      return;
    }
    next();
  });
}, async (req, res) => {
  const project = req.query.project as string;
  if (!project) {
    res.status(400).json({ message: "Missing project query parameter" });
    return;
  }
  if (!isInRegisteredRoot(project)) {
    res.status(403).json({ code: "PATH_NOT_REGISTERED", message: "项目未在服务端注册（请先在界面打开该项目）" });
    return;
  }
  if (!req.file) {
    res.status(400).json({ message: "No file uploaded" });
    return;
  }
  try {
    // Use originalName from form field (UTF-8 safe) over multer's originalname
    const originalName = (req.body?.originalName as string) || req.file.originalname;
    const ext = (
      extname(originalName) ||
      extname(req.file.originalname) ||
      ""
    ).toLowerCase();
    if (!ALLOWED_ATTACH_EXT.has(ext)) {
      res.status(415).json({ code: "UNSUPPORTED_TYPE", message: `不支持的附件类型: ${ext || "(无扩展名)"}` });
      return;
    }
    const meta = await saveFile(req.file, project, originalName);
    res.json(meta);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : sanitizeError(String(err));
    res.status(500).json({ message });
  }
});

// DELETE /api/attachments/:id?project=...
router.delete("/:id", async (req, res) => {
  const project = req.query.project as string;
  if (!project) {
    res.status(400).json({ message: "Missing project query parameter" });
    return;
  }
  if (!isInRegisteredRoot(project)) {
    res.status(403).json({ code: "PATH_NOT_REGISTERED", message: "项目未在服务端注册" });
    return;
  }
  try {
    await deleteFile(req.params.id, project);
    res.json({ success: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : sanitizeError(String(err));
    res.status(500).json({ message });
  }
});

export default router;
