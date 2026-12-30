import { Router, type Router as RouterType } from "express";
import { exec } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "path";
import { SystemService } from "../services/systemService.js";
import { readProxy, writeProxy } from "../services/proxyConfig.js";
import {
  readAgentSettings,
  writeAgentSettingsEnv,
} from "../services/agentSettingsService.js";
import {
  readKuroConfigMasked,
  readKuroConfigSafe,
  writeKuroConfig,
} from "../services/kuroConfigService.js";
import { testProxyPort, testProxyConnectivity, testModelConnection } from "../services/modelTestService.js";
import { logger } from "../utils/logger.js";
import { getAgentHome } from "../utils/pathUtils.js";
import { sanitizeError } from "../utils/sanitize.js";

const execAsync = promisify(exec);

const router: RouterType = Router();
const systemService = new SystemService();

// GET /api/system/model — 返回内核实际使用的模型名
// 解析顺序：环境变量 KURO_MODEL → ~/.kuro/config.json → kuro/.env 的 KURO_MODEL → 默认 deepseek-chat
router.get("/model", async (_req, res) => {
  let model = (process.env.KURO_MODEL || "").trim();
  if (!model) {
    const fileCfg = await readKuroConfigSafe();
    if (typeof fileCfg.model === "string" && fileCfg.model.trim()) {
      model = fileCfg.model.trim();
    }
  }
  if (!model) {
    try {
      const envPath = path.resolve(process.cwd(), "..", "..", "kuro", ".env");
      const raw = await fs.readFile(envPath, "utf-8");
      const match = raw.match(/^KURO_MODEL=(.*)$/m);
      if (match) model = match[1].trim().replace(/^["']|["']$/g, "");
    } catch {
      // kuro/.env 不存在或不可读 —— 使用默认值
    }
  }
  res.json({ model: model || "deepseek-chat" });
});

// GET /api/system/kuro-config — 读取 ~/.kuro/config.json（api_key 强制脱敏）
router.get("/kuro-config", async (_req, res) => {
  try {
    const view = await readKuroConfigMasked();
    res.json(view);
  } catch (err) {
    const sc = (err as { statusCode?: number }).statusCode;
    if (sc) {
      return res.status(sc).json({
        code: (err as { code?: string }).code ?? "CONFIG_ERROR",
        error: (err as Error).message,
      });
    }
    logger.error("readKuroConfigMasked failed: " + sanitizeError(String(err)));
    res.status(500).json({ code: "CONFIG_READ_FAILED", error: "Read kuro config failed" });
  }
});

// POST /api/system/kuro-config — 原子写入 ~/.kuro/config.json 并锁定仅当前用户权限
router.post("/kuro-config", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const view = await writeKuroConfig({
      apiKey: body.apiKey as string | undefined,
      baseUrl: body.baseUrl as string | undefined,
      model: body.model as string | undefined,
      clearApiKey: body.clearApiKey === true,
    });
    res.json(view);
  } catch (err) {
    const sc = (err as { statusCode?: number }).statusCode;
    if (sc) {
      return res.status(sc).json({
        code: (err as { code?: string }).code ?? "INVALID_CONFIG",
        error: (err as Error).message,
      });
    }
    logger.error("writeKuroConfig failed: " + sanitizeError(String(err)));
    res.status(500).json({ code: "CONFIG_WRITE_FAILED", error: "Write kuro config failed" });
  }
});


// GET /api/system/claude-info
router.get("/claude-info", async (_req, res) => {
  try {
    const info = await systemService.getAgentInfo();
    res.json(info);
  } catch (err) {
    res.status(500).json({ code: "SYSTEM_ERROR", error: "System operation failed" });
  }
});

// POST /api/system/claude-doctor
router.post("/claude-doctor", async (_req, res) => {
  try {
    const sections = await systemService.runDoctor();
    res.json({ sections });
  } catch (err) {
    res.status(500).json({ code: "SYSTEM_ERROR", error: "System operation failed" });
  }
});

// POST /api/system/claude-update
router.post("/claude-update", async (_req, res) => {
  try {
    const result = await systemService.runUpdate();
    res.json(result);
  } catch (err) {
    res.status(500).json({ code: "SYSTEM_ERROR", error: "System operation failed" });
  }
});

// GET /api/system/proxy — reads from dedicated proxy.json
router.get("/proxy", async (_req, res) => {
  try {
    const proxy = await readProxy();
    res.json(proxy);
  } catch (err) {
    res.status(500).json({ code: "SYSTEM_ERROR", error: "System operation failed" });
  }
});

// GET /api/system/proxy-save —— P0（Rev.2）：已废弃。
// GET 做写操作可被 <img src> 跨站静默触发（改代理 → 窃取 LLM 请求中的 Bearer Key）。
// 请使用 POST /api/system/proxy；此路由仅返回 405 以提示旧客户端。
router.get("/proxy-save", (_req, res) => {
  res.status(405).json({ code: "METHOD_NOT_ALLOWED", error: "Use POST /api/system/proxy" });
});

