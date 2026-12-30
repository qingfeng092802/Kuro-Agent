import { create } from "zustand";
import { api } from "../services/api";

export interface AuthStatus {
  installed: boolean;
  authenticated: boolean;
  authMethod: "oauth" | "apikey" | "none";
  version?: string;
}

export interface ModelTestResult {
  success: boolean;
  responseText: string;
  latency: number;
  error?: string;
}

export interface ProxyTestResult {
  success: boolean;
  latency: number;
  error?: string;
}

export interface AgentInfo {
  installed: boolean;
  version?: string;
  platform: string;
  gitBashAvailable?: boolean;
}

export interface DoctorSection {
  line: string;
  status: "ok" | "error" | "info";
}

export interface KuroConfigView {
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  configPath: string;
}

export interface ProxySettings {
  httpProxy: string;
  httpsProxy: string;
  socksProxy: string;
}

interface SystemState {
  agentInfo: AgentInfo | null;
  infoLoading: boolean;
  doctorResult: DoctorSection[] | null;
  doctorLoading: boolean;
  updateOutput: string | null;
  updateLoading: boolean;
  proxySettings: ProxySettings;
  proxySaving: boolean;
  proxySaveError: string | null;

  // Auth status
  authStatus: AuthStatus | null;
  authStatusLoading: boolean;

  // Claude test (send "Hi" to verify full chain)
  modelTestResult: ModelTestResult | null;
  agentTesting: boolean;

  // Proxy port test
  proxyTestResult: ProxyTestResult | null;
  proxyTesting: boolean;

  // ~/.claude/settings.json env section (legacy proxy compatibility)
  agentSettingsEnv: Record<string, string>;
  agentSettingsSaving: boolean;

  // D3=A: ~/.kuro/config.json single source of truth
  kuroConfig: KuroConfigView | null;
  kuroConfigSaving: boolean;

  // P0 清洗后：内核真实使用的模型名（来自 KURO_MODEL / ~/.kuro/config.json / kuro/.env）
  realModel: string;

  loadRealModel: () => Promise<void>;
  loadKuroConfig: () => Promise<void>;
  saveKuroConfig: (cfg: {
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    clearApiKey?: boolean;
  }) => Promise<KuroConfigView>;

  loadAgentInfo: () => Promise<void>;
  runDoctor: () => Promise<void>;
  runUpdate: () => Promise<void>;
  loadProxy: () => Promise<void>;
  saveProxy: (proxy: ProxySettings) => Promise<void>;
  setProxySettings: (proxy: ProxySettings) => void;

  loadAuthStatus: () => Promise<void>;
  testProxy: (host: string, port: number) => Promise<void>;
  testModel: (opts: { apiKey?: string; baseUrl?: string; model?: string; httpProxy?: string; httpsProxy?: string }) => Promise<ModelTestResult>;
  loadAgentSettings: () => Promise<void>;
  saveAgentSettings: (env: Record<string, string | undefined>) => Promise<void>;
}

