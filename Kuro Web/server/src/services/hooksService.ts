import { homedir } from "os";
import { join } from "path";
import { promises as fs } from "fs";
import { logger } from "../utils/logger.js";
import { atomicWriteFile, withFileLock } from "../utils/atomicFs.js";

// ── Types matching Claude Code CLI format ──

export interface CommandHook {
  type: "command";
  command: string;
  timeout?: number;
  async?: boolean;
}

export interface HttpHook {
  type: "http";
  url: string;
  method?: string;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  timeout?: number;
  async?: boolean;
}

export interface PromptHook {
  type: "prompt";
  prompt: string;
  model?: string;
  timeout?: number;
  async?: boolean;
}

export interface AgentHook {
  type: "agent";
  prompt: string;
  model?: string;
  allowToolUse?: boolean;
  timeout?: number;
  async?: boolean;
}

export type HookHandler = CommandHook | HttpHook | PromptHook | AgentHook;

/**
 * A rule groups a matcher with one or more hook handlers.
 * CLI format: { "matcher": "Edit|Write", "hooks": [ { type, command, ... } ] }
 */
export interface HookRule {
  matcher: string;
  hooks: HookHandler[];
}

/**
 * Full hooks config: event name → array of rules.
 * This matches the Claude Code CLI settings.json format exactly.
 */
export type HooksConfig = Record<string, HookRule[]>;

type HooksScope = "user" | "project" | "project-local";

function getSettingsPath(scope: HooksScope, projectPath?: string): string {
  switch (scope) {
    case "user":
      return join(homedir(), ".claude", "settings.json");
    case "project":
      return join(projectPath || process.cwd(), ".claude", "settings.json");
    case "project-local":
      return join(projectPath || process.cwd(), ".claude", "settings.local.json");
  }
}

async function readSettings(path: string): Promise<Record<string, unknown>> {
  try {
    const raw = await fs.readFile(path, "utf-8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/**
 * Read hooks from settings file for the given scope.
 */
export async function listHooks(
  scope: HooksScope = "user",
  projectPath?: string,
): Promise<HooksConfig> {
  const settingsPath = getSettingsPath(scope, projectPath);
  const settings = await readSettings(settingsPath);
  return (settings.hooks as HooksConfig) || {};
}

/**
 * Write hooks to settings file for the given scope.
 * Preserves all other settings keys.
 *
 * 后端审查④：settings.json 损坏时不再静默以 {} 为基准覆写（409 拒写）；
 * 原子写 + 进程内锁；hooks 结构校验（event 白名单 + rule 形状 + command 上限）。
 */
const ALLOWED_HOOK_EVENTS = new Set([
  "PreToolUse", "PostToolUse", "Notification", "UserPromptSubmit",
  "Stop", "SubagentStop", "SessionStart", "SessionEnd", "PreCompact",
]);
const MAX_HOOK_COMMAND_LENGTH = 2000;

export async function saveHooks(
  hooks: HooksConfig,
  scope: HooksScope = "user",
  projectPath?: string,
): Promise<void> {
  const settingsPath = getSettingsPath(scope, projectPath);

  // 后端审查④：settings.json 存在但解析失败 → 409 拒写，绝不以 {} 覆写整份配置
  let settings: Record<string, unknown>;
  try {
    const raw = await fs.readFile(settingsPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("settings.json is not an object");
    }
    settings = parsed;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      settings = {};
    } else {
      const e = new Error("settings.json 已损坏或不可解析，拒绝覆盖。请手动修复后再试。") as Error & { statusCode?: number; code?: string; exposed?: boolean };
      e.statusCode = 409;
      e.code = "SETTINGS_CORRUPT";
      e.exposed = true;
      throw e;
    }
  }

  // 后端审查④：结构校验 —— event 白名单 + rule 形状 + command 长度上限
  const cleaned: HooksConfig = {};
  for (const [event, rules] of Object.entries(hooks)) {
    if (!ALLOWED_HOOK_EVENTS.has(event)) {
      const e = new Error(`非法的 hook 事件名: ${event}`) as Error & { statusCode?: number; code?: string; exposed?: boolean };
      e.statusCode = 400;
      e.code = "INVALID_HOOK_EVENT";
      e.exposed = true;
      throw e;
    }
    if (!Array.isArray(rules)) continue;
    const validRules = rules
      .filter((r) => r && Array.isArray(r.hooks) && r.hooks.length > 0)
      .map((r) => ({
        ...r,
        hooks: r.hooks.map((h) => {
          if (h && h.type === "command" && typeof h.command === "string" && h.command.length > MAX_HOOK_COMMAND_LENGTH) {
            const e = new Error("hook command 超长") as Error & { statusCode?: number; code?: string; exposed?: boolean };
            e.statusCode = 400;
            e.code = "INVALID_HOOK_COMMAND";
            e.exposed = true;
            throw e;
          }
          return h;
        }),
      }));
    if (validRules.length > 0) cleaned[event] = validRules;
  }

  await withFileLock(settingsPath, async () => {
    // 锁内重读，拿并发窗口内的最新整份配置
    let latest: Record<string, unknown> = settings;
    try {
      const raw = await fs.readFile(settingsPath, "utf-8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) latest = parsed;
    } catch { /* 维持锁外读到的版本 */ }

    if (Object.keys(cleaned).length > 0) {
      latest.hooks = cleaned;
    } else {
      delete latest.hooks;
    }

    await atomicWriteFile(settingsPath, JSON.stringify(latest, null, 2));
  });
  logger.info(`[hooksService] hooks updated (${scope}): ${Object.keys(cleaned).join(", ") || "(cleared)"}`);
}
