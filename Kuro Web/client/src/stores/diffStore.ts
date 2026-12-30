import { create } from "zustand";

/* ── Diff 数据模型 ── */
export type DiffLineType = "add" | "remove" | "context";

export interface DiffLine {
  type: DiffLineType;
  content: string;
  oldNo: number | null;  // 删除行/上下文行在旧文件中的行号
  newNo: number | null;  // 新增行/上下文行在新文件中的行号
}

export interface DiffHunk {
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
  /** 该块的处置状态：pending → accepted / rejected */
  status: "pending" | "accepted" | "rejected";
}

export interface FileDiff {
  id: string;
  filePath: string;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  /** 整个文件的处置状态（全部块处置完毕后落定） */
  status: "pending" | "applied" | "rolled-back";
}

interface DiffState {
  diffs: FileDiff[];
  /** 当前在 Diff Tab 中选中的文件 */
  activeDiffId: string | null;

  /** Agent 产出新 diff 时调用（同路径覆盖旧的 pending diff） */
  upsertDiff: (diff: Omit<FileDiff, "id" | "status"> & { id?: string }) => string;
  removeDiff: (id: string) => void;
  clearDiffs: () => void;

  setActiveDiff: (id: string | null) => void;

  /** 逐块处置 */
  setHunkStatus: (diffId: string, hunkIndex: number, status: DiffHunk["status"]) => void;
  acceptHunk: (diffId: string, hunkIndex: number) => void;
  rejectHunk: (diffId: string, hunkIndex: number) => void;
  /** 整文件接受 / 回滚 */
  acceptAll: (diffId: string) => void;
  rejectAll: (diffId: string) => void;
}

/** 由旧/新文件全文构建行级 diff（LCS 对齐，相邻变更聚合成 hunk，context 3 行） */
export function buildFileDiff(
  filePath: string,
  oldContent: string,
  newContent: string
): Omit<FileDiff, "id" | "status"> {
  const oldLines = oldContent.split("\n");
  const newLines = newContent.split("\n");

  // LCS DP 表
  const n = oldLines.length;
  const m = newLines.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  // 回溯生成行序列
  type Row = { type: DiffLineType; old: string | null; new: string | null };
  const rows: Row[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      rows.push({ type: "context", old: oldLines[i], new: newLines[j] });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: "remove", old: oldLines[i], new: null });
      i++;
    } else {
      rows.push({ type: "add", old: null, new: newLines[j] });
      j++;
    }
  }
  while (i < n) { rows.push({ type: "remove", old: oldLines[i], new: null }); i++; }
  while (j < m) { rows.push({ type: "add", old: null, new: newLines[j] }); j++; }

  // 聚合 hunk：以变更行为核心，前后各保留 3 行 context；context 跨 hunk 复用
  const CONTEXT = 3;
  const changedIdx = rows.map((r, idx) => (r.type !== "context" ? idx : -1)).filter((x) => x >= 0);
  const hunks: { start: number; end: number }[] = [];
  for (const ci of changedIdx) {
    const start = Math.max(0, ci - CONTEXT);
    const end = Math.min(rows.length - 1, ci + CONTEXT);
    if (hunks.length && start <= hunks[hunks.length - 1].end + 1) {
      hunks[hunks.length - 1].end = Math.max(hunks[hunks.length - 1].end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  let additions = 0;
  let deletions = 0;
  const outHunks: DiffHunk[] = hunks.map(({ start, end }) => {
    const lines: DiffLine[] = [];
    let oldNo = 0;
    let newNo = 0;
    // 计算起点行号
    for (let k = 0; k < start; k++) {
      if (rows[k].type !== "add") oldNo++;
      if (rows[k].type !== "remove") newNo++;
    }
    for (let k = start; k <= end; k++) {
      const r = rows[k];
      if (r.type === "context") {
        lines.push({ type: "context", content: r.old ?? "", oldNo: ++oldNo, newNo: ++newNo });
      } else if (r.type === "remove") {
        lines.push({ type: "remove", content: r.old ?? "", oldNo: ++oldNo, newNo: null });
        deletions++;
      } else {
        lines.push({ type: "add", content: r.new ?? "", oldNo: null, newNo: ++newNo });
        additions++;
      }
    }
    return {
      oldStart: start + 1,
      newStart: start + 1,
      lines,
      status: "pending" as const,
    };
  });

  return { filePath, additions, deletions, hunks: outHunks };
}

export const useDiffStore = create<DiffState>((set, get) => ({
  diffs: [],
  activeDiffId: null,

  upsertDiff: (diff) => {
    const id = diff.id ?? `diff_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    set((s) => {
      const rest = s.diffs.filter((d) => d.filePath !== diff.filePath || d.status !== "pending");
      const next: FileDiff = {
        id,
        filePath: diff.filePath,
        additions: diff.additions,
        deletions: diff.deletions,
        hunks: diff.hunks.map((h) => ({ ...h, status: "pending" as const })),
        status: "pending",
      };
      return { diffs: [next, ...rest], activeDiffId: id };
    });
    return id;
  },

  removeDiff: (id) =>
    set((s) => ({ diffs: s.diffs.filter((d) => d.id !== id) })),

  clearDiffs: () => set({ diffs: [], activeDiffId: null }),

  setActiveDiff: (id) => set({ activeDiffId: id }),

  setHunkStatus: (diffId, hunkIndex, status) =>
    set((s) => ({
      diffs: s.diffs.map((d) => {
        if (d.id !== diffId) return d;
        const hunks = d.hunks.map((h, idx) => (idx === hunkIndex ? { ...h, status } : h));
        const allDone = hunks.every((h) => h.status !== "pending");
        const anyRejected = hunks.some((h) => h.status === "rejected");
        return {
          ...d,
          hunks,
          status: allDone ? (anyRejected ? "rolled-back" : "applied") : "pending",
        };
      }),
    })),

  acceptHunk: (diffId, hunkIndex) => get().setHunkStatus(diffId, hunkIndex, "accepted"),
  rejectHunk: (diffId, hunkIndex) => get().setHunkStatus(diffId, hunkIndex, "rejected"),

  acceptAll: (diffId) =>
    set((s) => ({
      diffs: s.diffs.map((d) =>
        d.id === diffId
          ? { ...d, hunks: d.hunks.map((h) => ({ ...h, status: "accepted" as const })), status: "applied" }
          : d
      ),
    })),

  rejectAll: (diffId) =>
    set((s) => ({
      diffs: s.diffs.map((d) =>
        d.id === diffId
          ? { ...d, hunks: d.hunks.map((h) => ({ ...h, status: "rejected" as const })), status: "rolled-back" }
          : d
      ),
    })),
}));
