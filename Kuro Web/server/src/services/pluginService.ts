import { homedir } from "os";
import { promises as fs } from "fs";
import { join } from "path";
import { logger } from "../utils/logger.js";
import { assertSafeCliArg, createFeatureDisabledError } from "../utils/pathUtils.js";

export interface PluginInfo {
  name: string;
  version?: string;
  author?: string;
  description?: string;
  enabled: boolean;
  scope?: string;
  marketplace?: string;
  installPath?: string;
  gitCommitSha?: string;
  installedAt?: string;
  components?: {
    skills?: string[];
    mcpServers?: string[];
    agents?: string[];
    hooks?: string[];
  };
}

interface InstalledPluginEntry {
  scope: string;
  version?: string;
  installPath: string;
  gitCommitSha?: string;
  installedAt?: string;
}

const PLUGINS_DIR = join(homedir(), ".claude", "plugins");
const INSTALLED_PLUGINS_PATH = join(PLUGINS_DIR, "installed_plugins.json");

export class PluginService {
  /** D2=A: 插件 CLI 操作已下线，不再派生外部 claude 进程 */

  /**
   * Read installed_plugins.json directly instead of spawning CLI.
   * Also reads each plugin's .claude-plugin/plugin.json for metadata.
   */
  async listPlugins(): Promise<PluginInfo[]> {
    try {
      let raw: string;
      try {
        raw = await fs.readFile(INSTALLED_PLUGINS_PATH, "utf-8");
      } catch {
        return [];
      }

      const data = JSON.parse(raw);
      const installedMap = (data.plugins || {}) as Record<string, InstalledPluginEntry[]>;
      const result: PluginInfo[] = [];

      for (const [key, installs] of Object.entries(installedMap)) {
        if (!Array.isArray(installs) || installs.length === 0) continue;
        const install = installs[0];

        // Read plugin.json for metadata
        let meta: { name?: string; description?: string; author?: { name?: string } } = {};
        try {
          const pluginJsonPath = join(install.installPath, ".claude-plugin", "plugin.json");
          meta = JSON.parse(await fs.readFile(pluginJsonPath, "utf-8"));
        } catch {
          // plugin.json may not exist
        }

        // Scan skills/ directory for component listing
        const components = await this.scanPluginComponents(install.installPath);

        // Parse name and marketplace from key (format: "name@marketplace")
        const atIdx = key.indexOf("@");
        const pluginName = atIdx > 0 ? key.slice(0, atIdx) : key;
        const marketplace = atIdx > 0 ? key.slice(atIdx + 1) : undefined;

        result.push({
          name: meta.name || pluginName,
          description: meta.description || "",
          author: meta.author?.name,
          version: install.version?.slice(0, 8),
          scope: install.scope || "user",
          enabled: true,
          marketplace,
          installPath: install.installPath,
          gitCommitSha: install.gitCommitSha,
          installedAt: install.installedAt,
          components,
        });
      }

      return result;
    } catch (err) {
      logger.error("Failed to list plugins:", err);
      return [];
    }
  }

  private async scanPluginComponents(installPath: string): Promise<PluginInfo["components"]> {
    const components: PluginInfo["components"] = {};

    // Scan skills/
    try {
      const skillsDir = join(installPath, "skills");
      const entries = await fs.readdir(skillsDir, { withFileTypes: true });
      components.skills = entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      // no skills directory
    }

    return components;
  }

  async installPlugin(name: string, scope?: string): Promise<void> {
    assertSafeCliArg(name, "plugin name");
    if (scope) assertSafeCliArg(scope, "scope");
    throw createFeatureDisabledError("插件安装");
  }

  async uninstallPlugin(name: string): Promise<void> {
    assertSafeCliArg(name, "plugin name");
    throw createFeatureDisabledError("插件卸载");
  }

  async togglePlugin(name: string, _enabled: boolean): Promise<void> {
    assertSafeCliArg(name, "plugin name");
    throw createFeatureDisabledError("插件启停");
  }
}
