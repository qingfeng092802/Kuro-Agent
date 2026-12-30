import { useState, useCallback, useEffect, useRef } from "react";
import {
  FileText,
  Pencil,
  FilePlus,
  Terminal,
  Search,
  ScanSearch,
  Square,
  Bot,
  Globe,
  ChevronDown,
  ChevronRight,
  Loader2,
  CheckCircle2,
  XCircle,
  Clock,
  ListTodo,
  ShieldAlert,
  PenTool,
  Camera,
  Plug,
  Check,
  Copy,
  Circle,
  X,
} from "lucide-react";
import type { ToolCall } from "../../types/agent";
import { useChatStore } from "../../stores/chatStore";
import { useUIStore } from "../../stores/uiStore";
import { wsService } from "../../services/websocket";
import { copyText } from "../../utils/clipboard";
import { showToast } from "../shared/Toast";

// ── Tool metadata ───────────────────────────────────────────

const TOOL_META: Record<string, {
  Icon: typeof FileText;
  label: string;
  color: string;
}> = {
  Read:      { Icon: FileText,   label: "Read",       color: "text-text-muted border-hairline bg-surface-app" },
  LS:        { Icon: FileText,   label: "LS",         color: "text-text-muted border-hairline bg-surface-app" },
  Edit:      { Icon: Pencil,     label: "Edit",       color: "text-text-muted border-hairline bg-surface-app" },
  Write:     { Icon: FilePlus,   label: "Write",      color: "text-text-muted border-hairline bg-surface-app" },
  Bash:      { Icon: Terminal,   label: "Bash",       color: "text-text-muted border-hairline bg-surface-app" },
  Glob:      { Icon: Search,     label: "Glob",       color: "text-text-muted border-hairline bg-surface-app" },
  Grep:      { Icon: ScanSearch, label: "Grep",       color: "text-text-muted border-hairline bg-surface-app" },
  Task:      { Icon: Bot,        label: "Task",       color: "text-text-muted border-hairline bg-surface-app" },
  WebFetch:  { Icon: Globe,      label: "WebFetch",   color: "text-text-muted border-hairline bg-surface-app" },
  WebSearch: { Icon: Search,     label: "WebSearch",  color: "text-text-muted border-hairline bg-surface-app" },
  TodoWrite: { Icon: ListTodo,   label: "TodoWrite",  color: "text-text-muted border-hairline bg-surface-app" },
};

const DEFAULT_META = { Icon: Terminal, label: "Tool", color: "text-text-secondary border-hairline-strong bg-inset" };

// ── MCP tool metadata ────────────────────────────────────────

const PENCIL_TOOL_META: Record<string, { Icon: typeof FileText; label: string }> = {
  batch_design:    { Icon: PenTool, label: "Pencil Design" },
  batch_get:       { Icon: Search,  label: "Pencil Read" },
  get_screenshot:  { Icon: Camera,  label: "Pencil Screenshot" },
  get_editor_state: { Icon: PenTool, label: "Pencil Editor" },
  get_guidelines:  { Icon: PenTool, label: "Pencil Guidelines" },
  get_style_guide: { Icon: PenTool, label: "Pencil Style" },
  snapshot_layout: { Icon: PenTool, label: "Pencil Layout" },
  open_document:   { Icon: PenTool, label: "Pencil Open" },
  find_empty_space_on_canvas: { Icon: PenTool, label: "Pencil Space" },
};

function getMcpToolMeta(toolName: string): { Icon: typeof FileText; label: string; color: string } | null {
  if (!toolName.startsWith("mcp__")) return null;

  // mcp__pencil__xxx → namespace="pencil", method="xxx"
  const parts = toolName.split("__");
  const namespace = parts[1] || "";
  const method = parts.slice(2).join("__");

  if (namespace === "pencil") {
    const meta = PENCIL_TOOL_META[method];
    if (meta) return { ...meta, color: "text-pink-400 border-pink-400/20 bg-pink-400/5" };
    // Fallback for unknown pencil methods
    const label = "Pencil: " + method.replace(/_/g, " ");
    return { Icon: PenTool, label, color: "text-pink-400 border-pink-400/20 bg-pink-400/5" };
  }

  // Generic MCP tool
  const label = "MCP: " + namespace;
  return { Icon: Plug, label, color: "text-text-secondary border-hairline-strong bg-inset" };
}

