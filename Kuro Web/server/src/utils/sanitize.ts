/**
 * P0-1a（复验补漏）：错误信息脱敏。
 * ENOENT 等底层错误常携带 `C:\Users\<user>\...` 绝对路径 —— 直接回显给前端
 * 会泄露用户名与目录结构。此处把绝对路径统一打码，保留错误语义。
 */
export function sanitizeError(text: string): string {
  return text
    .replace(/[A-Za-z]:\\(?:[^\\s'"]+\\)*[^\\s'"]+/g, "<path>")
    .replace(/(?:\/(?:Users|home))\/[^\s'":]+/g, "<path>")
    .replace(/C:\/(?:[^/\s'"]+\/)*[^/\s'"]+/g, "<path>");
}
