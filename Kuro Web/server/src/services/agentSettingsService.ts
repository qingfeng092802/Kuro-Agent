import { homedir } from "os";
import { join } from "path";
import { promises as fs, existsSync } from "fs";
import { atomicWriteFile, withFileLock } from "../utils/atomicFs.js";
import { logger } from "../utils/logger.js";

const SETTINGS_PATH = join(homedir(), ".claude", "settings.json");
const AGENT_DIR = join(homedir(), ".claude");

export interface AgentSettings {
  env?: Record<string, string>;
  [key: string]: unknown;
}

/**
 * Read ~/.claude/settings.json.
 * P0（Rev.2 加重情节）：文件存在但 JSON 损坏时**显式抛错**，
 * 禁止静默返回 {} —— 否则后续写回会以空对象为基准覆写，
 * 永久丢失 Claude Code CLI 的整份配置。
 */
export async function readAgentSettings(): Promise<AgentSettings> {
  if (!existsSync(SETTINGS_PATH)) return {};
  const raw = await fs.readFile(SETTINGS_PATH, "utf-8");
  if (!raw.trim()) return {}; // 空文件视作未配置
  try {
    return JSON.parse(raw) as AgentSettings;
  } catch (err) {
    const e = new Error(
      `~/.claude/settings.json 已损坏（JSON 解析失败），拒绝覆写。请手动修复该文件。原始错误: ${(err as Error).message}`
    ) as Error & { statusCode?: number; code?: string; exposed?: boolean };
    e.statusCode = 409;
    e.code = "SETTINGS_CORRUPT";
    e.exposed = true;
    throw e;
  }
}

/**
 * Merge env entries into ~/.claude/settings.json.
 * Pass `undefined` or `""` for a key to remove it.
 */
export async function writeAgentSettingsEnv(
  env: Record<string, string | undefined>
): Promise<void> {
  await withFileLock(SETTINGS_PATH, async () => {
    const settings = await readAgentSettings();
    const existing: Record<string, string> = { ...(settings.env ?? {}) };

    for (const [k, v] of Object.entries(env)) {
      if (v === undefined || v === "") {
        delete existing[k];
      } else {
        existing[k] = v;
      }
    }

    if (Object.keys(existing).length > 0) {
      settings.env = existing;
    } else {
      delete settings.env;
    }

    await atomicWriteFile(SETTINGS_PATH, JSON.stringify(settings, null, 2));
    logger.info(`[agentSettings] env updated: ${Object.keys(existing).join(", ") || "(cleared)"}`);
  });
}

/** Check if OAuth credentials file exists */
export function hasOAuthCredentials(): boolean {
  return existsSync(join(AGENT_DIR, ".credentials.json"));
}
