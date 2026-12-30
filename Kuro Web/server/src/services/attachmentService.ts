import fs from "fs/promises";
import path from "path";
import crypto from "crypto";

export interface AttachmentMeta {
  id: string;
  name: string;
  type: string;
  size: number;
  serverPath: string;
}

/** P2（复验）：全部改为 fs/promises —— 同步 fs 会阻塞事件循环 */
async function getAttachmentsDir(projectPath: string): Promise<string> {
  const dir = path.join(projectPath, ".claude", "attachments");
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function saveFile(
  file: Express.Multer.File,
  projectPath: string,
  originalName?: string
): Promise<AttachmentMeta> {
  const id = crypto.randomUUID();
  const displayName = originalName || file.originalname;
  const ext = path.extname(displayName) || path.extname(file.originalname) || "";
  const filename = `${id}${ext}`;
  const dir = await getAttachmentsDir(projectPath);
  const destPath = path.join(dir, filename);

  await fs.writeFile(destPath, file.buffer);

  // Return relative path (relative to projectPath / spawn cwd).
  // UUID filenames contain no spaces, so the path survives cmd.exe quoting.
  const relPath = `.claude/attachments/${filename}`;

  return {
    id,
    name: displayName,
    type: file.mimetype,
    size: file.size,
    serverPath: relPath,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function deleteFile(id: string, projectPath: string): Promise<void> {
  // P2：UUID 严格校验 —— 防止空串/前缀匹配误删首个附件
  if (!UUID_RE.test(id)) return;
  const dir = await getAttachmentsDir(projectPath);
  const files = await fs.readdir(dir);
  const target = files.find((f) => f.startsWith(id));
  if (target) {
    await fs.unlink(path.join(dir, target));
  }
}

export async function cleanupFiles(ids: string[], projectPath: string): Promise<void> {
  for (const id of ids) {
    try {
      await deleteFile(id, projectPath);
    } catch {
      // best-effort cleanup
    }
  }
}
