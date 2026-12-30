import fs from "fs";
import os from "os";
import path from "path";
import { isInsideRootReal } from "../utils/pathUtils.js";

/**
 * P0-1c（复验补漏）：「已打开项目根目录」注册表。
 *
 * 集合只存内存 —— 服务重启即清空，由前端重新连接/加载自然重建。
 * /files/browse（文件夹选择器）保持不校验：它就是用来挑选任意新项目的。
 */
const activeRoots = new Set<string>();

function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  let real = resolved;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    // 目录尚未创建时使用 resolved
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/**
 * 禁止注册的路径集合：盘符/文件系统根目录与 os.homedir() 本身。
 * 合理子目录（如 D:\Projects、~/projects/foo）正常放行。
 */
export function isForbiddenRoot(p: string): boolean {
  const norm = canonicalPath(p);
  const fsRoot = canonicalPath(path.parse(norm).root);
  if (norm === fsRoot || norm === path.dirname(norm)) return true;
  const home = canonicalPath(os.homedir());
  return norm === home;
}

export function assertAllowedProjectRoot(p: string): string {
  if (!p || !p.trim()) {
    const err = new Error("Forbidden project root: empty path") as Error & {
      statusCode?: number;
      code?: string;
      exposed?: boolean;
    };
    err.statusCode = 403;
    err.code = "FORBIDDEN_PROJECT_ROOT";
    err.exposed = true;
    throw err;
  }
  const resolved = path.resolve(p);
  if (isForbiddenRoot(resolved)) {
    const err = new Error(
      "Forbidden project root: drive roots and home directory cannot be registered"
    ) as Error & { statusCode?: number; code?: string; exposed?: boolean };
    err.statusCode = 403;
    err.code = "FORBIDDEN_PROJECT_ROOT";
    err.exposed = true;
    throw err;
  }
  return resolved;
}

export function registerRoot(p: string): void {
  const resolved = assertAllowedProjectRoot(p);
  activeRoots.add(resolved);
}

export function unregisterRoot(p: string): void {
  activeRoots.delete(path.resolve(p));
}

export function isInRegisteredRoot(target: string): boolean {
  for (const root of activeRoots) {
    if (isInsideRootReal(root, target)) return true;
  }
  return false;
}

export function registeredRootCount(): number {
  return activeRoots.size;
}

/** 统一出口：不在任何已注册根内 → 抛 403 语义错误 */
export function assertInRegisteredRoot(target: string): void {
  if (!isInRegisteredRoot(target)) {
    const err = new Error("Path is not inside any registered project root") as Error & {
      statusCode?: number;
      code?: string;
      exposed?: boolean;
    };
    err.statusCode = 403;
    err.code = "PATH_NOT_REGISTERED";
    err.exposed = true;
    throw err;
  }
}

/** 强制校验请求中必传的 project 位于已注册根内（缺失 400 / 越界 403） */
export function requireProjectInRegisteredRoot(rawProject: unknown): string {
  const project = typeof rawProject === "string" ? rawProject.trim() : "";
  if (!project) {
    const err = new Error("Missing project query parameter") as Error & {
      statusCode?: number;
      code?: string;
      exposed?: boolean;
    };
    err.statusCode = 400;
    err.code = "PROJECT_REQUIRED";
    err.exposed = true;
    throw err;
  }
  assertInRegisteredRoot(project);
  return project;
}

/** 可选 project 参数校验（用于同时支持 user scope 的端点；一旦传入必须合法已注册） */
export function optionalProjectInRegisteredRoot(rawProject: unknown): string | undefined {
  const project = typeof rawProject === "string" ? rawProject.trim() : "";
  if (!project) return undefined;
  assertInRegisteredRoot(project);
  return project;
}
