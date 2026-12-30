/**
 * SettingsPage — Full-screen settings page (replaces SettingsModal)
 *
 * Layout:
 *   ┌─────────────────────────────────────────┐
 *   │ Header: ← 返回  ⚙ 设置  [status dot]    │
 *   ├─────────────────────────────────────────┤
 *   │ Scrollable content                      │
 *   │  ① Step 1: Kuro 内核配置                     │
 *   │  ② Step 2: 授权 & 模型配置              │
 *   ├─────────────────────────────────────────┤
 *   │ [▸ 命令行]  Mini-terminal drawer        │
 *   └─────────────────────────────────────────┘
 */

import { useEffect, useState } from "react";
import {
  X,
  Settings,
  CheckCircle2,
  Lock,
  Shield,
  Save,
  TerminalSquare,
  Zap,
  Loader2,
  CheckCircle,
  XCircle,
  Eye,
  EyeOff,
  KeyRound,
  Server,
  Globe,
} from "lucide-react";
import { useUIStore } from "../stores/uiStore";
import { useSystemStore } from "../stores/systemStore";
import { useConfigStore } from "../stores/configStore";
import type { EffortLevel } from "../types/agent";

// ─── Types ────────────────────────────────────────────────────────────────────


const EFFORT_LEVELS: { id: EffortLevel; label: string }[] = [
  { id: "high",   label: "高" },
  { id: "medium", label: "中" },
  { id: "low",    label: "低" },
];

// ─── Shared helpers ────────────────────────────────────────────────────────────

function StepIndicator({
  done,
  locked,
  number,
}: {
  done: boolean;
  locked?: boolean;
  number: number;
}) {
  if (locked) {
    return (
      <div className="w-7 h-7 rounded-full border border-hairline-strong bg-inset flex items-center justify-center flex-shrink-0">
        <Lock size={12} className="text-slate-500" />
      </div>
    );
  }
  if (done) {
    return (
      <div className="w-7 h-7 rounded-full border border-emerald-ok/40 bg-emerald-ok/10 flex items-center justify-center flex-shrink-0">
        <CheckCircle2 size={15} className="text-emerald-ok" />
      </div>
    );
  }
  return (
    <div className="w-7 h-7 rounded-full border border-amber-glow/40 bg-amber-glow/10 flex items-center justify-center flex-shrink-0">
      <span className="text-xs font-bold text-amber-glow">{number}</span>
    </div>
  );
}

function SectionTitle({
  icon: Icon,
  label,
  color = "text-slate-400",
}: {
  icon: React.ElementType;
  label: string;
  color?: string;
}) {
  return (
    <div className="flex items-center gap-2 mb-3">
      <Icon size={14} className={color} />
      <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
        {label}
      </span>
    </div>
  );
}

// ─── Proxy Block ───────────────────────────────────────────────────────────────

