import path from "path";
import os from "os";
import fs from "fs";

export function normalizePath(p: string): string {
  if (p.startsWith("~")) {
    p = path.join(os.homedir(), p.slice(1));
  }
  return path.normalize(p);
}

/**
 * P0-1c：加固版越界判断。
 * 旧实现仅 path.relative + startsWith("..")，存在三类绕过：
 *  1. "..evil" 前缀误判（误杀）
 *  2. 未 resolve —— 含 ".." 相对段、Windows 盘符/大小写差异可绕过
 *  3. 不感知符号链接
 */
export function isSubPath(parent: string, child: string): boolean {
  const root = path.resolve(parent);
  const target = path.resolve(child);

  const norm = process.platform === "win32"
    ? (s: string) => s.toLowerCase()
    : (s: string) => s;

  const rel = path.relative(norm(root), norm(target));
  if (rel === "") return true;                 // same path
  if (path.isAbsolute(rel)) return false;      // different drive (win32)
  if (rel === ".." || rel.startsWith(`..${path.sep}`)) return false;
  return true;
}

/**
 * 符号链接感知版本：对 root 与 target 做 realpath 后再判越界。
 * target 尚不存在（新建文件场景）时，对最深已存在的祖先做 realpath。
 */
export function isInsideRootReal(root: string, target: string): boolean {
  const realRoot = safeRealpath(root);
  if (!realRoot) return false;
  let probe = path.resolve(target);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const real = safeRealpath(probe);
    if (real) return isSubPath(realRoot, real);
    const parent = path.dirname(probe);
    if (parent === probe) return false; // reached fs root without resolving
    probe = parent;
  }
}

function safeRealpath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** 统一出口：target 必须位于 root 内（含符号链接解析），否则抛 403 语义错误 */
export function assertInsideRoot(root: string, target: string): void {
  if (!isInsideRootReal(root, target)) {
    const err = new Error("Path is outside the allowed project root") as Error & { statusCode?: number; code?: string; exposed?: boolean };
    err.statusCode = 403;
    err.code = "PATH_OUTSIDE_ROOT";
    err.exposed = true;
    throw err;
  }
}

export function getAgentHome(): string {
  return path.join(os.homedir(), ".claude");
}

/**
 * P0（后端审查①）：单段名称守卫 —— skill/agent/workflow/memory/team 等以
 * "name 拼进路径" 的接口共用。拒绝：空值、过长、路径分隔符、`..`、
 * 纯点、控制字符与 Windows 保留名；通过则原样返回。
 */
const WINDOWS_RESERVED = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

export function assertSafeSegment(raw: string, field = "name"): string {
  const name = String(raw ?? "").trim();
  const fail = (reason: string): never => {
    const err = new Error(`非法的 ${field}: ${reason}`) as Error & { statusCode?: number; code?: string; exposed?: boolean };
    err.statusCode = 400;
    err.code = "INVALID_NAME";
    err.exposed = true;
    throw err;
  };
  if (!name) fail("不能为空");
  if (name.length > 120) fail("超过 120 字符");
  if (/[\u0000-\u001f\u007f]/.test(name)) fail("含控制字符");
  if (/[/\\]/.test(name)) fail("不能包含路径分隔符");
  if (name === "." || name === ".." || name.split(".").some((seg) => seg === "..")) {
    fail("不能包含相对路径段");
  }
  if (WINDOWS_RESERVED.has(name.split(".")[0].toLowerCase())) fail("为 Windows 保留设备名");
  return name;
}

/** 与 assertSafeSegment 同规则，但返回布尔值（用于集合过滤等场景） */
export function isSafeSegment(raw: string): boolean {
  try {
    assertSafeSegment(raw);
    return true;
  } catch {
    return false;
  }
}

/** 禁止以 '-' 开头，阻断 CLI --flag 注入 */
export function assertSafeCliArg(raw: string, field = "name"): string {
  const val = assertSafeSegment(raw, field);
  if (val.startsWith("-")) {
    const err = new Error(`非法的 ${field}: 不能以 '-' 开头`) as Error & {
      statusCode?: number;
      code?: string;
      exposed?: boolean;
    };
    err.statusCode = 400;
    err.code = "INVALID_NAME";
    err.exposed = true;
    throw err;
  }
  return val;
}

/** D2=A：外部 Claude CLI 模块下线后的统一 501 拒绝出口 */
export function createFeatureDisabledError(feature: string): Error {
  const err = new Error(
    `已切换至 Kuro 内核，未启用外部 Claude CLI 功能（${feature}）`
  ) as Error & { statusCode?: number; code?: string; exposed?: boolean };
  err.statusCode = 501;
  err.code = "FEATURE_DISABLED";
  err.exposed = true;
  return err;
}
