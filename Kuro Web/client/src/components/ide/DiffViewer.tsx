import { Check, X, FileCode2 } from "lucide-react";
import type { DiffLine, FileDiff } from "../../stores/diffStore";
import { useDiffStore } from "../../stores/diffStore";

/**
 * 单文件 Diff 视图：
 * - 行级对比（新增绿 / 删除红 低饱和底色）
 * - 每个 hunk 可独立 接受 / 回滚
 * - 文件级 快捷 全部接受 / 全部回滚
 */

interface Props {
  diff: FileDiff;
  /** hunk 被接受时触发（用于真正写入文件；未提供则仅本地标记） */
  onAcceptHunk?: (diff: FileDiff, hunkIndex: number) => void;
  /** hunk 被回滚时触发 */
  onRejectHunk?: (diff: FileDiff, hunkIndex: number) => void;
}

export default function DiffViewer({ diff, onAcceptHunk, onRejectHunk }: Props) {
  const { acceptHunk, rejectHunk } = useDiffStore();

  const handleAccept = (idx: number) => {
    acceptHunk(diff.id, idx);
    onAcceptHunk?.(diff, idx);
  };
  const handleReject = (idx: number) => {
    rejectHunk(diff.id, idx);
    onRejectHunk?.(diff, idx);
  };

  const fileName = diff.filePath.split(/[\\/]/).pop() || diff.filePath;

  return (
    <div className="border border-slate-600/50 rounded-lg overflow-hidden bg-slate-800">
      {/* ── 文件头 ── */}
      <div className="flex items-center justify-between px-3 py-2 bg-slate-750 border-b border-slate-600/50">
        <div className="flex items-center gap-2 min-w-0">
          <FileCode2 size={13} className="text-kuro-azure flex-shrink-0" />
          <span className="text-xs font-mono text-steel-400 truncate" title={diff.filePath}>
            {fileName}
          </span>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <span className="text-[10px] font-mono text-state-success">+{diff.additions}</span>
          <span className="text-[10px] font-mono text-kuro-rose">-{diff.deletions}</span>
          {diff.status !== "pending" && (
            <span className="text-[10px] text-steel-500">
              {diff.status === "applied" ? "已应用" : "已回滚"}
            </span>
          )}
        </div>
      </div>

      {/* ── Hunk 列表 ── */}
      <div className="overflow-x-auto">
        {diff.hunks.map((hunk, hIdx) => (
          <HunkBlock
            key={hIdx}
            hunk={hunk}
            hunkIndex={hIdx}
            onAccept={() => handleAccept(hIdx)}
            onReject={() => handleReject(hIdx)}
          />
        ))}
        {diff.hunks.length === 0 && (
          <div className="px-3 py-4 text-xs text-steel-600 text-center">无变更内容</div>
        )}
      </div>
    </div>
  );
}

/* ── 单个 Hunk：头部(@@ + 操作按钮) + 行 ── */
function HunkBlock({
  hunk,
  hunkIndex,
  onAccept,
  onReject,
}: {
  hunk: FileDiff["hunks"][number];
  hunkIndex: number;
  onAccept: () => void;
  onReject: () => void;
}) {
  return (
    <div>
      {/* Hunk header */}
      <div className="flex items-center justify-between px-3 py-1 bg-charcoal-950/60 border-y border-slate-700/50 group">
        <span className="text-[10px] font-mono text-kuro-azure">
          @@ -{hunk.oldStart} +{hunk.newStart} @@
        </span>
        {hunk.status === "pending" ? (
          <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
            <button
              onClick={onAccept}
              className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-kuro-green
                         border border-kuro-green/30 bg-kuro-green/10 hover:bg-kuro-green/20 transition-colors"
              title="接受此块"
            >
              <Check size={10} /> 接受
            </button>
            <button
              onClick={onReject}
              className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-kuro-rose
                         border border-kuro-rose/30 bg-kuro-rose/10 hover:bg-kuro-rose/20 transition-colors"
              title="回滚此块"
            >
              <X size={10} /> 回滚
            </button>
          </div>
        ) : (
          <span className={`text-[10px] flex items-center gap-1 ${hunk.status === "accepted" ? "text-kuro-green" : "text-steel-600"}`}>
            {hunk.status === "accepted" ? (
              <>
                <Check size={10} /> 已接受
              </>
            ) : (
              "已回滚"
            )}
          </span>
        )}
      </div>

      {/* 行 */}
      <table className="w-full text-[12px] font-mono leading-[1.55]">
        <tbody>
          {hunk.lines.map((line, idx) => (
            <div key={idx} className={line.type === "add" ? "kuro-diff-line-flash" : undefined} style={{ animationDelay: idx * 35 + "ms" }}>
              <DiffRow line={line} />
            </div>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ── 单行：旧行号 | 新行号 | +/- | 内容 ── */
function DiffRow({ line }: { line: DiffLine }) {
  const isAdd = line.type === "add";
  const isRemove = line.type === "remove";

  return (
    <tr
      className={
        isAdd
          ? "diff-add-bg"
          : isRemove
            ? "diff-remove-bg"
            : ""
      }
    >
      <td className="w-10 pr-1.5 text-right select-none text-steel-600 border-r border-slate-700/40 align-top">
        {line.oldNo ?? ""}
      </td>
      <td className="w-10 pr-1.5 text-right select-none text-steel-600 border-r border-slate-700/40 align-top">
        {line.newNo ?? ""}
      </td>
      <td className="w-5 text-center select-none align-top">
        {isAdd ? (
          <span className="text-kuro-green">+</span>
        ) : isRemove ? (
          <span className="text-kuro-rose">-</span>
        ) : (
          <span className="text-steel-600"> </span>
        )}
      </td>
      <td
        className={`pl-1.5 pr-3 whitespace-pre-wrap break-all ${
          isAdd ? "text-kuro-green" : isRemove ? "text-kuro-rose" : "text-steel-400"
        }`}
      >
        {line.content || " "}
      </td>
    </tr>
  );
}