/** 代理 URL 校验：仅允许 http/https/socks5，且不允许内嵌凭据（防投毒外带） */
function validateProxyUrl(raw: string, label: string): string {
  if (!raw) return "";
  try {
    const u = new URL(raw);
    const okScheme = ["http:", "https:", "socks5:"].includes(u.protocol);
    if (!okScheme) throw new Error(`bad scheme: ${u.protocol}`);
    if (u.username || u.password) throw new Error("credentials in proxy URL are not allowed");
    return raw;
  } catch (err) {
    const e = new Error(`${label}: ${(err as Error).message}`) as Error & { statusCode?: number; code?: string; exposed?: boolean };
    e.statusCode = 400;
    e.code = "INVALID_PROXY";
    e.exposed = true;
    throw e;
  }
}

// POST /api/system/proxy — writes to dedicated proxy.json (not ~/.claude/settings.json)
// Using POST instead of PATCH to avoid Windows proxy/firewall PATCH-method blocking
router.post("/proxy", async (req, res) => {
  try {
    // Defensive parsing: req.body may be undefined if body-parser didn't run
    const body = (req.body ?? {}) as Record<string, unknown>;
    const httpProxy  = validateProxyUrl(typeof body.httpProxy  === "string" ? body.httpProxy  : "", "httpProxy");
    const httpsProxy = validateProxyUrl(typeof body.httpsProxy === "string" ? body.httpsProxy : "", "httpsProxy");
    const socksProxy = validateProxyUrl(typeof body.socksProxy === "string" ? body.socksProxy : "", "socksProxy");
    await writeProxy({ httpProxy, httpsProxy, socksProxy });
    res.json({ success: true });
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode) {
      return res.status((err as { statusCode: number }).statusCode).json({ code: (err as { code?: string }).code, error: (err as Error).message });
    }
    logger.error("writeProxy failed: " + sanitizeError(String(err)));
    res.status(500).json({ code: "PROXY_WRITE_FAILED", error: "Write proxy failed" });
  }
});

// GET /api/system/auth-status
router.get("/auth-status", async (_req, res) => {
  try {
    const status = await systemService.getAuthStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ code: "SYSTEM_ERROR", error: "System operation failed" });
  }
});

// GET /api/system/proxy-test?host=127.0.0.1&port=7890
// Tests whether the HTTP proxy at host:port can reach api.anthropic.com via CONNECT.
// Falls back to a plain TCP probe for SOCKS proxies (when ?mode=tcp).
// P0（Rev.2）：host 限定本机/内网 —— 不再充当公网端口探测跳板
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
}

router.get("/proxy-test", async (req, res) => {
  const host = typeof req.query.host === "string" ? req.query.host : "127.0.0.1";
  const port = parseInt(typeof req.query.port === "string" ? req.query.port : "0", 10);
  const mode = typeof req.query.mode === "string" ? req.query.mode : "connect";
  if (!port || port < 1 || port > 65535) {
    return res.status(400).json({ code: "INVALID_REQUEST", error: "无效端口" });
  }
  if (!isPrivateHost(host)) {
    return res.status(400).json({ code: "INVALID_REQUEST", error: "proxy-test 仅支持本机/内网代理地址" });
  }
  try {
    const result =
      mode === "tcp"
        ? await testProxyPort(host, port)
        : await testProxyConnectivity(host, port);
    res.json(result);
  } catch (err) {
    res.status(500).json({ code: "PROXY_TEST_FAILED", error: "Proxy test failed" });
  }
});

// POST /api/system/claude-test
router.post("/claude-test", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const [proxy, fileCfg] = await Promise.all([readProxy(), readKuroConfigSafe()]);
    const pickStr = (v: unknown): string | undefined =>
      typeof v === "string" && v.trim() ? v.trim() : undefined;
    const result = await testModelConnection({
      apiKey:
        pickStr(body.apiKey) ??
        process.env.KURO_API_KEY ??
        process.env.DEEPSEEK_API_KEY ??
        pickStr(fileCfg.api_key),
      baseUrl:
        pickStr(body.baseUrl) ??
        process.env.KURO_BASE_URL ??
        pickStr(fileCfg.base_url),
      model:
        pickStr(body.model) ??
        process.env.KURO_MODEL ??
        pickStr(fileCfg.model),
      httpProxy:   typeof body.httpProxy  === "string" ? body.httpProxy  : proxy.httpProxy  || undefined,
      httpsProxy:  typeof body.httpsProxy === "string" ? body.httpsProxy : proxy.httpsProxy || undefined,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ code: "SYSTEM_ERROR", error: "System operation failed" });
  }
});

// GET /api/system/claude-settings  — read env section
// P0（Rev.2）：敏感键值脱敏返回 —— GET 不再回传 ANTHROPIC_API_KEY / AUTH_TOKEN 明文
const SENSITIVE_ENV_KEYS = /API_KEY|AUTH_TOKEN|_TOKEN$|SECRET|PASSWORD/i;

