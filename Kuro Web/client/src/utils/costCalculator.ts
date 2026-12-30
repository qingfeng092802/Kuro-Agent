// Pricing per million tokens (approximate, 2026)
const PRICING: Record<string, { input: number; output: number }> = {
  opus: { input: 15, output: 75 },
  sonnet: { input: 3, output: 15 },
  haiku: { input: 0.8, output: 4 },
};

export function estimateCost(
  model: string,
  inputTokens: number,
  outputTokens: number
): number {
  const p = PRICING[model] || PRICING.sonnet;
  return (inputTokens * p.input + outputTokens * p.output) / 1_000_000;
}

/** 计费展示改为人民币（底层估算仍为 USD，按固定汇率换算展示） */
const CNY_PER_USD = 7.2;

export function formatCost(usd: number): string {
  const cny = usd * CNY_PER_USD;
  if (cny < 0.01) return `¥${cny.toFixed(4)}`;
  return `¥${cny.toFixed(2)}`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}
