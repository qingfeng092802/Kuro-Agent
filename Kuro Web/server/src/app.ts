import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import apiRouter from "./routes/index.js";
import { logger } from "./utils/logger.js";

const app: Express = express();

/**
 * P0-1a：网络边界加固
 * 1. CORS 白名单（不再 `cors()` 全开）
 * 2. body 显式上限
 * 3. 写操作同源校验（防御 <img src> 一类无 CORS 请求的 CSRF）
 * 4. 统一错误出口（不向客户端泄露绝对路径/堆栈）
 */

const ALLOWED_ORIGINS = new Set<string>([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
  ...(process.env.KURO_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
]);

const isAllowedOrigin = (origin: string | undefined): boolean =>
  !origin || ALLOWED_ORIGINS.has(origin);

app.use(cors({
  origin(origin, cb) {
    // 非浏览器工具（curl 等）无 Origin —— 放行；跨域来源不给 CORS 头（浏览器侧读不到响应）
    cb(null, isAllowedOrigin(origin));
  },
}));

app.use(express.json({ limit: "1mb" }));

// QA 三期二步（安全防线）：全局 nosniff —— 禁止浏览器对响应做 MIME 嗅探，
// 防止 JSON/文本响应被误判为 HTML/SVG 后执行内嵌脚本
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});

// P0-1a：变更类请求必须携带白名单 Origin（防御跨站 CSRF 写操作）
app.use((req: Request, res: Response, next: NextFunction) => {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    if (!isAllowedOrigin(req.headers.origin)) {
      return res.status(403).json({ code: "FORBIDDEN_ORIGIN", error: "Cross-origin write rejected" });
    }
  }
  next();
});

// Request logger —— 只记 path，不落 query（可能携带 token/密钥）
app.use((req, _res, next) => {
  logger.info(`[http] ${req.method} ${req.path}`);
  next();
});

app.use("/api", apiRouter);

// 404
app.use((_req: Request, res: Response) => {
  res.status(404).json({ code: "NOT_FOUND", error: "Not found" });
});

// P0-1a：统一错误出口 —— 绝对路径/内部细节只进服务端日志
app.use((err: Error & { statusCode?: number; code?: string; exposed?: boolean }, _req: Request, res: Response, _next: NextFunction) => {
  const status = typeof err.statusCode === "number" ? err.statusCode : 500;
  logger.error(`[api-error] ${err.code ?? "INTERNAL"}: ${err.message}`);
  res.status(status).json({
    code: err.exposed ? (err.code ?? "ERROR") : "INTERNAL_ERROR",
    error: err.exposed ? err.message : "Internal error",
  });
});

export default app;
