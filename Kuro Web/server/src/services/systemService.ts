import { readKuroConfigSafe } from "./kuroConfigService.js";
import { kuroDaemonPool, type DaemonStatus } from "./kuroDaemonPool.js";

export interface AuthStatus {
  installed: boolean;
  authenticated: boolean;
  authMethod: "oauth" | "apikey" | "none";
  version?: string;
}

export interface AgentInfo {
  installed: boolean;
  version?: string;
  platform: string;
  gitBashAvailable?: boolean;
  daemon?: DaemonStatus;
}

export interface DoctorSection {
  line: string;
  status: "ok" | "error" | "info";
}

/** D2=A：已切换至 Kuro 自研内核，不再派生外部 `claude` CLI 进程。 */
export class SystemService {
  async getAgentInfo(): Promise<AgentInfo> {
    return {
      installed: false,
      platform: process.platform,
      daemon: kuroDaemonPool.getStatus(),
    };
  }

  async runDoctor(): Promise<DoctorSection[]> {
    return [{ line: "Kuro 自研内核已接管运行，Claude CLI 诊断未启用", status: "info" }];
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const fileCfg = await readKuroConfigSafe();
    const hasKuroKey = Boolean(
      process.env.KURO_API_KEY ||
        process.env.DEEPSEEK_API_KEY ||
        (typeof fileCfg.api_key === "string" && fileCfg.api_key.trim())
    );
    return {
      installed: true,
      authenticated: hasKuroKey,
      authMethod: hasKuroKey ? "apikey" : "none",
    };
  }

  async runUpdate(): Promise<{ success: boolean; output: string }> {
    return {
      success: false,
      output: "Claude CLI 自动更新未启用（Kuro 内核无需外部 CLI）",
    };
  }
}
