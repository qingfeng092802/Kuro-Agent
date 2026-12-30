/**
 * One-command launcher for the Kuro Web demo.
 *
 *   node kuro/start-web.mjs
 *
 * Starts the Kuro Web dev servers (:5173 front, :3001 back)
 * with the self-written Kuro core selected. If no API key is present it automatically
 * falls back to KURO_MOCK=1 so the whole UI can be exercised offline.
 *
 * 后端审查接入：本脚本读取 kuro/.env（KURO_API_KEY / KURO_BASE_URL /
 * KURO_MODEL / KURO_PYTHON / KURO_ALLOWED_BASE_URLS）并注入服务端环境——
 * 密钥由 Node 侧经环境变量传给 python 子进程（config.py 的"项目 .env 密钥
 * 忽略"防线不受影响，值走 process.env 优先级）。
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "../Kuro Web");

if (!existsSync(path.join(webRoot, "node_modules"))) {
  console.error(
    "[kuro] 依赖尚未安装。请先在 Web 项目目录执行一次：\n" +
      "  pnpm install --registry=https://registry.npmmirror.com --store-dir \"D:/Kuro Cli/.pnpm-store\""
  );
  process.exit(1);
}

/** 解析 kuro/.env（KEY=VALUE，支持注释与引号） */
function readEnvFile(p) {
  const out = {};
  if (!existsSync(p)) return out;
  try {
    for (const raw of readFileSync(p, "utf-8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const idx = line.indexOf("=");
      const key = line.slice(0, idx).trim();
      let value = line.slice(idx + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (key) out[key] = value;
    }
  } catch { /* ignore */ }
  return out;
}

const fileEnv = readEnvFile(path.join(here, ".env"));

// pnpm 11 runs a deps-status check before every script and refuses to purge
// node_modules without a TTY. CI=true lets that check complete headlessly.
const env = {
  ...process.env,
  CI: "true",
  KURO_ENGINE: "1",
  KURO_ENTRY: path.join(here, "kuro.py"),
};
// 后端审查三期（P1-3）：kuro/.env 只补缺 —— 显式环境变量永远优先
// （与 kuro/src/kuro/config.py「env wins over files」语义对齐，
// 旧实现 fileEnv 整体展开会悄悄压掉 shell 导出的同名变量）。
for (const [k, v] of Object.entries(fileEnv)) {
  if (process.env[k] === undefined) env[k] = v;
}

// python 解释器兜底：Windows 上 PATH 里的 python 可能是应用商店桩
if (!env.KURO_PYTHON) {
  const candidates = [];
  // 后端审查三期（P2）：去掉本机专属路径，探测常见安装位置
  const localProg = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  for (const dir of [
    path.join(localProg, "Programs", "Python"),
    "C:\\Python311", "C:\\Python312", "C:\\Python313",
  ]) {
    for (let minor = 13; minor >= 9; minor--) {
      candidates.push(path.join(dir, `Python${minor}`, "python.exe"));
    }
    candidates.push(path.join(dir, "python.exe"));
  }
  candidates.push(path.join(os.homedir(), "anaconda3", "python.exe"));
  env.KURO_PYTHON = candidates.find((c) => existsSync(c)) || "python";
}

const hasKey = Boolean(env.KURO_API_KEY || env.DEEPSEEK_API_KEY);
if (!hasKey) {
  env.KURO_MOCK = "1";
  console.log("[kuro] 未检测到 API Key，已启用 KURO_MOCK=1（离线协议演示）。");
  console.log("[kuro] 接入真实模型：在 kuro/.env 填 KURO_API_KEY / KURO_BASE_URL / KURO_MODEL（本脚本会自动读取并注入）。");
} else {
  delete env.KURO_MOCK;
  console.log(`[kuro] 已检测到 API Key（${String(env.KURO_API_KEY).slice(0, 8)}***），使用真实模型。`);
  if (env.KURO_BASE_URL) console.log(`[kuro] 接口地址: ${env.KURO_BASE_URL}`);
  if (env.KURO_MODEL) console.log(`[kuro] 模型: ${env.KURO_MODEL}`);
  // base_url 白名单自动扩展：把 KURO_BASE_URL 的主机名追加进允许列表
  if (env.KURO_BASE_URL) {
    try {
      const host = new URL(env.KURO_BASE_URL).hostname.toLowerCase();
      const defaults = "api.deepseek.com,api.openai.com,api.moonshot.cn,api.deepseek.cn";
      const current = env.KURO_ALLOWED_BASE_URLS || defaults;
      if (!current.toLowerCase().split(",").map((s) => s.trim()).includes(host)) {
        env.KURO_ALLOWED_BASE_URLS = `${current},${host}`;
        console.log(`[kuro] 已将 ${host} 追加进 base_url 白名单`);
      }
    } catch { /* 非法 URL 交给 config.py 报错 */ }
  }
  console.log(`[kuro] Python 解释器: ${env.KURO_PYTHON}`);
}

console.log(`[kuro] 内核入口: ${env.KURO_ENTRY}`);
console.log("[kuro] 前端 http://localhost:5173  |  后端 http://localhost:3001\n");

const child = spawn("pnpm", ["dev"], {
  cwd: webRoot,
  env,
  stdio: "inherit",
  shell: true,
});

child.on("exit", (code) => process.exit(code ?? 0));
