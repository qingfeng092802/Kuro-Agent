import { Router, type Router as RouterType } from "express";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { FileService } from "../services/fileService.js";
import { isSubPath, isInsideRootReal, assertInsideRoot } from "../utils/pathUtils.js";
import { registerRoot, assertInRegisteredRoot, assertAllowedProjectRoot, requireProjectInRegisteredRoot } from "../services/projectRoots.js";

const router: RouterType = Router();
const service = new FileService();

/** P0-1c：变更操作必须携带 projectRoot，且目标（含符号链接解析）必须落在其内 */
function assertInsideProjectRoot(projectRoot: string | undefined, ...targets: (string | undefined)[]): string {
  if (!projectRoot) {
    const err = new Error("projectRoot is required for this operation") as Error & { statusCode?: number; code?: string; exposed?: boolean };
    err.statusCode = 400;
    err.code = "PROJECT_ROOT_REQUIRED";
    err.exposed = true;
    throw err;
  }
  const root = path.resolve(projectRoot);
  for (const t of targets) {
    if (!t) continue;
    if (!isSubPath(root, path.resolve(t)) || !isInsideRootReal(root, t)) {
      const err = new Error("Path is outside the project root") as Error & { statusCode?: number; code?: string; exposed?: boolean };
      err.statusCode = 403;
      err.code = "PATH_OUTSIDE_ROOT";
      err.exposed = true;
      throw err;
    }
  }
  return root;
}

const clampInt = (raw: unknown, min: number, max: number, dflt: number): number => {
  const n = Number(raw);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
};

// GET /api/files/tree?path=/project&depth=3
router.get("/tree", async (req, res) => {
  const rootPath = (req.query.path as string) || process.cwd();
  const depth = clampInt(req.query.depth, 1, 8, 3);
  // 后端审查⑤：exclude 只做增量追加 —— 置空不再解除 node_modules/.git
  // 等默认排除（巨型树 JSON 一次性返回的口子）
  const userExclude = req.query.exclude
    ? (req.query.exclude as string).split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  try {
    // P0-1c（复验补漏）：禁止盘符根/主目录注册，且只在读取成功后登记
    assertAllowedProjectRoot(rootPath);
    const tree = await service.getTree(rootPath, depth, userExclude);
    registerRoot(rootPath);
    res.json(tree);
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode) {
      return res.status((err as { statusCode: number }).statusCode).json({ code: (err as { code?: string }).code, error: (err as Error).message });
    }
    res.status(404).json({ code: "FILE_NOT_FOUND", error: "Project path not found" });
  }
});

// GET /api/files/content?path=/project/src/app.js
router.get("/content", async (req, res) => {
  const filePath = req.query.path as string;
  if (!filePath) {
    return res.status(400).json({ code: "INVALID_REQUEST", error: "path required" });
  }

  try {
    // P0-1c（复验补漏）：目标必须在某个已注册项目根之内 —— 任意文件读关闭
    assertInRegisteredRoot(filePath);
    // QA 三期二步（安全防线）：SVG 可能内嵌脚本 —— 强制下载不内联渲染
    if (/\.svg$/i.test(filePath)) {
      res.setHeader("Content-Disposition", "attachment");
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    const data = await service.getFileContent(filePath);
    res.json(data);
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode) {
      return res.status((err as { statusCode: number }).statusCode).json({ code: (err as { code?: string }).code, error: (err as Error).message });
    }
    res.status(404).json({ code: "FILE_NOT_FOUND", error: "File not found" });
  }
});

// GET /api/files/browse?path=<absolutePath>
// Returns immediate children (dirs first) of the given path.
// Without path, returns logical root entries (drives on Windows, / on Unix).
// 说明：本机单用户工具的「文件夹选择器」功能，只列目录不读内容；
//       网络边界由回环绑定 + Origin 校验承担。
router.get("/browse", async (req, res) => {
  const reqPath = req.query.path as string | undefined;

  try {
    if (!reqPath) {
      // ── Logical root: platform-specific "top-level" locations ──
      const entries: { name: string; type: "dir"; path: string }[] = [];

      if (process.platform === "win32") {
        // Enumerate existing Windows drives (C–Z)
        const driveLetters = "CDEFGHIJKLMNOPQRSTUVWXYZ".split("");
        for (const letter of driveLetters) {
          const drivePath = `${letter}:\\`;
          const exists = await fs.access(drivePath).then(() => true).catch(() => false);
          if (exists) entries.push({ name: `${letter}:`, type: "dir", path: drivePath });
        }
        // Also expose home dir as a convenient shortcut
        const home = os.homedir();
        entries.push({ name: `🏠 主目录 (${path.basename(home)})`, type: "dir", path: home });
      } else {
        // Mac/Linux: expose home + /
        entries.push({ name: "🏠 主目录", type: "dir", path: os.homedir() });
        entries.push({ name: "/ (根目录)", type: "dir", path: "/" });
      }

      return res.json({ path: null, parent: null, entries });
    }

    // ── Directory listing ──
    const normalized = path.normalize(reqPath);
    const stat = await fs.stat(normalized);
    if (!stat.isDirectory()) {
      return res.status(400).json({ code: "INVALID_REQUEST", error: "指定路径不是目录" });
    }

    const names = await fs.readdir(normalized);
    const namesLimited = names.slice(0, 2000); // P1：单目录条目上限
    const rawEntries = await Promise.all(
      namesLimited.map(async (name) => {
        const fullPath = path.join(normalized, name);
        const s = await fs.stat(fullPath).catch(() => null);
        if (!s) return null;
        return { name, type: s.isDirectory() ? ("dir" as const) : ("file" as const), path: fullPath };
      })
    );

    // Dirs first, then files; both sorted alphabetically (case-insensitive)
    const entries = rawEntries
      .filter((e): e is NonNullable<typeof e> => e !== null)
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      });

    // Compute parent path (null if already at drive root or /)
    const parent = (() => {
      const p = path.dirname(normalized);
      return p === normalized ? null : p; // dirname of root == root
    })();

    return res.json({ path: normalized, parent, entries });
  } catch (err) {
    res.status(500).json({ code: "BROWSE_FAILED", error: "Browse failed" });
  }
});

