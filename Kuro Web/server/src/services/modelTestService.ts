import net from "net";
import http from "http";
import https from "https";
import { logger } from "../utils/logger.js";
import { DEFAULT_BASE_URL, DEFAULT_MODEL, validateAllowedBaseUrl } from "../utils/llmClient.js";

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

/** TCP-only probe: can we reach host:port within 5 s? */
export function testProxyPort(host: string, port: number): Promise<ProxyTestResult> {
  const start = Date.now();
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });

    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ success: false, latency: Date.now() - start, error: "连接超时（5秒）" });
    }, 5_000);

    socket.on("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ success: true, latency: Date.now() - start });
    });

    socket.on("error", (err) => {
      clearTimeout(timer);
      resolve({ success: false, latency: Date.now() - start, error: err.message });
    });
  });
}

/**
 * Full connectivity test: send HTTP CONNECT through the proxy to api.deepseek.com:443.
 * This verifies the proxy can actually reach the model endpoint, not just that the
 * proxy port itself is open.
 */
export function testProxyConnectivity(
  proxyHost: string,
  proxyPort: number
): Promise<ProxyTestResult> {
  const start = Date.now();
  const target = "api.deepseek.com:443";

  return new Promise((resolve) => {
    const req = http.request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: target,
      headers: {
        Host: target,
        "Proxy-Connection": "keep-alive",
      },
    });

    const timer = setTimeout(() => {
      req.destroy();
      resolve({ success: false, latency: Date.now() - start, error: "连接超时（10秒）" });
    }, 10_000);

    req.on("connect", (res, socket) => {
      clearTimeout(timer);
      socket.destroy();
      req.destroy();
      if (res.statusCode === 200) {
        resolve({ success: true, latency: Date.now() - start });
      } else {
        resolve({
          success: false,
          latency: Date.now() - start,
          error: `代理返回状态码 ${res.statusCode}`,
        });
      }
    });

    req.on("error", (err) => {
      clearTimeout(timer);
      resolve({ success: false, latency: Date.now() - start, error: err.message });
    });

    req.end();
  });
}

export async function testModelConnection(opts: {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  httpProxy?: string;
  httpsProxy?: string;
}): Promise<ModelTestResult> {
  const start = Date.now();

  let baseUrl: string;
  try {
    baseUrl = validateAllowedBaseUrl(opts.baseUrl || DEFAULT_BASE_URL);
  } catch (err) {
    return {
      success: false,
      responseText: "",
      latency: Date.now() - start,
      error: (err as Error).message,
    };
  }
  const model = opts.model || DEFAULT_MODEL;
  const proxy = opts.httpsProxy || opts.httpProxy;

  // 走系统代理时无法用 https.request 的直连路径，这里直接拒绝并给出明确提示，
  // 避免出现「静默失败」的假阴性。
  if (proxy) {
    return {
      success: false,
      responseText: "",
      latency: Date.now() - start,
      error: "暂不支持通过代理测试模型连接，请先关闭代理或改用直连",
    };
  }

  const body = JSON.stringify({
    model,
    messages: [{ role: "user", content: "Hi! Reply with exactly one word: OK" }],
    max_tokens: 8,
    stream: false,
  });

  return new Promise<ModelTestResult>((resolve) => {
    const url = new URL(baseUrl + "/chat/completions");
    const client = url.protocol === "https:" ? https : http;

    const req = client.request(
      {
        host: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname + url.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        timeout: 30_000,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => {
          const latency = Date.now() - start;
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            resolve({
              success: false,
              responseText: "",
              latency,
              error: `接口返回 ${res.statusCode}：${raw.slice(0, 200)}`,
            });
            return;
          }
          try {
            const parsed = JSON.parse(raw) as {
              choices?: { message?: { content?: string } }[];
            };
            const text = (parsed.choices?.[0]?.message?.content ?? "").trim();
            resolve({ success: !!text, responseText: text, latency });
          } catch {
            resolve({
              success: false,
              responseText: "",
              latency,
              error: "响应不是合法 JSON",
            });
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      resolve({
        success: false,
        responseText: "",
        latency: Date.now() - start,
        error: "连接超时（30秒），请检查网络和代理配置",
      });
    });

    req.on("error", (err) => {
      logger.warn(`[modelTest] connection test failed: ${err.message}`);
      resolve({
        success: false,
        responseText: "",
        latency: Date.now() - start,
        error: err.message,
      });
    });

    req.write(body);
    req.end();
  });
}
