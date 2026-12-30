import os from "os";
import path from "path";
import fs from "fs/promises";
import { existsSync } from "fs";
import { atomicWritePrivateFile, withFileLock } from "../utils/atomicFs.js";
import { validateAllowedBaseUrl } from "../utils/llmClient.js";
import { logger } from "../utils/logger.js";

export interface KuroFileConfig {
  api_key?: string;
  base_url?: string;
  model?: string;
  [key: string]: unknown;
}

export interface KuroConfigView {
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  configPath: string;
}

export interface KuroConfigPatch {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  clearApiKey?: boolean;
}

export function getKuroHomeDir(): string {
  const baseHome = (process.env.KURO_HOME || "").trim() || os.homedir();
  return path.join(baseHome, ".kuro");
}

export function getKuroConfigPath(): string {
  return path.join(getKuroHomeDir(), "config.json");
}

export function maskSecretValue(secret: string): string {
  const s = secret.trim();
  if (!s) return "";
  if (s.length <= 8) return "****";
  return `${s.slice(0, 6)}****${s.slice(-4)}`;
}

function makeHttpError(message: string, statusCode: number, code: string): Error {
  const err = new Error(message) as Error & {
    statusCode?: number;
    code?: string;
    exposed?: boolean;
  };
  err.statusCode = statusCode;
  err.code = code;
  err.exposed = true;
  return err;
}

/** 严格读取 ~/.kuro/config.json；文件损坏时返回 409 拒绝覆写 */
export async function readKuroConfig(): Promise<KuroFileConfig> {
  const cfgPath = getKuroConfigPath();
  if (!existsSync(cfgPath)) return {};
  const raw = await fs.readFile(cfgPath, "utf-8");
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("root value must be a JSON object");
    }
    return parsed as KuroFileConfig;
  } catch (err) {
    throw makeHttpError(
      `~/.kuro/config.json 已损坏（JSON 解析失败），拒绝覆写。原始错误: ${(err as Error).message}`,
      409,
      "CONFIG_CORRUPT"
    );
  }
}

/** 容错读取 ~/.kuro/config.json（仅读取链路使用，损坏时告警并返回空对象） */
export async function readKuroConfigSafe(): Promise<KuroFileConfig> {
  try {
    return await readKuroConfig();
  } catch (err) {
    logger.warn(`[kuroConfig] failed to read config: ${(err as Error).message}`);
    return {};
  }
}

export async function readKuroConfigMasked(): Promise<KuroConfigView> {
  const cfgPath = getKuroConfigPath();
  const cfg = await readKuroConfig();
  const rawKey = typeof cfg.api_key === "string" ? cfg.api_key : "";
  return {
    baseUrl: typeof cfg.base_url === "string" ? cfg.base_url : "",
    model: typeof cfg.model === "string" ? cfg.model : "",
    hasApiKey: Boolean(rawKey.trim()),
    apiKeyMasked: maskSecretValue(rawKey),
    configPath: cfgPath,
  };
}

function assertScalarString(value: unknown, field: string, maxLen = 1000): string {
  if (typeof value !== "string") {
    throw makeHttpError(`${field} 必须为字符串`, 400, "INVALID_CONFIG");
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw makeHttpError(`${field} 长度超过限制`, 400, "INVALID_CONFIG");
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw makeHttpError(`${field} 包含非法控制字符`, 400, "INVALID_CONFIG");
  }
  return trimmed;
}

export async function writeKuroConfig(patch: KuroConfigPatch): Promise<KuroConfigView> {
  const cfgPath = getKuroConfigPath();
  return withFileLock(cfgPath, async () => {
    const next = await readKuroConfig();

    if (patch.baseUrl !== undefined) {
      const cleanBase = assertScalarString(patch.baseUrl, "baseUrl");
      if (!cleanBase) {
        delete next.base_url;
      } else {
        next.base_url = validateAllowedBaseUrl(cleanBase);
      }
    }

    if (patch.model !== undefined) {
      const cleanModel = assertScalarString(patch.model, "model", 200);
      if (!cleanModel) {
        delete next.model;
      } else {
        next.model = cleanModel;
      }
    }

    if (patch.clearApiKey === true) {
      delete next.api_key;
    } else if (patch.apiKey !== undefined) {
      const cleanKey = assertScalarString(patch.apiKey, "apiKey", 500);
      // Empty string keeps existing key intact; masked placeholders are ignored.
      if (cleanKey && !cleanKey.includes("••••") && !cleanKey.includes("****")) {
        next.api_key = cleanKey;
      }
    }

    await atomicWritePrivateFile(cfgPath, JSON.stringify(next, null, 2) + "\n");
    logger.info(`[kuroConfig] saved ~/.kuro/config.json (model=${String(next.model || "(default)")})`);
    return {
      baseUrl: typeof next.base_url === "string" ? next.base_url : "",
      model: typeof next.model === "string" ? next.model : "",
      hasApiKey: typeof next.api_key === "string" && Boolean(next.api_key.trim()),
      apiKeyMasked: typeof next.api_key === "string" ? maskSecretValue(next.api_key) : "",
      configPath: cfgPath,
    };
  });
}