// POST /api/files/mkdir  body: { path: string, projectRoot }
router.post("/mkdir", async (req, res) => {
  const folderPath = req.body?.path as string | undefined;
  const projectRoot = req.body?.projectRoot as string | undefined;
  if (!folderPath) {
    return res.status(400).json({ code: "INVALID_REQUEST", error: "path is required" });
  }

  try {
    const normalized = path.normalize(folderPath);
    assertInsideProjectRoot(projectRoot, normalized);
    await fs.mkdir(normalized, { recursive: true });
    return res.json({ path: normalized });
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode) {
      return res.status((err as { statusCode: number }).statusCode).json({ code: (err as { code?: string }).code, error: (err as Error).message });
    }
    res.status(500).json({ code: "MKDIR_FAILED", error: "Create folder failed" });
  }
});

// POST /api/files/create  body: { filePath: string, content?, projectRoot }
router.post("/create", async (req, res) => {
  const filePath = req.body?.filePath as string | undefined;
  const content = (req.body?.content as string) ?? "";
  const projectRoot = req.body?.projectRoot as string | undefined;
  if (!filePath) {
    return res.status(400).json({ code: "INVALID_REQUEST", error: "filePath is required" });
  }
  try {
    const normalized = path.normalize(filePath);
    assertInsideProjectRoot(projectRoot, normalized);
    // Ensure parent directory exists
    await fs.mkdir(path.dirname(normalized), { recursive: true });
    // Atomic create (O_EXCL) avoids access+writeFile TOCTOU race.
    try {
      await fs.writeFile(normalized, content, { encoding: "utf-8", flag: "wx" });
    } catch (writeErr) {
      if ((writeErr as NodeJS.ErrnoException).code === "EEXIST") {
        return res.status(409).json({ code: "ALREADY_EXISTS", error: "文件已存在" });
      }
      throw writeErr;
    }
    return res.json({ path: normalized });
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode) {
      return res.status((err as { statusCode: number }).statusCode).json({ code: (err as { code?: string }).code, error: (err as Error).message });
    }
    res.status(500).json({ code: "CREATE_FAILED", error: "Create file failed" });
  }
});

// POST /api/files/rename  body: { oldPath: string, newPath: string, projectRoot }
router.post("/rename", async (req, res) => {
  const oldPath = req.body?.oldPath as string | undefined;
  const newPath = req.body?.newPath as string | undefined;
  const projectRoot = req.body?.projectRoot as string | undefined;
  if (!oldPath || !newPath) {
    return res.status(400).json({ code: "INVALID_REQUEST", error: "oldPath and newPath are required" });
  }
  try {
    const normalizedOld = path.normalize(oldPath);
    const normalizedNew = path.normalize(newPath);
    assertInsideProjectRoot(projectRoot, normalizedOld, normalizedNew);
    // Check target doesn't already exist
    const exists = await fs.access(normalizedNew).then(() => true).catch(() => false);
    if (exists) {
      return res.status(409).json({ code: "ALREADY_EXISTS", error: "目标路径已存在" });
    }
    await fs.rename(normalizedOld, normalizedNew);
    return res.json({ oldPath: normalizedOld, newPath: normalizedNew });
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode) {
      return res.status((err as { statusCode: number }).statusCode).json({ code: (err as { code?: string }).code, error: (err as Error).message });
    }
    res.status(500).json({ code: "RENAME_FAILED", error: "Rename failed" });
  }
});

// DELETE /api/files/delete  body: { filePath: string, projectRoot }
router.delete("/delete", async (req, res) => {
  const filePath = req.body?.filePath as string | undefined;
  const projectRoot = req.body?.projectRoot as string | undefined;
  if (!filePath) {
    return res.status(400).json({ code: "INVALID_REQUEST", error: "filePath is required" });
  }
  try {
    const normalized = path.normalize(filePath);
    // P0-1c：projectRoot 由「可选即跳过」改为强制，且越界判断含符号链接解析；
    // 同时禁止删除项目根目录本身
    const root = assertInsideProjectRoot(projectRoot, normalized);
    if (path.resolve(normalized) === path.resolve(root)) {
      return res.status(403).json({ code: "PATH_OUTSIDE_ROOT", error: "不能删除项目根目录" });
    }
    await fs.rm(normalized, { recursive: true });
    return res.json({ success: true });
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode) {
      return res.status((err as { statusCode: number }).statusCode).json({ code: (err as { code?: string }).code, error: (err as Error).message });
    }
    res.status(500).json({ code: "DELETE_FAILED", error: "Delete failed" });
  }
});

// GET /api/files/search?path=/project&query=auth
// P1-4（QA）：允许空 query —— 裸输入 @ 时前端需要一份默认文件列表
router.get("/search", async (req, res) => {
  try {
    const rootPath = requireProjectInRegisteredRoot(req.query.path);
    const query = (req.query.query as string) ?? "";
    const results = await service.searchFiles(rootPath, query);
    res.json({ results });
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode) {
      return res.status((err as { statusCode: number }).statusCode).json({ code: (err as { code?: string }).code, error: (err as Error).message });
    }
    res.status(500).json({ code: "SEARCH_FAILED", error: "Search failed" });
  }
});

export default router;
