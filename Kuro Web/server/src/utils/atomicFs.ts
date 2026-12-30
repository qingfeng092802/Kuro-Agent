import fs from "fs/promises";
import os from "os";
import path from "path";
import crypto from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

/**
 * 后端审查④：统一原子写封装。
 * 旧实现 fs.writeFile 原地覆写——写一半断电/崩溃会让配置或用户源文件截断损坏。
 * 统一改为：同目录临时文件写入 + fs.rename（同目录保证同卷，rename 原子）。
 */

export async function atomicWriteFile(
  filePath: string,
  data: string | Buffer,
  encoding: BufferEncoding = "utf-8",
  options?: { privateAcl?: boolean }
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, ...(options?.privateAcl ? { mode: 0o700 } : {}) });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`
  );
  try {
    await fs.writeFile(tmp, data, {
      encoding,
      ...(options?.privateAcl ? { mode: 0o600 } : {}),
    });
    if (options?.privateAcl) {
      await enforceOwnerOnlyAcl(tmp);
    }
    try {
      await fs.rename(tmp, filePath);
    } catch (err) {
      // Windows 上目标被占用时 rename 可能失败（EPERM/EACCES）——退回一次重试
      if (
        (err as NodeJS.ErrnoException).code === "EPERM" ||
        (err as NodeJS.ErrnoException).code === "EACCES"
      ) {
        await new Promise((r) => setTimeout(r, 50));
        await fs.rename(tmp, filePath);
      } else {
        throw err;
      }
    }
    // 同卷 rename 保留 tmp 上已设置的私有 ACL，无需二次派生 icacls
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

let cachedWindowsPrincipal: Promise<string> | null = null;

async function resolveCurrentWindowsPrincipal(): Promise<string> {
  if (!cachedWindowsPrincipal) {
    cachedWindowsPrincipal = (async () => {
      try {
        const { stdout } = await execFileAsync("whoami", [], { timeout: 5_000 });
        const account = stdout.trim();
        if (account) return account;
      } catch {
        /* fallback to env */
      }
      const user = process.env.USERNAME || os.userInfo().username;
      return process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
    })();
  }
  return cachedWindowsPrincipal;
}

/**
 * 3.2：强制仅当前用户可读写的私有文件权限：
 * - POSIX：chmod 0600
 * - Windows：icacls /inheritance:r + /grant:r <currentUser>:F
 */
export async function enforceOwnerOnlyAcl(targetPath: string): Promise<void> {
  if (process.platform === "win32") {
    const principal = await resolveCurrentWindowsPrincipal();
    await execFileAsync(
      "icacls",
      [targetPath, "/inheritance:r", "/grant:r", `${principal}:F`],
      { timeout: 10_000 }
    );
    return;
  }
  await fs.chmod(targetPath, 0o600);
}

/** 写敏感配置文件专用：先写 tmp -> 设私有权限 -> 原子 rename 替换目标 */
export async function atomicWritePrivateFile(
  filePath: string,
  data: string | Buffer,
  encoding: BufferEncoding = "utf-8"
): Promise<void> {
  return atomicWriteFile(filePath, data, encoding, { privateAcl: true });
}

/**
 * 后端审查④：进程内文件互斥 —— "读-改-写"共享配置（~/.claude.json、
 * sessions-index.json、settings.json）的并发请求不再互相丢更新。
 * 同一路径的写操作串行化；不同路径互不阻塞。
 */
const fileLocks = new Map<string, Promise<unknown>>();

export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = path.resolve(filePath).toLowerCase();
  const prev = fileLocks.get(key) ?? Promise.resolve();
  const tail = prev.catch(() => undefined).then(fn);
  fileLocks.set(key, tail);
  try {
    return await tail;
  } finally {
    // 仅当队列头仍是本次 tail 时清理（避免 Map 无界增长）
    if (fileLocks.get(key) === tail) fileLocks.delete(key);
  }
}
