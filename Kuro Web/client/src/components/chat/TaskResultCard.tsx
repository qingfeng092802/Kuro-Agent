import { CheckCircle2, XCircle } from "lucide-react";
import { formatCost } from "../../utils/costCalculator";
import type { TaskResult } from "../../types/agent";

/**
 * 任务结果 —— 单行迷你胶囊（评审整改：原大卡片信息密度过低）。
 * 成功：✓ 任务完成 · 1.2s · 3 轮 · $0.0030 · ↑1,204 ↓567
 * 失败：✕ 任务失败 · ...（is_error=true 时红色态，不再误标绿色"完成"）
 */
export default function TaskResultCard({ result }: { result: TaskResult }) {
  const isError = result.isError === true;
  const hasCost = result.costUsd !== undefined && result.costUsd > 0;
  const hasDuration = result.durationMs !== undefined;
  const hasTurns = result.numTurns !== undefined;
  const hasTokens = result.inputTokens !== undefined;

  const segments: string[] = [];
  if (hasDuration) {
    const ms = result.durationMs!;
    segments.push(ms < 1000 ? `${ms}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s`);
  }
  if (hasTurns) segments.push(`${result.numTurns} 轮`);
  if (hasCost) segments.push(formatCost(result.costUsd!));
  if (hasTokens) {
    segments.push(`↑${result.inputTokens!.toLocaleString("zh-CN")} ↓${(result.outputTokens ?? 0).toLocaleString("zh-CN")}`);
  }

  return (
    <div
      className={`my-1 inline-flex max-w-full items-center gap-1 flex-wrap px-2.5 py-0.5 rounded-full
                 border text-[10px] ${
                   isError
                     ? "border-kuro-rose/30 text-kuro-rose"
                     : "border-slate-600/60 text-steel-500"
                 }`}
      title={isError ? "任务异常结束" : "任务完成"}
    >
      {isError ? (
        <XCircle size={11} className="text-kuro-rose flex-shrink-0" />
      ) : (
        <CheckCircle2 size={11} className="text-state-success flex-shrink-0" />
      )}
      <span className={`font-medium ${isError ? "text-kuro-rose" : "text-state-success"}`}>
        {isError ? "任务失败" : "任务完成"}
      </span>
      {segments.map((s, i) => (
        <span key={i} className="flex items-center gap-1">
          <span className="text-steel-600 select-none">·</span>
          <span className="font-mono text-xs text-gray-400">{s}</span>
        </span>
      ))}
    </div>
  );
}
