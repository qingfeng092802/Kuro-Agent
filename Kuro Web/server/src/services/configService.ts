import fs from "fs/promises";
import path from "path";
import { getAgentHome } from "../utils/pathUtils.js";
import { atomicWriteFile, withFileLock } from "../utils/atomicFs.js";
import { logger } from "../utils/logger.js";
import type { ConfigData } from "../types/api.js";

export class ConfigService {
  private settingsPath = path.join(getAgentHome(), "settings.json");

  async getConfig(): Promise<ConfigData> {
    try {
      const raw = await fs.readFile(this.settingsPath, "utf-8");
      const settings = JSON.parse(raw);
      return {
        model: settings.model || "opus",
        effort: settings.effortLevel || "high",
        thinking: settings.alwaysThinkingEnabled ?? true,
        autoCompactThreshold: settings.autoCompactThreshold ?? 95,
        httpProxy: settings.httpProxy || "",
        httpsProxy: settings.httpsProxy || "",
        socksProxy: settings.socksProxy || "",
        autoUpdatesChannel: settings.autoUpdatesChannel || "latest",
      };
    } catch {
      return {
        model: "opus",
        effort: "high",
        thinking: true,
        autoCompactThreshold: 95,
        httpProxy: "",
        httpsProxy: "",
        socksProxy: "",
        autoUpdatesChannel: "latest",
      };
    }
  }

  async updateConfig(partial: Partial<ConfigData>): Promise<void> {
    await withFileLock(this.settingsPath, async () => {
    // 后端审查④：损坏拒写（409）+ 白名单字段 + 原子写
    let settings: Record<string, unknown>;
    try {
      const raw = await fs.readFile(this.settingsPath, "utf-8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      settings = parsed;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        settings = {};
      } else {
        const e = new Error("settings.json 已损坏或不可解析，拒绝覆盖。") as Error & { statusCode?: number; code?: string; exposed?: boolean };
        e.statusCode = 409;
        e.code = "SETTINGS_CORRUPT";
        e.exposed = true;
        throw e;
      }
    }

    // 后端审查⑤：字段类型校验 —— 非标量值不再进 settings.json
    const isStr = (v: unknown) => typeof v === "string" && v.length <= 500;
    const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
    if (partial.model !== undefined && !isStr(partial.model)) {
      const e = new Error("model 必须为字符串") as Error & { statusCode?: number; code?: string; exposed?: boolean };
      e.statusCode = 400; e.code = "INVALID_CONFIG"; e.exposed = true; throw e;
    }
    if (partial.model !== undefined) settings.model = partial.model;
    if (partial.effort !== undefined) settings.effortLevel = partial.effort;
    if (partial.thinking !== undefined)
      settings.alwaysThinkingEnabled = partial.thinking;
    if (partial.autoCompactThreshold !== undefined && !isNum(partial.autoCompactThreshold)) {
      const e = new Error("autoCompactThreshold 必须为数字") as Error & { statusCode?: number; code?: string; exposed?: boolean };
      e.statusCode = 400; e.code = "INVALID_CONFIG"; e.exposed = true; throw e;
    }
    if (partial.autoCompactThreshold !== undefined)
      settings.autoCompactThreshold = partial.autoCompactThreshold;
    if (partial.httpProxy !== undefined && !isStr(partial.httpProxy)) {
      const e = new Error("httpProxy 必须为字符串") as Error & { statusCode?: number; code?: string; exposed?: boolean };
      e.statusCode = 400; e.code = "INVALID_CONFIG"; e.exposed = true; throw e;
    }
    if (partial.httpProxy !== undefined) settings.httpProxy = partial.httpProxy;
    if (partial.httpsProxy !== undefined) settings.httpsProxy = partial.httpsProxy;
    if (partial.socksProxy !== undefined) settings.socksProxy = partial.socksProxy;
    if (partial.autoUpdatesChannel !== undefined)
      settings.autoUpdatesChannel = partial.autoUpdatesChannel;

    await atomicWriteFile(this.settingsPath, JSON.stringify(settings, null, 2));
    logger.info("Config updated");
    });
  }
}