export const useSystemStore = create<SystemState>((set) => ({
  agentInfo: null,
  infoLoading: false,
  doctorResult: null,
  doctorLoading: false,
  updateOutput: null,
  updateLoading: false,
  proxySettings: { httpProxy: "", httpsProxy: "", socksProxy: "" },
  proxySaving: false,
  proxySaveError: null,
  authStatus: null,
  authStatusLoading: false,
  modelTestResult: null,
  agentTesting: false,
  proxyTestResult: null,
  proxyTesting: false,
  agentSettingsEnv: {},
  agentSettingsSaving: false,
  kuroConfig: null,
  kuroConfigSaving: false,
  realModel: "deepseek-chat",

  loadRealModel: async () => {
    try {
      const { model } = await api.systemApi.getRealModel();
      set({ realModel: model });
    } catch {
      // 保持默认 deepseek-chat
    }
  },

  loadKuroConfig: async () => {
    try {
      const cfg = await api.systemApi.getKuroConfig();
      set({ kuroConfig: cfg });
    } catch {
      /* ignore */
    }
  },

  saveKuroConfig: async (patch) => {
    set({ kuroConfigSaving: true });
    try {
      const cfg = await api.systemApi.saveKuroConfig(patch);
      set({ kuroConfig: cfg });
      try {
        const { model } = await api.systemApi.getRealModel();
        set({ realModel: model });
      } catch {
        /* ignore */
      }
      return cfg;
    } finally {
      set({ kuroConfigSaving: false });
    }
  },

  loadAgentInfo: async () => {
    set({ infoLoading: true });
    try {
      const info = await api.systemApi.getAgentInfo();
      set({ agentInfo: info });
    } catch {
      set({ agentInfo: { installed: false, platform: "unknown" } });
    } finally {
      set({ infoLoading: false });
    }
  },

  runDoctor: async () => {
    set({ doctorLoading: true, doctorResult: null });
    try {
      const { sections } = await api.systemApi.runDoctor();
      set({ doctorResult: sections });
    } finally {
      set({ doctorLoading: false });
    }
  },

  runUpdate: async () => {
    set({ updateLoading: true, updateOutput: null });
    try {
      const { output } = await api.systemApi.runUpdate();
      set({ updateOutput: output || "更新完成" });
    } catch (err) {
      set({ updateOutput: String(err) });
    } finally {
      set({ updateLoading: false });
    }
  },

  loadProxy: async () => {
    try {
      const proxy = await api.systemApi.getProxy();
      set({ proxySettings: proxy });
    } catch {
      // ignore
    }
  },

  saveProxy: async (proxy) => {
    set({ proxySaving: true, proxySaveError: null });
    // Race against a 10-second timeout so the UI never hangs indefinitely
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("保存超时，请检查后端服务是否正常")), 30_000)
    );
    try {
      await Promise.race([api.systemApi.saveProxy(proxy), timeout]);
      set({ proxySettings: proxy });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ proxySaveError: msg });
      throw err; // re-throw so callers can react
    } finally {
      set({ proxySaving: false });
    }
  },

  setProxySettings: (proxy) => set({ proxySettings: proxy }),

  loadAuthStatus: async () => {
    set({ authStatusLoading: true });
    try {
      const status = await api.systemApi.getAuthStatus();
      set({ authStatus: status });
    } catch {
      set({ authStatus: { installed: false, authenticated: false, authMethod: "none" } });
    } finally {
      set({ authStatusLoading: false });
    }
  },

  testProxy: async (host, port) => {
    set({ proxyTesting: true, proxyTestResult: null });
    try {
      const result = await api.systemApi.testProxy(host, port);
      set({ proxyTestResult: result });
    } catch (err) {
      set({ proxyTestResult: { success: false, latency: 0, error: String(err) } });
    } finally {
      set({ proxyTesting: false });
    }
  },

  testModel: async (opts) => {
    set({ agentTesting: true, modelTestResult: null });
    try {
      const result = await api.systemApi.testModel(opts);
      set({ modelTestResult: result });
      return result;
    } catch (err) {
      const r: ModelTestResult = { success: false, responseText: "", latency: 0, error: String(err) };
      set({ modelTestResult: r });
      return r;
    } finally {
      set({ agentTesting: false });
    }
  },

  loadAgentSettings: async () => {
    try {
      const data = await api.systemApi.getAgentSettings();
      set({ agentSettingsEnv: data.env ?? {} });
    } catch { /* ignore */ }
  },

  saveAgentSettings: async (env) => {
    set({ agentSettingsSaving: true });
    try {
      await api.systemApi.saveAgentSettings(env);
      // Refresh
      const data = await api.systemApi.getAgentSettings();
      set({ agentSettingsEnv: data.env ?? {} });
    } finally {
      set({ agentSettingsSaving: false });
    }
  },
}));
