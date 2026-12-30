import { homedir } from "os";
import { promises as fs } from "fs";
import { join } from "path";
import { logger } from "../utils/logger.js";
import { atomicWriteFile, withFileLock } from "../utils/atomicFs.js";
import { assertSafeCliArg, createFeatureDisabledError } from "../utils/pathUtils.js";

interface McpServerConfig {
  type?: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
}

interface McpServer {
  name: string;
  transport: string;
  url?: string;
  command?: string;
  args?: string[];
  scope: string;
  status: string;
}

const AGENT_JSON = join(homedir(), ".claude.json");

export class McpService {
  /** D2=A: MCP CLI 管理随 Claude CLI 统一下线，不再派生外部 claude 进程 */

  /**
   * Read ~/.claude.json to extract MCP servers.
   * User-level: top-level `mcpServers` key
   * Project-level: `projects[projectPath].mcpServers`
   */
  private async readAgentJson(): Promise<Record<string, unknown>> {
    try {
      const raw = await fs.readFile(AGENT_JSON, "utf-8");
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  async listServers(projectPath?: string): Promise<McpServer[]> {
    try {
      const data = await this.readAgentJson();
      const servers: McpServer[] = [];

      // User-level servers (top-level mcpServers)
      const userServers = (data.mcpServers || {}) as Record<string, McpServerConfig>;
      for (const [name, config] of Object.entries(userServers)) {
        servers.push(this.configToServer(name, config, "user"));
      }

      // Project-level servers
      if (projectPath) {
        const projects = (data.projects || {}) as Record<string, { mcpServers?: Record<string, McpServerConfig> }>;
        // Normalize both key and lookup path to forward-slashes for cross-platform match
        const normKey = projectPath.replace(/\\/g, "/");
        const projectData = Object.entries(projects).find(
          ([k]) => k.replace(/\\/g, "/") === normKey
        )?.[1];
        if (projectData?.mcpServers) {
          for (const [name, config] of Object.entries(projectData.mcpServers)) {
            // Skip if already added from user level
            if (!servers.some((s) => s.name === name)) {
              servers.push(this.configToServer(name, config, "project"));
            }
          }
        }
      }

      return servers;
    } catch (err) {
      logger.error("Failed to list MCP servers:", err);
      return [];
    }
  }

  private configToServer(name: string, config: McpServerConfig, scope: string): McpServer {
    const transport = config.type || (config.url ? "http" : config.command ? "stdio" : "unknown");
    return {
      name,
      transport,
      url: config.url,
      command: config.command,
      args: config.args,
      scope,
      status: "unknown",
    };
  }

  async addServer(opts: {
    name: string;
    transport: string;
    url?: string;
    command?: string;
    args?: string[];
    scope?: string;
    env?: Record<string, string>;
    headers?: Record<string, string>;
    clientId?: string;
    clientSecret?: string;
    callbackPort?: number;
  }): Promise<void> {
    const safeName = assertSafeCliArg(opts.name, "MCP server name");
    void safeName;
    if (opts.transport) {
      assertSafeCliArg(opts.transport, "transport");
    }
    if (opts.scope) {
      assertSafeCliArg(opts.scope, "scope");
    }
    throw createFeatureDisabledError("MCP CLI 管理");
  }

  async addServerJson(name: string, _json: string, scope?: string): Promise<void> {
    assertSafeCliArg(name, "MCP server name");
    if (scope) {
      assertSafeCliArg(scope, "scope");
    }
    throw createFeatureDisabledError("MCP CLI 管理");
  }

  async removeServer(name: string): Promise<void> {
    assertSafeCliArg(name, "MCP server name");
    throw createFeatureDisabledError("MCP CLI 管理");
  }

  async getServerConfig(
    name: string,
    projectPath?: string
  ): Promise<{ config: McpServerConfig; scope: string } | null> {
    try {
      const data = await this.readAgentJson();

      // Check project-level first
      if (projectPath) {
        const projects = (data.projects || {}) as Record<string, { mcpServers?: Record<string, McpServerConfig> }>;
        const projectData = projects[projectPath]
          || projects[projectPath.replace(/\\/g, "/")]
          || projects[projectPath.replace(/\//g, "\\")];
        if (projectData?.mcpServers?.[name]) {
          // 后端审查④：env 密钥脱敏后再回传
          const masked: McpServerConfig = {
            ...projectData.mcpServers[name],
            env: maskEnvValues(projectData.mcpServers[name].env),
          };
          return { config: masked, scope: "project" };
        }
      }

      // Check user-level
      const userServers = (data.mcpServers || {}) as Record<string, McpServerConfig>;
      if (userServers[name]) {
        // 后端审查④：env 常含密钥 —— 返回前脱敏（对照 system.ts 的 maskEnv）
        const masked: McpServerConfig = {
          ...userServers[name],
          env: maskEnvValues(userServers[name].env),
        };
        return { config: masked, scope: "user" };
      }

      return null;
    } catch {
      return null;
    }
  }

  async updateServerConfig(
    name: string,
    config: McpServerConfig,
    scope: string,
    projectPath?: string
  ): Promise<void> {
    // 后端审查④：~/.claude.json 读-改-写加锁 + 原子写 + 结构校验
    // （旧实现：并发 PATCH 丢更新；写一半断电整份 Claude CLI 配置损坏）
    if (!name || /[\r\n]/.test(name) || name.length > 128) {
      const e = new Error("非法的 MCP server 名称") as Error & { statusCode?: number; code?: string; exposed?: boolean };
      e.statusCode = 400;
      e.code = "INVALID_MCP_NAME";
      e.exposed = true;
      throw e;
    }
    if (!config || typeof config !== "object") {
      const e = new Error("MCP server 配置必须为对象") as Error & { statusCode?: number; code?: string; exposed?: boolean };
      e.statusCode = 400;
      e.code = "INVALID_MCP_CONFIG";
      e.exposed = true;
      throw e;
    }
    /* 后端审查三期（P1-1 自纠）：stdio 型用 command，http/sse 型用 url ——
       二者其一即可；上轮校验强制 command 导致 url 型 MCP 服务器无法保存。 */
    const cfg = config as { command?: unknown; url?: unknown };
    const hasCommand = typeof cfg.command === "string" && (cfg.command as string).trim().length > 0;
    const hasUrl = typeof cfg.url === "string" && (cfg.url as string).trim().length > 0;
    if (!hasCommand && !hasUrl) {
      const e = new Error("MCP server 配置必须包含 command（stdio）或 url（http/sse）字段") as Error & { statusCode?: number; code?: string; exposed?: boolean };
      e.statusCode = 400;
      e.code = "INVALID_MCP_CONFIG";
      e.exposed = true;
      throw e;
    }
    await withFileLock(AGENT_JSON, async () => {
      const data = await this.readAgentJson();

      if (scope === "project" && projectPath) {
        const normalizedPath = projectPath.replace(/\\/g, "/");
        if (!data.projects) data.projects = {};
        const projects = data.projects as Record<string, { mcpServers?: Record<string, McpServerConfig> }>;

        // Find existing project key
        const existingKey = Object.keys(projects).find(
          (k) => k === projectPath || k === normalizedPath || k === projectPath.replace(/\//g, "\\")
        );
        const key = existingKey || normalizedPath;

        if (!projects[key]) projects[key] = {};
        if (!projects[key].mcpServers) projects[key].mcpServers = {};
        projects[key].mcpServers![name] = config;
      } else {
        // User-level
        if (!data.mcpServers) data.mcpServers = {};
        (data.mcpServers as Record<string, McpServerConfig>)[name] = config;
      }

      await atomicWriteFile(AGENT_JSON, JSON.stringify(data, null, 2));
    });
  }

  async importFromDesktop(): Promise<string[]> {
    throw createFeatureDisabledError("Claude Desktop 导入");
  }
}

/** 后端审查④：env 密钥脱敏 —— 值打码为 `sk-***<末4位>` 形式 */
function maskEnvValues(
  env?: Record<string, string>
): Record<string, string> | undefined {
  if (!env) return env;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(k) && v.length > 8) {
      out[k] = `${v.slice(0, 3)}***${v.slice(-4)}`;
    } else {
      out[k] = v;
    }
  }
  return out;
}
