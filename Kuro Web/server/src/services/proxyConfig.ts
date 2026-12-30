import fs from "fs/promises";
import path from "path";
import os from "os";
import { atomicWriteFile, withFileLock } from "../utils/atomicFs.js";

// Stored separately from ~/.claude/settings.json to avoid file-lock
// contention with the Claude Code process on Windows.
function getProxyFile(): string {
  const baseHome = (process.env.KURO_HOME || "").trim() || os.homedir();
  return path.join(baseHome, ".kuro", "proxy.json");
}

export interface ProxyData {
  httpProxy: string;
  httpsProxy: string;
  socksProxy: string;
}

export async function readProxy(): Promise<ProxyData> {
  try {
    const raw = await fs.readFile(getProxyFile(), "utf-8");
    const d = JSON.parse(raw) as Record<string, unknown>;
    return {
      httpProxy: (d.httpProxy as string) || "",
      httpsProxy: (d.httpsProxy as string) || "",
      socksProxy: (d.socksProxy as string) || "",
    };
  } catch {
    return { httpProxy: "", httpsProxy: "", socksProxy: "" };
  }
}

export async function writeProxy(proxy: ProxyData): Promise<void> {
  const proxyFile = getProxyFile();
  await withFileLock(proxyFile, async () => {
    await atomicWriteFile(proxyFile, JSON.stringify(proxy, null, 2));
  });
  // intentional console so the server terminal confirms the exact path used
  console.log(`[proxyConfig] saved → ${proxyFile}`);
}
