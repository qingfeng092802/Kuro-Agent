import os from "os";

const LEVEL_COLORS: Record<string, string> = {
  debug: "\x1b[90m",
  info: "\x1b[36m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
};
const RESET = "\x1b[0m";
const SENSITIVE_KEY_RE = /(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i;

/** 后端审查⑤：日志脱敏 —— 密钥/令牌打码，用户主目录替换为 ~ */
export function redact(text: string): string {
  let out = text;
  // sk-xxx / Bearer xxx 形式的凭据打码
  out = out.replace(/(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/g, (m) => m.slice(0, 6) + "***" + m.slice(-4));
  // KEY=/TOKEN=/SECRET= 形式的赋值打码（兼容 JSON 键名中的引号）
  out = out.replace(
    /([A-Za-z0-9_-]*(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Za-z0-9_-]*"?\s*[=:]\s*)(["']?)[^\s,"'}]+/gi,
    (_m, p1: string, q: string) => p1 + q + "***"
  );
  // 用户主目录 → ~
  const home = os.homedir();
  if (home && home.length > 4) out = out.split(home).join("~");
  return out;
}

function redactData(data: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof data === "string") return redact(data);
  if (Array.isArray(data)) return data.map((item) => redactData(item, depth + 1));
  if (data && typeof data === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k) && typeof v === "string" && v) {
        out[k] = "***";
      } else {
        out[k] = redactData(v, depth + 1);
      }
    }
    return out;
  }
  return data;
}

function log(level: string, msg: string, data?: unknown) {
  const safeMsg = redact(String(msg));
  const safeData = data !== undefined ? redactData(data) : undefined;

  if ((process.env.KURO_LOG_FORMAT || "").toLowerCase() === "json") {
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      msg: safeMsg,
    };
    if (safeData !== undefined) entry.data = safeData;
    console.log(JSON.stringify(entry));
    return;
  }

  const color = LEVEL_COLORS[level] || "";
  const ts = new Date().toISOString().slice(11, 23);
  const prefix = `${color}[${ts}] ${level.toUpperCase().padEnd(5)}${RESET}`;
  if (safeData !== undefined) {
    console.log(prefix, safeMsg, safeData);
  } else {
    console.log(prefix, safeMsg);
  }
}

export const logger = {
  debug: (msg: string, data?: unknown) => log("debug", msg, data),
  info: (msg: string, data?: unknown) => log("info", msg, data),
  warn: (msg: string, data?: unknown) => log("warn", msg, data),
  error: (msg: string, data?: unknown) => log("error", msg, data),
};