function ProxyBlock({ stepLabel }: { stepLabel?: string }) {
  const {
    proxySettings, proxySaving, proxySaveError,
    proxyTestResult, proxyTesting,
    saveProxy, setProxySettings, testProxy,
  } = useSystemStore();
  const [saveMsg, setSaveMsg] = useState<string | null>(null);

  async function handleSave() {
    try {
      await saveProxy(proxySettings);
      setSaveMsg("已保存 ✓");
    } catch {
      setSaveMsg(null);
    } finally {
      setTimeout(() => setSaveMsg(null), 4000);
    }
  }

  function handleTest() {
    const raw = proxySettings.httpsProxy || proxySettings.httpProxy;
    if (!raw) return;
    try {
      const url = new URL(raw);
      testProxy(url.hostname, parseInt(url.port || "80", 10));
    } catch {
      // invalid URL — try to parse host:port
      const parts = raw.replace(/^https?:\/\//, "").split(":");
      testProxy(parts[0], parseInt(parts[1] || "7890", 10));
    }
  }

  const canTest = !!(proxySettings.httpsProxy || proxySettings.httpProxy);

  return (
    <section>
      <div className="flex items-center gap-2 mb-3">
        <Shield size={14} className="text-sky-link" />
        <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">代理设置</span>
        {stepLabel && (
          <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-sky-link/10 text-sky-link border border-sky-link/20">
            {stepLabel}
          </span>
        )}
      </div>

      <p className="text-[11px] text-amber-glow/80 mb-3 leading-relaxed">
        ⚠️ 国内用户如需代理，请先保存代理设置。
      </p>

      <div className="space-y-2.5">
        {(["httpProxy", "httpsProxy", "socksProxy"] as const).map((key) => (
          <div key={key}>
            <label className="block text-xs text-slate-400 mb-1">
              {key === "httpProxy" ? "HTTP Proxy" : key === "httpsProxy" ? "HTTPS Proxy" : "SOCKS Proxy"}
              {key === "socksProxy" && (
                <span className="ml-1.5 text-slate-600 font-normal">（可选）</span>
              )}
            </label>
            <input
              type="text"
              value={proxySettings[key]}
              onChange={(e) => setProxySettings({ ...proxySettings, [key]: e.target.value })}
              placeholder={
                key === "socksProxy"
                  ? "socks5://127.0.0.1:1080"
                  : "http://127.0.0.1:7890"
              }
              className="w-full rounded-lg border border-hairline-strong bg-slate-850 px-3 py-2 text-xs text-slate-200 placeholder-steel-500 focus:outline-none focus:border-purple-glow/40 transition-colors font-mono"
            />
          </div>
        ))}

        {/* Quick presets */}
        <div className="flex flex-wrap gap-2 pt-1">
          {[
            { label: "Clash (7890)", http: "http://127.0.0.1:7890", https: "http://127.0.0.1:7890" },
            { label: "V2Ray (10809)", http: "http://127.0.0.1:10809", https: "http://127.0.0.1:10809" },
          ].map((p) => (
            <button
              key={p.label}
              onClick={() => setProxySettings({ httpProxy: p.http, httpsProxy: p.https, socksProxy: "" })}
              className="px-2.5 py-1 rounded-md text-[11px] border border-hairline-strong text-slate-400 hover:bg-inset-hover hover:text-mist transition-colors"
            >
              {p.label}
            </button>
          ))}
          <button
            onClick={() => setProxySettings({ httpProxy: "", httpsProxy: "", socksProxy: "" })}
            className="px-2.5 py-1 rounded-md text-[11px] border border-hairline-strong text-slate-400 hover:bg-inset-hover hover:text-mist transition-colors"
          >
            清空
          </button>
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            onClick={handleSave}
            disabled={proxySaving}
            className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium bg-kuro-green hover:bg-kuro-green-b text-slate-50 transition-colors shadow-sm disabled:opacity-40"
          >
            <Save size={13} />
            {proxySaving ? "保存中..." : "保存代理"}
          </button>

          <button
            onClick={handleTest}
            disabled={!canTest || proxyTesting}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-sky-link/30 bg-sky-link/5 text-sky-link hover:bg-sky-link/10 transition-colors disabled:opacity-40"
          >
            {proxyTesting ? <Loader2 size={12} className="animate-spin" /> : <Zap size={12} />}
            测试代理
          </button>

          {saveMsg && <span className="text-xs text-emerald-ok">{saveMsg}</span>}
          {!proxySaving && proxySaveError && (
            <span className="text-xs text-rose-err">{proxySaveError}</span>
          )}
        </div>

        {/* Test result */}
        {proxyTestResult && (
          <div className={`flex flex-col gap-1 text-xs px-3 py-2 rounded-lg border ${
            proxyTestResult.success
              ? "border-emerald-ok/20 bg-emerald-ok/5"
              : "border-rose-err/20 bg-rose-err/5"
          }`}>
            <div className={`flex items-center gap-2 ${proxyTestResult.success ? "text-emerald-ok" : "text-rose-err"}`}>
              {proxyTestResult.success
                ? <CheckCircle size={12} />
                : <XCircle size={12} />}
              <span>
                {proxyTestResult.success
                  ? `代理可达模型服务（${proxyTestResult.latency}ms）`
                  : `无法通过代理访问模型服务：${proxyTestResult.error}`}
              </span>
            </div>
            {proxyTestResult.success && (
              <span className="text-[10px] text-slate-500 pl-4">
                已通过 HTTP CONNECT 隧道验证 api.anthropic.com:443 可达性
              </span>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

// ─── Step 1: Kuro core status ──────────────────────────────────────────────────
// 自研内核不需要外部 CLI 的检测、安装、更新与 doctor。这里只展示真实的内核说明，
// 并复用原有的代理设置表单（Kuro 调用模型时同样走 HTTP 代理）。
function KuroCoreCard() {
  return (
    <div className="space-y-6">
      <div className="flex items-start gap-3 p-3 rounded-xl border border-emerald-ok/20 bg-emerald-ok/5">
        <CheckCircle size={16} className="text-emerald-ok flex-shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0 space-y-1">
          <div className="text-sm text-slate-200">Kuro 内核已接入</div>
          <div className="text-[11px] text-slate-500 leading-relaxed">
            Python 内核通过 NDJSON 事件流驱动对话与工具调用；模型、API Endpoint 与密钥统一读取
            <code className="mx-1 font-mono text-slate-400">~/.kuro/config.json</code>
            （环境变量优先覆盖），无需安装任何外部 CLI。
          </div>
        </div>
      </div>
      <ProxyBlock />
    </div>
  );
}

// ─── Unified Kuro Model & Key Config (D3=A: ~/.kuro/config.json) ───────────────

const PROVIDER_PRESETS = [
  { label: "DeepSeek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
  { label: "Moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
] as const;

function KuroConfigCard() {
  const {
    proxySettings,
    kuroConfig,
    kuroConfigSaving,
    agentTesting,
    modelTestResult,
    realModel,
    saveKuroConfig,
    testModel,
    loadAuthStatus,
  } = useSystemStore();
  const { apiKey: sessionKey, setApiKey: setSessionKey, effort, setEffort, thinking, setThinking } = useConfigStore();

  const [baseUrl, setBaseUrl] = useState(kuroConfig?.baseUrl ?? "");
  const [model, setModel] = useState(kuroConfig?.model ?? "");
  const [apiKeyInput, setApiKeyInput] = useState(sessionKey);
  const [showKey, setShowKey] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testMsg, setTestMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!kuroConfig) return;
    setBaseUrl(kuroConfig.baseUrl || "");
    setModel(kuroConfig.model || "");
  }, [kuroConfig]);

  async function handleSaveOnly() {
    setSaveError(null);
    setTestMsg(null);
    try {
      const saved = await saveKuroConfig({
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
      });
      if (apiKeyInput.trim()) {
        setSessionKey(apiKeyInput.trim());
        setApiKeyInput("");
      }
      await loadAuthStatus();
      setTestMsg(`✓ 已安全写入 ${saved.configPath}（当前模型: ${saved.model || realModel}）`);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleClearSavedKey() {
    setSaveError(null);
    setTestMsg(null);
    try {
      await saveKuroConfig({ clearApiKey: true });
      setSessionKey("");
      setApiKeyInput("");
      await loadAuthStatus();
      setTestMsg("已清除 ~/.kuro/config.json 中保存的 API Key");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleTestAndSave() {
    setSaveError(null);
    setTestMsg(null);
    const trimmedKey = apiKeyInput.trim();
    const trimmedBase = baseUrl.trim();
    const trimmedModel = model.trim();
    try {
      await saveKuroConfig({
        baseUrl: trimmedBase,
        model: trimmedModel,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      });
      if (trimmedKey) {
        setSessionKey(trimmedKey);
        setApiKeyInput("");
      }
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
      return;
    }

    const result = await testModel({
      apiKey: trimmedKey || undefined,
      baseUrl: trimmedBase || undefined,
      model: trimmedModel || realModel,
      httpProxy: proxySettings.httpProxy || undefined,
      httpsProxy: proxySettings.httpsProxy || undefined,
    });
    if (result.success) {
      setTestMsg(`✓ 已保存并验证通过！回复: "${result.responseText.slice(0, 40)}" (${result.latency}ms)`);
      await loadAuthStatus();
    }
  }

  return (
    <div className="space-y-5">
      <div className="p-3 rounded-xl border border-emerald-ok/20 bg-emerald-ok/5 text-[11px] text-slate-300 leading-relaxed">
        配置保存至 <span className="font-mono text-emerald-ok">~/.kuro/config.json</span>
        （仅当前用户可读权限），填写有效 API Key 后发送消息将自动退出 Mock 模式。
      </div>

      {/* Quick provider presets */}
      <div className="flex flex-wrap gap-2">
        {PROVIDER_PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => {
              setBaseUrl(p.baseUrl);
              setModel(p.model);
            }}
            className="px-2.5 py-1 rounded-md text-[11px] border border-hairline-strong text-slate-400 hover:bg-inset-hover hover:text-mist transition-colors"
          >
            {p.label}
          </button>
        ))}
      </div>

      <section>
        <SectionTitle icon={Globe} label="API 端点（Base URL）" color="text-sky-link" />
        <input
          type="url"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          placeholder="https://api.deepseek.com"
          className="w-full rounded-lg border border-hairline-strong bg-slate-850 px-3 py-2 text-xs text-slate-200 placeholder-steel-500 focus:outline-none focus:border-emerald-ok/40 transition-colors font-mono"
        />
        <p className="mt-1.5 text-[10px] text-slate-600">
          留空恢复默认（https://api.deepseek.com）；仅允许白名单 HTTPS 域名（可通过 KURO_ALLOWED_BASE_URLS 扩展）。
        </p>
      </section>

      <section>
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <KeyRound size={14} className="text-emerald-ok" />
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">API Key</span>
          </div>
          {kuroConfig?.hasApiKey && (
            <div className="flex items-center gap-2 text-[11px]">
              <span className="font-mono text-emerald-ok">已保存: {kuroConfig.apiKeyMasked}</span>
              <button
                type="button"
                onClick={handleClearSavedKey}
                className="text-slate-500 hover:text-rose-err underline transition-colors"
              >
                清除
              </button>
            </div>
          )}
        </div>
        <div className="relative">
          <input
            type={showKey ? "text" : "password"}
            value={apiKeyInput}
            onChange={(e) => setApiKeyInput(e.target.value)}
            placeholder={kuroConfig?.hasApiKey ? "留空保持已保存密钥不变，或输入新密钥覆盖" : "sk-..."}
            className="w-full rounded-lg border border-hairline-strong bg-slate-850 px-3 py-2 pr-10 text-xs text-slate-200 placeholder-steel-500 focus:outline-none focus:border-emerald-ok/40 transition-colors font-mono"
          />
          <button
            type="button"
            onClick={() => setShowKey(!showKey)}
            className="absolute right-2.5 top-2 text-slate-500 hover:text-slate-300 transition-colors"
          >
            {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
        </div>
      </section>

      <section>
        <SectionTitle icon={Server} label="模型名称（Model）" color="text-purple-bright" />
        <input
          type="text"
          value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder={realModel || "deepseek-chat"}
          className="w-full rounded-lg border border-hairline-strong bg-slate-850 px-3 py-2 text-xs text-slate-200 placeholder-steel-500 focus:outline-none focus:border-emerald-ok/40 transition-colors font-mono"
        />
        <div className="text-[10px] text-slate-500 mt-1.5">
          当前生效模型：<span className="font-mono text-mist">{realModel}</span>（环境变量优先于配置文件）
        </div>

        <div className="flex gap-2 mt-3">
          {EFFORT_LEVELS.map((e) => (
            <button
              key={e.id}
              type="button"
              onClick={() => setEffort(e.id)}
              className={`flex-1 py-1.5 rounded-lg text-xs font-medium border transition-all ${
                effort === e.id
                  ? "border-amber-glow/30 bg-amber-glow/10 text-amber-glow"
                  : "border-hairline text-slate-400 hover:bg-inset-hover"
              }`}
            >
              思考{e.label}
            </button>
          ))}
        </div>

        <div className="flex items-center justify-between mt-3">
          <span className="text-xs text-slate-300">扩展思考 (Extended Thinking)</span>
          <button
            type="button"
            onClick={() => setThinking(!thinking)}
            className={`relative w-10 h-5 rounded-full transition-colors ${thinking ? "bg-purple-glow" : "bg-slate-700"}`}
          >
            <span className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform shadow-sm ${thinking ? "translate-x-5" : "translate-x-0"}`} />
          </button>
        </div>
      </section>

      {/* Actions */}
      <div className="pt-2 border-t border-hairline space-y-2">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleSaveOnly}
            disabled={kuroConfigSaving}
            className="px-4 py-2.5 rounded-xl text-xs font-medium border border-hairline-strong text-slate-200 hover:bg-inset-hover transition-colors disabled:opacity-40 flex items-center gap-1.5"
          >
            <Save size={13} />
            仅保存
          </button>
          <button
            type="button"
            onClick={handleTestAndSave}
            disabled={agentTesting || kuroConfigSaving}
            className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-medium bg-kuro-green hover:bg-kuro-green-b text-slate-50 transition-colors shadow-sm disabled:opacity-40"
          >
            {agentTesting || kuroConfigSaving
              ? <><Loader2 size={14} className="animate-spin" />处理中...</>
              : <><Zap size={14} />测试 & 保存</>
            }
          </button>
        </div>
        {saveError && (
          <div className="flex items-start gap-2 text-xs px-3 py-2.5 rounded-lg border border-rose-err/20 bg-rose-err/5 text-rose-err">
            <XCircle size={13} className="mt-0.5 flex-shrink-0" />
            <span>{saveError}</span>
          </div>
        )}
        {(testMsg || modelTestResult) && !saveError && (
          <div className={`flex items-start gap-2 text-xs px-3 py-2.5 rounded-lg border ${
            testMsg || modelTestResult?.success
              ? "border-emerald-ok/20 bg-emerald-ok/5 text-emerald-ok"
              : "border-rose-err/20 bg-rose-err/5 text-rose-err"
          }`}>
            {testMsg || modelTestResult?.success
              ? <CheckCircle size={13} className="mt-0.5 flex-shrink-0" />
              : <XCircle size={13} className="mt-0.5 flex-shrink-0" />
            }
            <span className="leading-relaxed">
              {testMsg ?? (modelTestResult?.error
                ? `错误：${modelTestResult.error}`
                : modelTestResult?.responseText)}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

function Step2AuthCard({ locked }: { locked: boolean }) {
  return (
    <div className={`transition-opacity ${locked ? "opacity-40 pointer-events-none select-none" : ""}`}>
      {locked && (
        <div className="flex items-center gap-2 p-3 rounded-xl border border-hairline bg-inset mb-4">
          <Lock size={14} className="text-slate-500" />
          <span className="text-xs text-slate-500">请先完成第①步</span>
        </div>
      )}
      <KuroConfigCard />
    </div>
  );
}

// ─── Main SettingsPage (modal overlay) ────────────────────────────────────────

export default function SettingsPage() {
  const { setSettingsPageOpen, wsConnected } = useUIStore();
  const { loadAuthStatus, loadKuroConfig, loadRealModel } = useSystemStore();

  useEffect(() => {
    void loadAuthStatus();
    void loadKuroConfig();
    void loadRealModel();
  }, [loadAuthStatus, loadKuroConfig, loadRealModel]);

  // Close on Escape key
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSettingsPageOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setSettingsPageOpen]);

  const step1Done = true;   // Kuro 内核不依赖外部 CLI
  const step2Done = true;   // 配置页始终可编辑

  return (
    /*
     * Absolute overlay — fills exactly the ChatPanel's <main> container.
     * Left sidebar and right panel are NOT affected (they are siblings of <main>).
     */
    <div
      className="absolute inset-0 z-50 flex flex-col overflow-hidden"
      style={{ background: "#FFFFFF" }}
    >
      {/* Ambient glow */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden" style={{ zIndex: 0 }}>
        <div className="absolute rounded-full blur-[120px]"
          style={{ top: "-10%", left: "-5%", width: "50%", height: "50%", background: "rgba(37,99,235,0.06)" }} />
        <div className="absolute rounded-full blur-[80px]"
          style={{ bottom: "-10%", right: "-5%", width: "35%", height: "40%", background: "rgba(37,99,235,0.04)" }} />
      </div>

      {/* ── Header ── */}
      <header className="relative z-10 flex-shrink-0 flex items-center justify-between px-6 py-4 border-b border-hairline glass-panel">
        <div className="flex items-center gap-2.5">
          <Settings size={15} className="text-amber-glow" />
          <h1 className="text-sm font-semibold text-slate-200 font-display">设置</h1>
        </div>

        <div className="flex items-center gap-4">
          {/* Kuro 内核状态：来自真实 WebSocket 连接，不编造版本号 */}
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <div className={`w-2 h-2 rounded-full flex-shrink-0 ${wsConnected ? "bg-emerald-ok" : "bg-rose-err"}`} />
            <span>Kuro Agent：{wsConnected ? "已连接" : "未连接"}</span>
          </div>

          {/* X close button */}
          <button
            onClick={() => setSettingsPageOpen(false)}
            className="p-1.5 rounded-lg text-slate-500 hover:text-mist hover:bg-inset-hover border border-hairline transition-colors"
            title="关闭 (Esc)"
          >
            <X size={14} />
          </button>
        </div>
      </header>

      {/* ── Scrollable content ── */}
      <div className="relative z-10 flex-1 overflow-y-auto kuro-scroll-thin">
        <div className="max-w-2xl mx-auto px-6 py-7 space-y-5">

          {/* Terminal hint */}
          <div className="flex items-center gap-2.5 px-4 py-3 rounded-xl border border-hairline bg-inset">
            <TerminalSquare size={14} className="text-amber-glow flex-shrink-0" />
            <p className="text-[11px] text-slate-400 leading-relaxed">
              需要执行命令行操作？关闭本页回到主界面后，可打开右栏的
              <span className="text-amber-glow font-medium">「终端」</span>
              标签页（完整交互式 PTY 终端）。
            </p>
          </div>

          {/* Step 1 */}
          <div className={`rounded-2xl border p-5 ${
            step1Done
              ? "border-emerald-ok/15 bg-emerald-ok/[0.03]"
              : "border-amber-glow/20 bg-amber-glow/[0.03]"
          }`}>
            <div className="flex items-center gap-3 mb-4">
              <StepIndicator done={step1Done} number={1} />
              <div>
                <h2 className="text-sm font-semibold text-slate-200 font-display">
                  Kuro 内核配置
                </h2>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  {step1Done ? "内核已就绪" : "Python 内核 · NDJSON 事件流"}
                </p>
              </div>
            </div>
            <KuroCoreCard />
          </div>

          {/* Step 2 */}
          <div className={`rounded-2xl border p-5 ${
            !step1Done
              ? "border-hairline"
              : step2Done
                ? "border-emerald-ok/15 bg-emerald-ok/[0.03]"
                : "border-purple-bright/20 bg-purple-glow/[0.03]"
          }`}>
            <div className="flex items-center gap-3 mb-4">
              <StepIndicator done={step2Done} locked={!step1Done} number={2} />
              <div>
                <h2 className={`text-sm font-semibold font-display ${!step1Done ? "text-slate-500" : "text-slate-200"}`}>
                  授权 & 模型配置
                </h2>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  {!step1Done
                    ? "完成第①步后解锁"
                    : step2Done
                      ? "已配置 — 随时可修改"
                      : "配置 API Key 或切换模型"}
                </p>
              </div>
            </div>
            <Step2AuthCard locked={!step1Done} />
          </div>

        </div>
      </div>
    </div>
  );
}
