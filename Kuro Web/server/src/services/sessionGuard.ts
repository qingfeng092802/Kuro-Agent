/**
 * P0-3a：sessionId 安全校验。
 * Claude/Kuro 的 session id 是 UUID 或内部生成的安全字符串；
 * 任何进入文件路径拼接的 sessionId 必须先过这里 —— 拦截
 * `../` 路径穿越（deleteSession/renameSession/rollback 均以
 * `${sessionId}.jsonl` 拼 path）。
 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function isSafeSessionId(sessionId: string): boolean {
  return SAFE_SESSION_ID_RE.test(sessionId);
}

export function assertSafeSessionId(sessionId: string): void {
  if (!isSafeSessionId(sessionId)) {
    const err = new Error("Invalid session id") as Error & {
      statusCode?: number;
      code?: string;
      exposed?: boolean;
    };
    err.statusCode = 400;
    err.code = "INVALID_SESSION_ID";
    err.exposed = true;
    throw err;
  }
}
