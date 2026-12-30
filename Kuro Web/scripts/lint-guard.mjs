/**
 * Lightweight workspace lint guard:
 * - Blocks accidental reintroduction of `spawn("claude"` in server source.
 * - Blocks raw `debugger` statements in client/server source.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const roots = [path.join(webRoot, "server", "src"), path.join(webRoot, "client", "src")];
const issues = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (!/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) continue;
    const content = fs.readFileSync(full, "utf-8");
    const rel = path.relative(webRoot, full);
    if (/^\s*debugger\s*;?\s*$/m.test(content)) {
      issues.push(`${rel}: forbidden debugger statement`);
    }
    if (rel.startsWith("server") && /spawn\(\s*["']claude["']/.test(content)) {
      issues.push(`${rel}: forbidden spawn("claude") call`);
    }
  }
}

for (const dir of roots) {
  if (fs.existsSync(dir)) walk(dir);
}

if (issues.length > 0) {
  console.error("[lint-guard] failed:\n" + issues.join("\n"));
  process.exit(1);
}
console.log("[lint-guard] ok");
