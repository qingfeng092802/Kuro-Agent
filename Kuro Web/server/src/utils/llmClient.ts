/**
 * 极简 OpenAI 兼容 chat/completions 客户端与共享 baseUrl 白名单校验。
 *
 * 凭据优先级：显式传参 > 进程环境变量 > 传入的 env > ~/.kuro/config.json > 默认值。
 */

import http from "http";
import https from "https";
import { readKuroConfigSafe } from "../services/kuroConfigService.js";

export const DEFAULT_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_MODEL = "deepseek-chat";
export const DEFAULT_ALLOWED_BASE_URLS =
  "api.deepseek.com,api.openai.com,api.moonshot.cn,api.deepseek.cn";

export interface ChatOptions {
  prompt: string;
  /** 系统提示词，可选 */
  system?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  /** 可选附加环境变量（兼容历史入参） */
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface ChatResult {
  text: string;
  model: string;
  latency: number;
}

export class ChatError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
    this.name = "ChatError";
  }
}

export function getAllowedBaseUrlHosts(): Set<string> {
  return new Set(
    (process.env.KURO_ALLOWED_BASE_URLS || DEFAULT_ALLOWED_BASE_URLS)
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  );
}

/** 共享受控 baseUrl 校验：仅允许 https + 白名单域名且禁止内嵌凭据（SSRF 防护） */
export function validateAllowedBaseUrl(rawUrl: string): string {
  const normalized = rawUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    const err = new Error(`baseUrl 非法: ${rawUrl}`) as Error & {
      statusCode?: number;
      code?: string;
      exposed?: boolean;
    };
    err.statusCode = 400;
    err.code = "BASE_URL_NOT_ALLOWED";
    err.exposed = true;
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error("baseUrl 不允许内嵌凭据") as Error & {
      statusCode?: number;
      code?: string;
      exposed?: boolean;
    };
    err.statusCode = 400;
    err.code = "BASE_URL_NOT_ALLOWED";
    err.exposed = true;
    throw err;
  }
  const allowedHosts = getAllowedBaseUrlHosts();
  if (parsed.protocol !== "https:" || !allowedHosts.has(parsed.hostname.toLowerCase())) {
    const err = new Error(
      `baseUrl 不在允许列表内（仅接受 https 与 ${[...allowedHosts].join(", ")}）`
    ) as Error & {
      statusCode?: number;
      code?: string;
      exposed?: boolean;
    };
    err.statusCode = 400;
    err.code = "BASE_URL_NOT_ALLOWED";
    err.exposed = true;
    throw err;
  }
  return normalized;
}

function pick(
  explicit: string | undefined,
  env: Record<string, string | undefined> | undefined,
  envKeys: string[],
  fileFallback?: string
): string | undefined {
  if (explicit && explicit.trim()) return explicit.trim();
  for (const key of envKeys) {
    const val = process.env[key] ?? env?.[key];
    if (val && val.trim()) return val.trim();
  }
  if (fileFallback && fileFallback.trim()) return fileFallback.trim();
  return undefined;
}

/**
 * 发送一条 user 消息并返回纯文本回复。
 * 失败时抛 ChatError，消息面向用户可读。
 */
export async function chatCompletion(opts: ChatOptions): Promise<ChatResult> {
  const started = Date.now();
  const fileCfg = await readKuroConfigSafe();

  const apiKey = pick(
    opts.apiKey,
    opts.env,
    ["KURO_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY"],
    typeof fileCfg.api_key === "string" ? fileCfg.api_key : undefined
  );
  const rawBaseUrl =
    pick(
      opts.baseUrl,
      opts.env,
      ["KURO_BASE_URL", "DEEPSEEK_BASE_URL", "OPENAI_BASE_URL"],
      typeof fileCfg.base_url === "string" ? fileCfg.base_url : undefined
    ) ?? DEFAULT_BASE_URL;
  const model =
    pick(
      opts.model,
      opts.env,
      ["KURO_MODEL", "DEEPSEEK_MODEL", "OPENAI_MODEL"],
      typeof fileCfg.model === "string" ? fileCfg.model : undefined
    ) ?? DEFAULT_MODEL;

  let baseUrl: string;
  try {
    baseUrl = validateAllowedBaseUrl(rawBaseUrl);
  } catch (err) {
    throw new ChatError((err as Error).message, 400);
  }

  if (!apiKey) {
    throw new ChatError("未配置 API Key（KURO_API_KEY / DEEPSEEK_API_KEY 或 ~/.kuro/config.json）");
  }

  const messages: { role: string; content: string }[] = [];
  if (opts.system) messages.push({ role: "system", content: opts.system });
  messages.push({ role: "user", content: opts.prompt });

  const body = JSON.stringify({
    model,
    messages,
    max_tokens: opts.maxTokens ?? 2048,
    stream: false,
  });

  const timeoutMs = opts.timeoutMs ?? 60_000;

  return new Promise<ChatResult>((resolve, reject) => {
    const url = new URL(baseUrl + "/chat/completions");
    const client = url.protocol === "https:" ? https : http;

    const req = client.request(
      {
        host: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname + url.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Authorization: `Bearer ${apiKey}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(new ChatError(`模型接口返回 ${res.statusCode}：${raw.slice(0, 300)}`, res.statusCode));
            return;
          }
          try {
            const parsed = JSON.parse(raw) as {
              choices?: { message?: { content?: string } }[];
            };
            const text = (parsed.choices?.[0]?.message?.content ?? "").trim();
            if (!text) {
              reject(new ChatError("模型返回内容为空"));
              return;
            }
            resolve({ text, model, latency: Date.now() - started });
          } catch {
            reject(new ChatError("模型响应不是合法 JSON"));
          }
        });
      }
    );

    const onAbort = () => {
      req.destroy();
      reject(new ChatError("已取消"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    req.on("timeout", () => {
      req.destroy();
      reject(new ChatError(`请求超时（${Math.round(timeoutMs / 1000)}秒）`));
    });

    req.on("error", (err) => {
      reject(new ChatError(err.message));
    });

    req.write(body);
    req.end();
  });
}