// ── Parameter summary ───────────────────────────────────────

function getToolFilePath(inp: Record<string, unknown>): string {
  return String(inp.file_path || inp.path || "");
}

function getToolSummary(tc: ToolCall): string {
  const inp = tc.toolInput;
  switch (tc.toolName) {
    case "Read": {
      const p = getToolFilePath(inp);
      const offset = inp.offset ? ` :${inp.offset}` : "";
      const limit  = inp.limit  ? `–${Number(inp.offset || 0) + Number(inp.limit)}` : "";
      return p + offset + limit;
    }
    case "LS":
      return getToolFilePath(inp) || ".";
    case "Edit":
    case "Write":
      return getToolFilePath(inp);
    case "Bash":
      return String(inp.description || inp.command || "").slice(0, 80);
    case "Glob":
      return String(inp.pattern || "");
    case "Grep":
      return inp.path
        ? `"${inp.pattern}" in ${inp.path}`
        : `"${inp.pattern}"`;
    case "Task":
      return String(inp.description || inp.prompt || "").slice(0, 60);
    case "WebFetch":
      return String(inp.url || "").replace(/^https?:\/\//, "");
    case "WebSearch":
      return String(inp.query || "");
    case "TodoWrite":
      return `更新任务清单 (${Array.isArray(inp.todos) ? inp.todos.length : "?"} 项)`;
    default: {
      // MCP Pencil tool summaries
      if (tc.toolName === "mcp__pencil__batch_design") {
        const ops = String(inp.operations || "");
        const counts: Record<string, number> = {};
        for (const line of ops.split("\n")) {
          const m = line.match(/^\s*\w+=?\s*([IUCRDMG])\s*\(/);
          if (m) counts[m[1]] = (counts[m[1]] || 0) + 1;
        }
        const labels: Record<string, string> = { I: "插入", C: "复制", U: "更新", R: "替换", D: "删除", M: "移动", G: "图片" };
        const parts = Object.entries(counts).map(([k, v]) => `${labels[k] || k} ${v}`);
        return parts.length ? parts.join(" · ") : "设计操作";
      }
      if (tc.toolName === "mcp__pencil__batch_get") {
        const pats = Array.isArray(inp.patterns) ? inp.patterns.length : 0;
        const ids = Array.isArray(inp.nodeIds) ? inp.nodeIds.length : 0;
        const parts = [];
        if (pats) parts.push(`${pats} 个搜索`);
        if (ids) parts.push(`${ids} 个节点`);
        return parts.length ? parts.join(" + ") : "读取节点";
      }
      if (tc.toolName === "mcp__pencil__get_screenshot") {
        return `截图 ${String(inp.nodeId || "")}`;
      }
      if (tc.toolName === "mcp__pencil__get_editor_state") {
        return "获取编辑器状态";
      }
      if (tc.toolName.startsWith("mcp__pencil__")) {
        return tc.toolName.split("__").slice(2).join("__").replace(/_/g, " ");
      }
      if (tc.toolName.startsWith("mcp__")) {
        const parts = tc.toolName.split("__");
        return `${parts[1]}:${parts.slice(2).join("__")}`;
      }
      return tc.toolName;
    }
  }
}

// ── Diff renderer (Edit tool) ───────────────────────────────

const UNIFIED_HUNK_RE = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m;

function hasUnifiedDiff(text: string): boolean {
  return UNIFIED_HUNK_RE.test(text);
}

function UnifiedDiffView({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  let inDiff = false;
  return (
    <div className="font-mono text-[11px] leading-5 overflow-x-auto overflow-y-auto max-h-60 rounded border border-hairline bg-surface-app">
      <div className="min-w-max py-1">
        {lines.map((line, i) => {
          const isFileHeader = line.startsWith("--- ") || line.startsWith("+++ ");
          const isHunk = line.startsWith("@@");
          if (isFileHeader || isHunk) inDiff = true;
          let cls = "px-2 whitespace-pre ";
          if (isHunk) {
            cls += "bg-inset text-text-muted";
          } else if (isFileHeader) {
            cls += "bg-inset/60 text-text-muted/80";
          } else if (inDiff && line.startsWith("+")) {
            cls += "bg-state-success/10 text-state-success";
          } else if (inDiff && line.startsWith("-")) {
            cls += "bg-state-error/10 text-state-error";
          } else if (!inDiff) {
            cls += "text-text-secondary/90 pb-1 border-b border-hairline/60 mb-0.5";
          } else {
            cls += "text-text-secondary";
          }
          return (
            <div key={i} className={cls}>
              {line || " "}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DiffView({ oldStr, newStr }: { oldStr: string; newStr: string }) {
  const oldLines = oldStr.split("\n");
  const newLines = newStr.split("\n");
  return (
    <div className="font-mono text-[11px] leading-5 overflow-x-auto">
      {oldLines.map((line, i) => (
        <div key={`rm-${i}`} className="flex gap-2 bg-state-error/10 px-2 rounded-sm">
          <span className="text-state-error/60 select-none w-3 flex-shrink-0">−</span>
          <span className="text-state-error/80 whitespace-pre">{line}</span>
        </div>
      ))}
      {newLines.map((line, i) => (
        <div key={`add-${i}`} className="flex gap-2 bg-state-success/10 px-2 rounded-sm">
          <span className="text-state-success/60 select-none w-3 flex-shrink-0">+</span>
          <span className="text-state-success/80 whitespace-pre">{line}</span>
        </div>
      ))}
    </div>
  );
}

// ── Image lightbox ───────────────────────────────────────────

function ImagePreview({ src }: { src: string }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);

  return (
    <>
      <div
        className="rounded-lg overflow-hidden border border-hairline-strong bg-black/20 cursor-zoom-in"
        onClick={() => setOpen(true)}
      >
        <img
          src={src}
          alt="Preview"
          className="max-w-full max-h-[480px] object-contain"
        />
      </div>

      {/* Lightbox overlay */}
      {open && (
        <div
          className="fixed inset-0 z-[999] flex items-center justify-center bg-black/85 backdrop-blur-sm"
          onClick={close}
        >
          <div
            className="relative flex items-center justify-center"
            style={{ width: "80vw", height: "80vh" }}
            onClick={(e) => e.stopPropagation()}
          >
            <img
              src={src}
              alt="Full size"
              className="max-w-full max-h-full object-contain rounded-lg shadow-2xl"
            />
            <button
              onClick={close}
              className="absolute -top-3 -right-3 w-8 h-8 flex items-center justify-center rounded-full bg-inset-hover hover:bg-inset text-gray-50/80 hover:text-mist transition-colors"
              aria-label="关闭大图"
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}
    </>
  );
}

// ── Image detection helpers ──────────────────────────────────
// 注意：Pencil 截图可能返回 MB 级 base64，不能对整个字符串跑正则

function looksLikeImage(s: string): boolean {
  if (!s || s.length < 20) return false;
  // 只检测开头特征，避免全文正则扫描
  const head = s.slice(0, 200);
  return head.includes("data:image/")
    || head.startsWith("iVBOR")
    || head.startsWith("/9j/")
    || head.startsWith("R0lGOD")
    || head.includes('"type":"image"')
    || head.includes('"type": "image"');
}

function extractImageSrc(s: string): string | null {
  if (!s || s.length < 20) return null;
  try {
    const head = s.slice(0, 200);

    // data URL — 找到前缀位置后直接截取到末尾（避免全文正则）
    const dataIdx = head.indexOf("data:image/");
    if (dataIdx !== -1) {
      // 找到 data URL 的结束位置（空格、引号或字符串末尾）
      const start = dataIdx;
      const end = s.indexOf('"', start + 11);
      return end > start ? s.slice(start, end) : s.slice(start);
    }

    // Raw base64 PNG
    if (s.startsWith("iVBOR")) return `data:image/png;base64,${s.trim()}`;
    // Raw base64 JPEG
    if (s.startsWith("/9j/")) return `data:image/jpeg;base64,${s.trim()}`;

    // JSON content block with base64
    if (head.includes('"type"')) {
      const parsed = JSON.parse(s);
      const blocks = Array.isArray(parsed) ? parsed : parsed?.content;
      if (Array.isArray(blocks)) {
        for (const b of blocks) {
          if (b.type === "image" && b.source?.data) {
            return `data:${b.source.media_type || "image/png"};base64,${b.source.data}`;
          }
        }
      }
    }
  } catch { /* parse error — not an image */ }
  return null;
}

// ── Result renderer ─────────────────────────────────────────

function ResultView({ tc }: { tc: ToolCall }) {
  const [copiedFull, setCopiedFull] = useState(false);
  if (!tc.result) return null;

  // Pencil screenshot or generic base64 image
  if (tc.toolName === "mcp__pencil__get_screenshot" || looksLikeImage(tc.result)) {
    const src = extractImageSrc(tc.result);
    if (src) {
      return <ImagePreview src={src} />;
    }
    // 截图工具但无法提取图片 — 显示调试信息帮助诊断
    if (tc.toolName === "mcp__pencil__get_screenshot") {
      return (
        <div className="space-y-1">
          <p className="text-xs text-state-warning">截图数据已返回但无法解析为图片</p>
          <pre className="text-[10px] font-mono text-text-muted whitespace-pre-wrap max-h-24 overflow-y-auto">
            {tc.result.slice(0, 300)}{tc.result.length > 300 ? "…" : ""}
          </pre>
        </div>
      );
    }
  }

  // Edit tool: render unified diff when returned; otherwise fall back to plain text below
  if (tc.toolName === "Edit" && hasUnifiedDiff(tc.result)) {
    return <UnifiedDiffView text={tc.result} />;
  }

  // Write tool: success message
  if (tc.toolName === "Write") {
    const lines = String(tc.toolInput.content || "").split("\n").length;
    return (
      <p className="text-xs text-state-success/80">
        文件已创建（{lines} 行）
      </p>
    );
  }

  // TodoWrite: render task list
  if (tc.toolName === "TodoWrite" && Array.isArray(tc.toolInput.todos)) {
    const todos = tc.toolInput.todos as { content: string; status: string; priority: string }[];
    return (
      <div className="space-y-1">
        {todos.slice(0, 8).map((t, i) => (
          <div key={i} className="flex items-start gap-2 text-xs">
            <span className={
              t.status === "completed" ? "text-state-success" :
              t.status === "in_progress" ? "text-state-warning" : "text-text-muted"
            }>
              {t.status === "completed" ? (
                <CheckCircle2 size={12} />
              ) : t.status === "in_progress" ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Circle size={12} />
              )}
            </span>
            <span className={`${t.status === "completed" ? "line-through text-text-disabled" : "text-text-secondary"}`}>
              {t.content}
            </span>
          </div>
        ))}
        {todos.length > 8 && (
          <p className="text-[10px] text-text-muted">+{todos.length - 8} 更多</p>
        )}
      </div>
    );
  }

  // Default: pre-formatted code block, truncated
  const MAX = 2000;
  const truncated = tc.result.length > MAX;
  const text = truncated
    ? tc.result.slice(0, MAX) + "\n… (已截断)"
    : tc.result;

  return (
    <div className="min-w-0">
      <pre className="text-[11px] font-mono whitespace-pre-wrap text-text-secondary leading-relaxed max-h-60 overflow-y-auto">
        {text}
      </pre>
      {/* P1-23：截断处给一键复制完整输出的回溯入口 */}
      {truncated && (
        <button
          onClick={async () => {
            const ok = await copyText(tc.result ?? "");
            if (ok) {
              setCopiedFull(true);
              setTimeout(() => setCopiedFull(false), 2000);
            }
          }}
          className="mt-1 text-[10px] text-kuro-azure hover:underline flex items-center gap-1"
        >
          {copiedFull ? (
            <>
              <Check size={10} /> 完整输出已复制
            </>
          ) : (
            "复制完整输出"
          )}
        </button>
      )}
    </div>
  );
}

// ── Input view (when result not yet available) ──────────────

const OP_COLORS: Record<string, { label: string; color: string }> = {
  I: { label: "INSERT", color: "text-state-success" },
  C: { label: "COPY",   color: "text-cyan-400" },
  U: { label: "UPDATE", color: "text-blue-400" },
  R: { label: "REPLACE", color: "text-state-warning" },
  D: { label: "DELETE", color: "text-state-error" },
  M: { label: "MOVE",   color: "text-violet-info" },
  G: { label: "IMAGE",  color: "text-pink-400" },
};

function InputView({ tc }: { tc: ToolCall }) {
  // batch_design: show operation list
  if (tc.toolName === "mcp__pencil__batch_design" && tc.toolInput.operations) {
    const lines = String(tc.toolInput.operations).split("\n").filter((l: string) => l.trim());
    return (
      <div className="font-mono text-[11px] leading-5 space-y-0.5 max-h-48 overflow-y-auto">
        {lines.map((line: string, i: number) => {
          const m = line.match(/^\s*(\w+)\s*=?\s*([IUCRDMG])\s*\(/);
          const op = m?.[2] || "";
          const meta = OP_COLORS[op];
          return (
            <div key={i} className="flex gap-2 px-1 rounded-sm hover:bg-inset-hover">
              {meta ? (
                <span className={`${meta.color} w-14 flex-shrink-0 text-[10px] font-bold`}>{meta.label}</span>
              ) : (
                <span className="text-text-muted w-14 flex-shrink-0 text-[10px]">OP</span>
              )}
              <span className="text-text-secondary whitespace-pre truncate">{line.trim()}</span>
            </div>
          );
        })}
      </div>
    );
  }

  // Edit: show diff from input
  if (tc.toolName === "Edit") {
    const oldStr = String(tc.toolInput.old_string || "");
    const newStr = String(tc.toolInput.new_string || "");
    if (oldStr || newStr) {
      return (
        <div className="max-h-48 overflow-y-auto rounded border border-hairline p-2">
          <DiffView oldStr={oldStr} newStr={newStr} />
        </div>
      );
    }
  }

  // Write: show file path and line count
  if (tc.toolName === "Write") {
    const lines = String(tc.toolInput.content || "").split("\n").length;
    return (
      <p className="text-xs text-text-secondary">
        写入 {lines} 行到 <span className="font-mono text-text-primary">{getToolFilePath(tc.toolInput)}</span>
      </p>
    );
  }

  // TodoWrite: render task list from input
  if (tc.toolName === "TodoWrite" && Array.isArray(tc.toolInput.todos)) {
    const todos = tc.toolInput.todos as { content: string; status: string }[];
    return (
      <div className="space-y-1">
        {todos.slice(0, 8).map((t, i) => (
          <div key={i} className="flex items-start gap-2 text-xs">
            <span className={
              t.status === "completed" ? "text-state-success" :
              t.status === "in_progress" ? "text-state-warning" : "text-text-muted"
            }>
              {t.status === "completed" ? (
                <CheckCircle2 size={12} />
              ) : t.status === "in_progress" ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Circle size={12} />
              )}
            </span>
            <span className={t.status === "completed" ? "line-through text-text-disabled" : "text-text-secondary"}>
              {t.content}
            </span>
          </div>
        ))}
        {todos.length > 8 && (
          <p className="text-[10px] text-text-muted">+{todos.length - 8} 更多</p>
        )}
      </div>
    );
  }

  // Bash: show command
  if (tc.toolName === "Bash" && tc.toolInput.command) {
    const command = String(tc.toolInput.command);
    return (
      <BashCommandLine command={command} />
    );
  }

  // Default: show input params as formatted JSON
  const keys = Object.keys(tc.toolInput);
  if (keys.length === 0) return <p className="text-xs text-text-muted">无参数</p>;

  return (
    <pre className="text-[11px] font-mono whitespace-pre-wrap text-text-secondary leading-relaxed max-h-48 overflow-y-auto">
      {JSON.stringify(tc.toolInput, null, 2)}
    </pre>
  );
}

// ── #8 SPEC-UI-26：Bash 命令行悬停复制 ──────────────────────
function BashCommandLine({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="group/bash relative">
      <pre className="text-[11px] font-mono whitespace-pre-wrap text-text-secondary leading-relaxed max-h-32 overflow-y-auto pr-7">
        $ {command}
      </pre>
      <button
        onClick={async () => {
          const ok = await copyText(command);
          if (!ok) return;
          setCopied(true);
          showToast("命令已复制", "success");
          setTimeout(() => setCopied(false), 1200);
        }}
        aria-label="复制命令"
        title="复制命令"
        className="absolute right-1 top-1 p-1 rounded-md text-text-muted opacity-0 group-hover/bash:opacity-100
                   hover:text-text-primary hover:bg-inset-hover transition-all"
      >
        {copied ? <Check size={11} /> : <Copy size={11} />}
      </button>
    </div>
  );
}

// ── Running 计时器（0.1s 精度，触点3） ──────────────────────
function RunningTimer() {
  const [ms, setMs] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const t = setInterval(() => setMs(Date.now() - start), 100);
    return () => clearInterval(t);
  }, []);
  return (
    <span className="font-mono text-[10px] text-text-muted tabular-nums flex-shrink-0">
      {(ms / 1000).toFixed(1)}s
    </span>
  );
}

// ── Status icon ─────────────────────────────────────────────

function StatusIcon({ status }: { status: ToolCall["status"] }) {
  switch (status) {
    case "awaiting_permission":
      return <ShieldAlert size={13} className="text-state-warning animate-pulse flex-shrink-0" />;
    case "running":
      return <Loader2 size={13} className="animate-spin text-state-warning flex-shrink-0" />;
    case "done":
      return <CheckCircle2 size={13} className="text-state-success flex-shrink-0" />;
    case "error":
      return <XCircle size={13} className="text-state-error flex-shrink-0" />;
    default:
      return <Clock size={13} className="text-text-disabled flex-shrink-0" />;
  }
}

// ── Main component ───────────────────────────────────────────

interface Props {
  toolCall: ToolCall;
}

export default function ToolCallCard({ toolCall: tc }: Props) {
  // P1-18：截图卡自动展开，但用户可手动收起（userToggled 后以用户操作为准）
  const isScreenshot = tc.toolName === "mcp__pencil__get_screenshot";
  // QA 三期 P1-2：挂载即为 error 的工具卡默认展开错误日志（失败自动展开，
  // 成功保持折叠）；运行→错误 的转换由下方 status effect 处理
  const [expanded, setExpanded] = useState(tc.status === "error");
  const [userToggled, setUserToggled] = useState(false);
  const autoExpanded =
    (isScreenshot && Boolean(tc.result) && !tc.isError) ||
    (Boolean(tc.isError) && Boolean(tc.result));
  const isOpen = userToggled ? expanded : autoExpanded || expanded;
  const toggle = useCallback(() => {
    setUserToggled(true);
    setExpanded((v) => !v);
  }, []);
  const meta = TOOL_META[tc.toolName] ?? getMcpToolMeta(tc.toolName) ?? DEFAULT_META;
  const { Icon, color } = meta;
  const summary = getToolSummary(tc);
  const hasResult = Boolean(tc.result);
  const isRunning = tc.status === "running";
  const isAwaitingPermission = tc.status === "awaiting_permission";

  // 触点3：running → done 瞬间，胶囊闪一次翠绿脉冲（650ms）
  const prevStatusRef = useRef(tc.status);
  const [completeFlash, setCompleteFlash] = useState(false);
  /* #6 SPEC-UI-26：报错时先震动 460ms，再展开错误输出 */
  const [shake, setShake] = useState(false);
  /* #23 SPEC-UI-26：权限卡点击后原地变状态徽标 */
  const [decision, setDecision] = useState<"once" | "always" | "rejected" | null>(null);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = tc.status;

    if (prev === "running" && tc.status === "done") {
      setCompleteFlash(true);
      /* #7：右栏不在当前 Tab 时，给对应 Tab 记一个红点（diff 结果写入差异页） */
      useUIStore.getState().markTabUnread("diff");
      const t = setTimeout(() => setCompleteFlash(false), 700);
      return () => clearTimeout(t);
    }
    if (prev === "running" && tc.status === "error") {
      setShake(true);
      const t1 = setTimeout(() => setShake(false), 460);
      const t2 = setTimeout(() => { setUserToggled(false); setExpanded(true); }, 620);
      return () => { clearTimeout(t1); clearTimeout(t2); };
    }
  }, [tc.status]);

  // Get the full permission request data (may include decisionReason, hasSuggestions)
  const permData = tc.permissionRequestId
    ? useChatStore.getState().pendingPermissions.get(tc.permissionRequestId)
    : undefined;

  const handlePermission = (decision: "allow" | "deny", alwaysAllow = false) => {
    if (!tc.permissionRequestId) return;
    /* #23 原地变状态徽标：先记住本次决策，再走原有请求链路 */
    setDecision(decision === "allow" ? (alwaysAllow ? "always" : "once") : "rejected");
    wsService.send("permission_response", {
      requestId: tc.permissionRequestId,
      decision,
      ...(alwaysAllow ? { alwaysAllow: true } : {}),
    });
    useChatStore.getState().removePermissionRequest(tc.permissionRequestId);
    useChatStore.getState().updateToolCall(tc.id, {
      status: decision === "allow" ? "running" : "error",
      permissionRequestId: undefined,
      ...(decision === "deny" ? { result: "用户拒绝了此操作", isError: true } : {}),
    });
  };

  return (
    <div
      aria-live="polite" className={`tool-card-enter kuro-hover-lumi border rounded-lg overflow-hidden ${completeFlash ? "kuro-pill-complete-flash" : ""} ${shake ? "kuro-bash-error-shake" : ""} ${
      isAwaitingPermission
        ? "border-state-warning/40 bg-state-warning/5"
        : color
    }`}>
      {/* Running：滑动条纹 + 可中止（Stage2-d，中止会取消整个任务） */}
      {isRunning && (
        <div className="h-7 w-full overflow-hidden flex items-center gap-2 px-3 bg-inset/50 border-b border-hairline/40">
          {/* #9 SPEC-UI-26：三柱声波均衡器替代 ping 圆点 */}
          <span className="eq-wrap text-state-running flex-shrink-0" aria-hidden="true">
            <span className="eq-bar-1" />
            <span className="eq-bar-2" />
            <span className="eq-bar-3" />
          </span>
          <div className="flex-1 h-[3px] progress-shimmer opacity-70 rounded-full" />
          <RunningTimer />
          <button
            onClick={(e) => { e.stopPropagation(); wsService.send("abort", {}); }}
            className="flex items-center gap-1 text-[10px] text-state-error hover:underline flex-shrink-0"
            title="中止整个任务"
          >
            <Square size={10} /> 中止
          </button>
        </div>
      )}

      {/* Permission awaiting indicator */}
      {isAwaitingPermission && (
        <div className="h-[2px] w-full bg-state-warning/40" />
      )}

      {/* Header row — always expandable (show input when result unavailable) */}
      <button
        onClick={toggle}
        aria-expanded={isOpen}
        className="w-full flex items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-current/5"
      >
        <Icon size={13} className="flex-shrink-0 opacity-80" />

        <span className="text-[11px] font-semibold uppercase tracking-wider opacity-70 flex-shrink-0">
          {meta.label}
        </span>

        <span className="flex-1 text-[11px] font-mono truncate opacity-60" title={summary}>
          {summary}
        </span>

        <StatusIcon status={tc.status} />

        {isOpen
          ? <ChevronDown size={12} className="opacity-40 flex-shrink-0 transition-transform duration-200" />
          : <ChevronRight size={12} className="opacity-40 flex-shrink-0 transition-transform duration-200" />
        }
      </button>

      {/* Permission action bar（P1-19：请求 id 丢失时按钮禁用并提示，不再静默） */}
      {/* #23：决策已下 → 原地换成状态徽标，不再显示按钮组 */}
      {decision && (
        <div className="border-t border-hairline px-3 py-2">
          <div
            className={`flex items-center gap-2 text-[11px] font-medium ${
              decision === "rejected" ? "text-kuro-rose" : "text-state-success"
            }`}
          >
            {decision === "rejected" ? (
              <XCircle size={13} className="flex-shrink-0" />
            ) : (
              <CheckCircle2 size={13} className="flex-shrink-0" />
            )}
            <span className="truncate">
              {decision === "once"
                ? "已允许本次操作"
                : decision === "always"
                  ? "已始终允许此类操作"
                  : "已拒绝此操作"}
            </span>
          </div>
        </div>
      )}

      {isAwaitingPermission && !decision && (
        <div className="border-t border-state-warning/20 px-3 py-2 space-y-1.5">
          {/* Reason line (if SDK provided one) */}
          {permData?.decisionReason && (
            <div className="text-[10px] text-text-muted leading-relaxed">
              {permData.decisionReason}
              {permData.blockedPath && (
                <span className="font-mono text-state-warning/70 ml-1">{permData.blockedPath}</span>
              )}
            </div>
          )}
          {/* Action buttons */}
          <div className="flex items-center gap-2">
            <ShieldAlert size={14} className="text-state-warning flex-shrink-0" />
            <span className="text-xs text-state-warning flex-1">
              {tc.permissionRequestId ? "需要确认此操作" : "权限请求已失效，请重试"}
            </span>
            <button
              onClick={() => handlePermission("deny")}
              disabled={!tc.permissionRequestId}
              className="px-2.5 py-1 text-[11px] font-medium rounded-md border border-state-error/30 text-state-error hover:bg-state-error/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              拒绝
            </button>
            <button
              onClick={() => handlePermission("allow")}
              disabled={!tc.permissionRequestId}
              className="px-2.5 py-1 text-[11px] font-medium rounded-md border border-state-success/30 text-state-success hover:bg-state-success/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              允许
            </button>
            {permData?.hasSuggestions && (
              <button
                onClick={() => handlePermission("allow", true)}
                disabled={!tc.permissionRequestId}
                className="px-2.5 py-1 text-[11px] font-medium rounded-md border border-violet-info/30 text-violet-info hover:bg-violet-info/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                总是允许
              </button>
            )}
          </div>
        </div>
      )}

      {/* Expanded content: result if available, otherwise input details */}
      {/* 截图工具有结果时自动展开显示图片（P1-18：仍可手动收起） */}
      {/* Stage2-d：grid-rows 高度过渡 */}
      <div
        className={`grid transition-[grid-template-rows] duration-200 ${
          isOpen ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
        }`}
      >
      <div className="overflow-hidden">
        <div className="border-t border-current/10 px-3 py-2.5">
          {tc.isError ? (
            <div className="border-l-2 border-kuro-rose/60 bg-kuro-rose/5 rounded-r-md pl-2.5 pr-2 py-1.5">
              <div className="flex items-start gap-2">
                <XCircle size={12} className="text-kuro-rose mt-0.5 flex-shrink-0" />
                <pre className="flex-1 text-[11px] font-mono text-kuro-rose/85 whitespace-pre-wrap leading-relaxed max-h-48 overflow-y-auto">
                  {tc.result}
                </pre>
              </div>
            </div>
          ) : hasResult ? (
            <ResultView tc={tc} />
          ) : (
            <InputView tc={tc} />
          )}
        </div>
      </div>
      </div>
    </div>
  );
}
