import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import app from "../src/app.js";
import { KuroAgentService } from "../src/services/kuroAgentService.js";
import { chatCompletion } from "../src/utils/llmClient.js";
import { atomicWriteFile } from "../src/utils/atomicFs.js";

const execFileAsync = promisify(execFile);

let server: http.Server;
let baseUrl: string;
let tmpDir: string;
let fakeHome: string;
let projectDir: string;
let envDumpPy: string;
let origKuroHome: string | undefined;
let origKuroEntry: string | undefined;
let origKuroMock: string | undefined;
let origKuroApiKey: string | undefined;
let origKuroBaseUrl: string | undefined;

before(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "kuro-phase1-cfg-"));
  fakeHome = path.join(tmpDir, "home");
  projectDir = path.join(tmpDir, "project");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  envDumpPy = path.join(tmpDir, "env_dump_kuro.py");
  writeFileSync(
    envDumpPy,
    [
      "import json, os, sys",
      "payload = {",
      "  'KURO_MOCK': os.environ.get('KURO_MOCK'),",
      "  'KURO_API_KEY': os.environ.get('KURO_API_KEY'),",
      "  'KURO_BASE_URL': os.environ.get('KURO_BASE_URL'),",
      "  'PYTHONIOENCODING': os.environ.get('PYTHONIOENCODING'),",
      "  'PYTHONUTF8': os.environ.get('PYTHONUTF8'),",
      "  'argv': sys.argv[1:],",
      "}",
      "print(json.dumps({'type': 'run_start', 'model': 'env-check', 'context_window': 64000}), flush=True)",
      "print(json.dumps({'type': 'text_delta', 'text': json.dumps(payload)}), flush=True)",
      "print(json.dumps({'type': 'done', 'total_turns': 1, 'total_tokens': 1, 'usage': {}}), flush=True)",
    ].join("\n"),
    "utf-8",
  );

  origKuroHome = process.env.KURO_HOME;
  origKuroEntry = process.env.KURO_ENTRY;
  origKuroMock = process.env.KURO_MOCK;
  origKuroApiKey = process.env.KURO_API_KEY;
  origKuroBaseUrl = process.env.KURO_BASE_URL;

  process.env.KURO_HOME = fakeHome;
  process.env.KURO_ENTRY = envDumpPy;

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  const restore = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  restore("KURO_HOME", origKuroHome);
  restore("KURO_ENTRY", origKuroEntry);
  restore("KURO_MOCK", origKuroMock);
  restore("KURO_API_KEY", origKuroApiKey);
  restore("KURO_BASE_URL", origKuroBaseUrl);

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("POST/GET /api/system/kuro-config saves ~/.kuro/config.json with owner-only ACL and masks secret", async () => {
  // Invalid baseUrl must return 400
  const badRes = await fetch(`${baseUrl}/api/system/kuro-config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      baseUrl: "https://evil.example.com/v1",
      apiKey: "sk-secret-123456789",
      model: "gpt-4o-mini",
    }),
  });
  assert.equal(badRes.status, 400);

  // Valid save
  const okRes = await fetch(`${baseUrl}/api/system/kuro-config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-real-key-abcdef1234",
      model: "gpt-4o-mini",
    }),
  });
  assert.equal(okRes.status, 200);

  const cfgPath = path.join(fakeHome, ".kuro", "config.json");
  assert.ok(existsSync(cfgPath), "config.json must be written under KURO_HOME/.kuro");

  // Verify OS permissions on written file
  if (process.platform === "win32") {
    const { stdout } = await execFileAsync("icacls", [cfgPath]);
    const user = process.env.USERNAME || os.userInfo().username;
    assert.ok(stdout.includes("(F)"), `expected full control entry in icacls: ${stdout}`);
    assert.ok(stdout.toLowerCase().includes(user.toLowerCase()), `expected current user ${user} in icacls: ${stdout}`);
    assert.doesNotMatch(stdout, /Everyone|BUILTIN\\Users|Authenticated Users/i, `unexpected broad ACL: ${stdout}`);
  } else {
    const stat = await fs.stat(cfgPath);
    assert.equal(stat.mode & 0o777, 0o600);
  }

  // Overwrite update without apiKey must keep existing api_key intact
  const patchRes = await fetch(`${baseUrl}/api/system/kuro-config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o" }),
  });
  assert.equal(patchRes.status, 200);
  const rawAfter = JSON.parse(await fs.readFile(cfgPath, "utf-8")) as Record<string, string>;
  assert.equal(rawAfter.api_key, "sk-real-key-abcdef1234");
  assert.equal(rawAfter.model, "gpt-4o");

  // GET must mask secret and never expose raw key
  const getRes = await fetch(`${baseUrl}/api/system/kuro-config`);
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as Record<string, unknown>;
  assert.equal(getBody.hasApiKey, true);
  assert.equal(getBody.baseUrl, "https://api.openai.com/v1");
  assert.equal(getBody.model, "gpt-4o");
  assert.ok(!JSON.stringify(getBody).includes("sk-real-key-abcdef1234"));
});

test("kuroAgentService clears sticky KURO_MOCK=1 when apiKey exists and preserves baseUrl config precedence", async () => {
  process.env.KURO_MOCK = "1";
  delete process.env.KURO_API_KEY;
  delete process.env.KURO_BASE_URL;

  const service = new KuroAgentService();
  try {
    // Reject disallowed baseUrl before spawning
    await assert.rejects(
      () =>
        service.start({
          prompt: "hi",
          projectPath: projectDir,
          apiKey: "sk-live-key",
          baseUrl: "http://127.0.0.1:8080",
        } as Parameters<KuroAgentService["start"]>[0]),
      /https|允许/,
    );

  // Explicit apiKey + baseUrl clears KURO_MOCK
  const runOutput = await new Promise<Record<string, unknown>>((resolve, reject) => {
    let text = "";
    service.on("assistant_text", (p: { text?: string }) => {
      text += p.text ?? "";
    });
    service.once("error", (e: unknown) => reject(new Error(JSON.stringify(e))));
    service.once("close", () => {
      try {
        resolve(JSON.parse(text) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    service
      .start({
        prompt: "hi",
        projectPath: projectDir,
        apiKey: "sk-live-override",
        baseUrl: "https://api.openai.com/v1",
      } as Parameters<KuroAgentService["start"]>[0])
      .catch(reject);
  });

  assert.equal(runOutput.KURO_MOCK, "0");
  assert.equal(runOutput.KURO_API_KEY, "sk-live-override");
  assert.equal(runOutput.KURO_BASE_URL, "https://api.openai.com/v1");
  assert.equal(runOutput.PYTHONIOENCODING, "utf-8");
  assert.equal(runOutput.PYTHONUTF8, "1");

  // When only ~/.kuro/config.json holds api_key + base_url, no sticky KURO_MOCK=1 and no hardcoded KURO_BASE_URL override
  const cfgPath = path.join(fakeHome, ".kuro", "config.json");
  await atomicWriteFile(
    cfgPath,
    JSON.stringify({ api_key: "sk-from-home-cfg", base_url: "https://api.openai.com/v1", model: "gpt-4o" }),
  );
  const service2 = new KuroAgentService();
  const run2 = await new Promise<Record<string, unknown>>((resolve, reject) => {
    let text = "";
    service2.on("assistant_text", (p: { text?: string }) => {
      text += p.text ?? "";
    });
    service2.once("error", (e: unknown) => reject(new Error(JSON.stringify(e))));
    service2.once("close", () => resolve(JSON.parse(text) as Record<string, unknown>));
    service2
      .start({
        prompt: "hi",
        projectPath: projectDir,
      })
      .catch(reject);
  });
  assert.equal(run2.KURO_MOCK, "0");
  assert.equal(run2.KURO_BASE_URL, null);
  } finally {
    service.abortAll();
  }
});

test("chatCompletion shares baseUrl whitelist guard against SSRF", async () => {
  await assert.rejects(
    () =>
      chatCompletion({
        prompt: "hi",
        apiKey: "sk-test",
        baseUrl: "http://169.254.169.254/latest",
      }),
    /https|允许/,
  );
});

test("D2=A disabled Claude CLI routes return 501 FEATURE_DISABLED / info without spawning claude", async () => {
  const mcpRes = await fetch(`${baseUrl}/api/mcp/servers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "valid_srv", transport: "stdio", command: "node" }),
  });
  assert.equal(mcpRes.status, 501);

  const pluginRes = await fetch(`${baseUrl}/api/plugins/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "valid-plugin" }),
  });
  assert.equal(pluginRes.status, 501);

  const mktRes = await fetch(`${baseUrl}/api/marketplace/update`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(mktRes.status, 501);

  const infoRes = await fetch(`${baseUrl}/api/system/claude-info`);
  assert.equal(infoRes.status, 200);
  const info = (await infoRes.json()) as { installed: boolean };
  assert.equal(info.installed, false);

  const authRes = await fetch(`${baseUrl}/api/system/auth-status`);
  assert.equal(authRes.status, 200);
  const auth = (await authRes.json()) as { authenticated: boolean };
  assert.equal(typeof auth.authenticated, "boolean");
});