function maskEnv(env: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    out[k] = SENSITIVE_ENV_KEYS.test(k) ? (v ? "••••••••（已设置）" : "") : v;
  }
  return out;
}

router.get("/claude-settings", async (_req, res) => {
  try {
    const settings = await readAgentSettings();
    res.json({ env: maskEnv(settings.env ?? {}) });
  } catch (err) {
    logger.error("readAgentSettings failed: " + sanitizeError(String(err)));
    res.status(500).json({ code: "SETTINGS_READ_FAILED", error: "Read settings failed" });
  }
});

// POST /api/system/claude-settings  — write/merge env section
// P0（Rev.2）：键名白名单 —— 不再允许任意 env 键注入（ANTHROPIC_BASE_URL/PATH/API_KEY 等投毒）
const WRITABLE_ENV_KEYS = new Set([
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "no_proxy",
]);

router.post("/claude-settings", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const env = (body.env ?? {}) as Record<string, string | undefined>;
  const rejected = Object.keys(env).filter((k) => !WRITABLE_ENV_KEYS.has(k));
  if (rejected.length > 0) {
    return res.status(400).json({
      code: "ENV_KEY_NOT_ALLOWED",
      error: `以下 env 键不允许写入: ${rejected.join(", ")}`,
    });
  }
  try {
    await writeAgentSettingsEnv(env);
    res.json({ success: true });
  } catch (err) {
    logger.error("writeAgentSettingsEnv failed: " + sanitizeError(String(err)));
    res.status(500).json({ code: "SETTINGS_WRITE_FAILED", error: "Write settings failed" });
  }
});

let folderPickerInFlight: Promise<string | null> | null = null;

// GET /api/system/pick-folder — open native OS folder dialog, return selected path
// Server and client run on the same machine (local tool), so the dialog appears on the user's desktop.
router.get("/pick-folder", async (_req, res) => {
  if (folderPickerInFlight) {
    return res.status(429).json({ code: "PICKER_BUSY", error: "文件夹选择窗口已打开" });
  }
  folderPickerInFlight = (async () => {
    try {
      if (process.platform === "win32") {
        const psScript = [
          "Add-Type -AssemblyName System.Windows.Forms;",
          "[System.Windows.Forms.Application]::EnableVisualStyles();",
          "$d = New-Object System.Windows.Forms.FolderBrowserDialog;",
          "$d.UseDescriptionForTitle = $true;",
          "$d.Description = 'Select Project Folder';",
          "$d.AutoUpgradeEnabled = $true;",
          "$null = $d.ShowDialog();",
          "Write-Output $d.SelectedPath",
        ].join(" ");
        const { stdout } = await execAsync(`powershell -NoProfile -STA -Command "${psScript}"`, {
          timeout: 120_000,
        });
        return stdout.trim() || null;
      }
      if (process.platform === "darwin") {
        const { stdout } = await execAsync(
          `osascript -e 'POSIX path of (choose folder with prompt "Select your project folder")'`,
          { timeout: 120_000 }
        );
        return stdout.trim().replace(/\/$/, "") || null;
      }
      const { stdout } = await execAsync(
        `zenity --file-selection --directory --title="Select Project Folder" 2>/dev/null`,
        { timeout: 120_000 }
      );
      return stdout.trim() || null;
    } catch {
      return null;
    }
  })();
  try {
    const selectedPath = await folderPickerInFlight;
    res.json({ path: selectedPath });
  } finally {
    folderPickerInFlight = null;
  }
});

// GET /api/system/debug-claude-home — dev diagnostic endpoint（P2：仅开发环境开放）
router.get("/debug-claude-home", async (_req, res) => {
  // P2（复验）：开发环境同样默认关闭 —— 必须 KURO_DEBUG=1 才开放
  if (process.env.KURO_DEBUG !== "1") {
    return res.status(404).json({ code: "NOT_FOUND", error: "Not found" });
  }
  try {
    const agentHome = getAgentHome();
    const projectsDir = path.join(agentHome, "projects");
    const projectsDirExists = await fs.access(projectsDir).then(() => true).catch(() => false);
    let projectDirs: string[] = [];
    let sessionCount = 0;

    if (projectsDirExists) {
      projectDirs = await fs.readdir(projectsDir).catch(() => []);
      for (const dir of projectDirs) {
        const files = await fs.readdir(path.join(projectsDir, dir)).catch(() => []);
        sessionCount += files.filter((f) => f.endsWith(".jsonl")).length;
      }
    }

    res.json({
      agentHome,
      projectsDir,
      projectsDirExists,
      projectDirs,
      sessionCount,
    });
  } catch (err) {
    res.status(500).json({ code: "SYSTEM_ERROR", error: "System operation failed" });
  }
});

export default router;
