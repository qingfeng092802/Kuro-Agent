import { useSystemStore } from "../stores/systemStore";
import { useConfigStore } from "../stores/configStore";

export type AgentStatus = "not-installed" | "unauthorized" | "ready";

/**
 * Derive 3-state status of the optional SDK backend (not used by Kuro core).
 *
 * 🔴 not-installed  — backend CLI not found
 * 🟡 unauthorized   — installed but no OAuth / API key
 * 🟢 ready          — installed + authorized (OAuth OR in-memory API key OR domestic base URL)
 */
export function useAgentStatus(): AgentStatus {
  const { agentInfo, authStatus, agentSettingsEnv } = useSystemStore();
  const { apiKey } = useConfigStore();

  // Prefer authStatus (more accurate); fall back to agentInfo.installed
  const installed = authStatus?.installed ?? agentInfo?.installed ?? true;

  if (!installed) return "not-installed";

  const oauthOk   = authStatus?.authMethod === "oauth";
  const apiKeyOk  = authStatus?.authMethod === "apikey";
  const memKeyOk  = !!apiKey;
  const domesticOk = !!agentSettingsEnv.ANTHROPIC_BASE_URL;

  if (oauthOk || apiKeyOk || memKeyOk || domesticOk) return "ready";
  return "unauthorized";
}
