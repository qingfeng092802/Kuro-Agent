import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronLeft, ChevronRight, Activity, Puzzle, Bot,
  TerminalSquare, Plus, X, Maximize2, Minimize2, ChevronDown, ChevronUp,
  Eye, FolderTree, GitCompareArrows, CheckCheck, Undo2, FileCode2,
  CheckCircle2, Loader2, Clock, BarChart2, Coins, RotateCcw, ListChecks, Wrench,
  Plug, Zap, Package, Brain, Webhook, AlertTriangle,
} from "lucide-react";
import ErrorBoundary from "../shared/ErrorBoundary";
import { useUIStore, type RightSidebarTab } from "../../stores/uiStore";
import { useDiffStore } from "../../stores/diffStore";
import { useMediaQuery } from "../../hooks/useMediaQuery";

/* ── QA 三期（方案 1）：Tab 局部兜底 —— 单个 tab 崩溃不再触发 App 级整屏错误 ── */
function TabBoundary({ tab, children }: { tab: string; children: ReactNode }) {
  return (
    <ErrorBoundary
      scope={`right-panel-${tab}`}
      fallback={
        <div className="flex-1 flex flex-col items-center justify-center gap-2 py-10 text-text-muted select-none">
          <AlertTriangle size={20} className="text-state-warning" />
          <span className="text-xs">此面板加载失败，切换 Tab 后重试</span>
        </div>
      }>
      {children}
    </ErrorBoundary>
  );
}
import SkillsManager from "../manage/SkillsManager";
import MemoryManager from "../manage/MemoryManager";
import AgentManager from "../agent/AgentManager";
import SubAgentTree from "../agent/SubAgentTree";
import BackgroundTasks from "../agent/BackgroundTasks";
import WorkflowManager from "../agent/WorkflowManager";
import TeamPanel from "../agent/TeamPanel";
import { useAgentStore } from "../../stores/agentStore";
import { useChatStore } from "../../stores/chatStore";
import { useFileStore } from "../../stores/fileStore";
import type { ToolCall, TaskResult } from "../../types/agent";
import XTerminal from "../shared/XTerminal";
import CodeViewer from "../ide/CodeViewer";
import FileTree from "../ide/FileTree";
import DiffViewer from "../ide/DiffViewer";

/* ── 主 Tab（Codex 四栏） ── */
const TABS: { id: RightSidebarTab; label: string; icon: typeof Activity }[] = [
  { id: "preview",  label: "预览", icon: Eye },
  { id: "files",    label: "文件", icon: FolderTree },
  { id: "diff",     label: "差异", icon: GitCompareArrows },
  { id: "terminal", label: "终端", icon: TerminalSquare },
];

/* ── 旧功能入口（图标 Tab，保留既有能力） ── */
const LEGACY_TABS: { id: RightSidebarTab; label: string; icon: typeof Activity }[] = [
  { id: "monitor",    label: "监控",          icon: Activity },
  { id: "extensions", label: "扩展",          icon: Puzzle },
  { id: "agent",      label: "Agent",         icon: Bot },
];

/* ── Terminal tab type ── */
interface TerminalTab {
  id: string;
  label: string;
}

/* ── 右栏宽度边界：渲染与拖拽共用同一对常量 ── */
const RP_MIN = 280;
const RP_MAX = 720;

/** 宽屏停靠与窄屏抽屉共用的顶部 Tab 栏：保证 380px 下全量可见，极窄时右端关闭钮永不裁切 */
function RightPanelTabBar({
  rightSidebarTab,
  setRightSidebarTab,
  unreadTabs,
  isDrawer,
  onClose,
}: {
  rightSidebarTab: RightSidebarTab;
  setRightSidebarTab: (tab: RightSidebarTab) => void;
  unreadTabs: Record<string, boolean>;
  isDrawer?: boolean;
  onClose: () => void;
}) {
  return (
    <div className="flex items-center px-2 border-b border-slate-700/60 flex-shrink-0 bg-slate-800 gap-1">
      <div className="flex items-center gap-0.5 min-w-0 flex-1 overflow-x-auto kuro-scrollbar-none">
        {TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            onClick={() => setRightSidebarTab(id)}
            className={`relative flex items-center gap-1 px-2 h-11 text-[12.5px] font-medium whitespace-nowrap flex-shrink-0 transition-all border-b-2 -mb-px ${
              rightSidebarTab === id ? "tab-active" : "tab-inactive"
            }`}
          >
            <Icon size={13} />
            <span className="whitespace-nowrap">{label}</span>
            {!isDrawer && unreadTabs[id] && rightSidebarTab !== id && (
              <span className="kuro-tab-dot" aria-label="有新内容" />
            )}
          </button>
        ))}
      </div>

      <div className="flex items-center gap-0.5 flex-shrink-0">
        {LEGACY_TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            onClick={() => setRightSidebarTab(id)}
            className={`p-1.5 rounded-md transition-colors ${
              rightSidebarTab === id
                ? "text-kuro-azure bg-kuro-azure/10"
                : "text-steel-600 hover:text-steel-400 hover:bg-slate-700/50"
            }`}
            title={label}
          >
            <Icon size={14} />
          </button>
        ))}
        {isDrawer && (
          <button
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-inset-hover text-steel-600 hover:text-mist transition-colors"
            title="关闭抽屉"
            aria-label="关闭右侧面板"
          >
            <X size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

export default function RightPanel() {
  const {
    rightPanelOpen, setRightPanelOpen,
    rightPanelWidth, setRightPanelWidth,
    rightSidebarTab, setRightSidebarTab,
    unreadTabs,
    terminalOpen, terminalHeight, toggleTerminal, setTerminalHeight,
    termMaximized, setTermMaximized,
    projectPath,
  } = useUIStore();

  const isDragging     = useRef(false);
  const isNarrow = useMediaQuery("(max-width: 1279px)");

  /* ── P0-1：窄屏抽屉用**独立**的本地开关 ──
     此前窄屏抽屉直接读写 store 的 rightPanelOpen，而 AppLayout 的媒体查询
     effect 会在窄屏下把它设回 false —— 于是"点了就关"，抽屉永远打不开。
     现在：宽度<1280px 时抽屉由 drawerOpen 掌舵，store 的 rightPanelOpen 只作为
     "外部希望看到右栏"的意图（工具调用/点文件自动滑出）单向同步过来。 */
  const [drawerOpen, setDrawerOpen] = useState(false);
  useEffect(() => {
    if (isNarrow && rightPanelOpen) setDrawerOpen(true);
  }, [isNarrow, rightPanelOpen]);
  /* 回到宽屏时抽屉必须归零，避免下次缩窄自动弹出 */
  useEffect(() => {
    if (!isNarrow) setDrawerOpen(false);
  }, [isNarrow]);

  /* 抽屉处于覆盖模式时的开关：窄屏只动本地状态 */
  const openNarrowDrawer  = useCallback(() => setDrawerOpen(true), []);
  const closeNarrowDrawer = useCallback(() => setDrawerOpen(false), []);

  /* ── P0-1：顶栏那顆开关在窄屏派发事件过来，切换抽屉 ── */
  useEffect(() => {
    if (!isNarrow) return;
    const onToggle = () => setDrawerOpen((v) => !v);
    window.addEventListener("kuro:toggle-right-panel", onToggle);
    return () => window.removeEventListener("kuro:toggle-right-panel", onToggle);
  }, [isNarrow]);

  /* ── P0-1：抽屉态支持 Esc 关闭（键盘可达，不必非得找那颗 X） ── */
  useEffect(() => {
    if (!isNarrow || !drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isNarrow, drawerOpen]);

  /* ── Drag resize (left edge) ── */
  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      isDragging.current = true;
      const startX = e.clientX;
      const startW = rightPanelWidth;

      const onMouseMove = (ev: MouseEvent) => {
        const delta = startX - ev.clientX; // drag left → wider
        /* P1-14：与下方 style 的 minWidth 保持一致，不再一边 220 一边 300 */
        setRightPanelWidth(Math.min(RP_MAX, Math.max(RP_MIN, startW + delta)));
      };
      const onMouseUp = () => {
        isDragging.current = false;
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
      };
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    },
    [rightPanelWidth, setRightPanelWidth]
  );

  /* ── Collapsed state ──
     P0-1：窄屏此前 return null —— 右栏收起后整个入口消失，用户没有任何办法
     重新打开它（顶栏那颗按钮也直接写 store，会被媒体查询 effect 立刻收回）。
     现在窄屏同样保留这条 28px 竖把手作为唯一入口。 */
  if (!isNarrow && !rightPanelOpen) {
    return (
      <button
        onClick={() => setRightPanelOpen(true)}
        className="w-7 flex-shrink-0 flex items-center justify-center border-l border-slate-700/50
                   bg-slate-800/40 text-steel-500 hover:text-kuro-green transition-all z-10"
        title="展开右侧面板"
      >
        <ChevronLeft size={14} />
      </button>
    );
  }

  /* 窄屏且抽屉未打开 → 渲染竖把手（不占正文宽度） */
  if (isNarrow && !drawerOpen) {
    return (
      <button
        onClick={openNarrowDrawer}
        className="w-7 flex-shrink-0 flex items-center justify-center border-l border-hairline
                   bg-surface-panel text-text-muted hover:text-text-primary hover:bg-inset-hover
                   transition-colors z-10"
        title="展开右侧面板"
        aria-label="展开右侧面板"
        aria-expanded={false}
      >
        <ChevronLeft size={14} />
      </button>
    );
  }

  /* ── Stage2-a：<1280px 覆盖式抽屉（不挤压中栏） ── */
  if (isNarrow) {
    return (
      <>
        <div
          className="fixed inset-0 top-11 z-30 bg-mist/25"
          onClick={closeNarrowDrawer}
          aria-hidden
        />
        <aside
          className="fixed top-11 right-0 bottom-0 z-40 flex flex-col overflow-hidden
                     bg-surface-app border-l border-hairline-strong shadow-2xl kuro-msg-enter"
          style={{ width: "min(380px, 92vw)" }}
          role="dialog"
          aria-modal="true"
          aria-label="右侧工作区"
        >
          <RightPanelTabBar
            rightSidebarTab={rightSidebarTab}
            setRightSidebarTab={setRightSidebarTab}
            unreadTabs={unreadTabs}
            isDrawer
            onClose={closeNarrowDrawer}
          />

          {/* Tab content */}
          <div className="flex-1 overflow-hidden flex flex-col min-h-0">
            {rightSidebarTab === "preview"  && <TabBoundary tab="preview"><PreviewPanel /></TabBoundary>}
            {rightSidebarTab === "files"    && <TabBoundary tab="files"><FilesPanel /></TabBoundary>}
            {rightSidebarTab === "diff"     && <TabBoundary tab="diff"><DiffPanel /></TabBoundary>}
            {rightSidebarTab === "terminal" && <TabBoundary tab="terminal"><EmbeddedTerminal
              projectPath={projectPath}
              terminalHeight={terminalHeight}
              setTerminalHeight={setTerminalHeight}
              toggleTerminal={toggleTerminal}
              terminalOpen={true}
              maximized={false}
              setMaximized={setTermMaximized}
              variant="tab"
            /></TabBoundary>}
            {rightSidebarTab === "monitor"    && <TabBoundary tab="monitor"><LiveMonitorPanel /></TabBoundary>}
            {rightSidebarTab === "extensions" && <TabBoundary tab="extensions"><ExtensionsPanel /></TabBoundary>}
            {rightSidebarTab === "agent"      && <TabBoundary tab="agent"><AgentPanel /></TabBoundary>}
          </div>
        </aside>
      </>
    );
  }

  return (
    <aside
      className="flex-shrink-0 relative overflow-hidden panel-transition z-10
                 bg-slate-800 border-l border-slate-700/60 flex flex-col"
      style={{ width: rightPanelWidth, minWidth: RP_MIN, maxWidth: RP_MAX }}
    >
      {/* ── Drag handle — absolute overlay on left edge (no layout gap) ── */}
      <div
        className="absolute inset-y-0 left-0 w-[5px] cursor-ew-resize z-20 hover:bg-inset-hover transition-colors"
        onMouseDown={handleMouseDown}
      />

      {/* ── P0-4：最大化时只渲染终端本体（头部自带还原按钮），永远有退出路径 ── */}
      {termMaximized ? (
        <EmbeddedTerminal
          projectPath={projectPath}
          terminalHeight={terminalHeight}
          setTerminalHeight={setTerminalHeight}
          toggleTerminal={toggleTerminal}
          terminalOpen={true}
          maximized={true}
          setMaximized={setTermMaximized}
          variant="drawer"
        />
      ) : (
        <>
          <RightPanelTabBar
            rightSidebarTab={rightSidebarTab}
            setRightSidebarTab={setRightSidebarTab}
            unreadTabs={unreadTabs}
            onClose={() => setRightPanelOpen(false)}
          />

          {/* ── Tab content ── */}
          <div className="flex-1 overflow-hidden flex flex-col min-h-0">
            {rightSidebarTab === "preview"  && <TabBoundary tab="preview"><PreviewPanel /></TabBoundary>}
            {rightSidebarTab === "files"    && <TabBoundary tab="files"><FilesPanel /></TabBoundary>}
            {rightSidebarTab === "diff"     && <TabBoundary tab="diff"><DiffPanel /></TabBoundary>}
            {rightSidebarTab === "terminal" && <TabBoundary tab="terminal"><EmbeddedTerminal
              projectPath={projectPath}
              terminalHeight={terminalHeight}
              setTerminalHeight={setTerminalHeight}
              toggleTerminal={toggleTerminal}
              terminalOpen={true}
              maximized={false}
              setMaximized={setTermMaximized}
              variant="tab"
            /></TabBoundary>}
            {rightSidebarTab === "monitor"    && <TabBoundary tab="monitor"><LiveMonitorPanel /></TabBoundary>}
            {rightSidebarTab === "extensions" && <TabBoundary tab="extensions"><ExtensionsPanel /></TabBoundary>}
            {rightSidebarTab === "agent"      && <TabBoundary tab="agent"><AgentPanel /></TabBoundary>}
          </div>

          {/* ── Embedded terminal drawer（非终端 Tab 时保留底部抽屉入口） ── */}
          {rightSidebarTab !== "terminal" && (
            <EmbeddedTerminal
              projectPath={projectPath}
              terminalHeight={terminalHeight}
              setTerminalHeight={setTerminalHeight}
              toggleTerminal={toggleTerminal}
              terminalOpen={terminalOpen}
              maximized={false}
              setMaximized={setTermMaximized}
              variant="drawer"
            />
          )}
        </>
      )}
    </aside>
  );
}

/* ════════════════════════════════════════════
   主 Tab 面板
   ════════════════════════════════════════════ */

/* ── Preview：文件预览（CodeViewer 直读 fileStore） ── */
function PreviewPanel() {
  const { openFilePath } = useFileStore();
  const { setRightSidebarTab } = useUIStore();

  return (
    <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
      {openFilePath ? (
        <CodeViewer />
      ) : (
        <EmptyState
          icon={<FileCode2 size={22} className="text-steel-600" />}
          title="无打开的文件"
          hint="在「文件」Tab 中点击文件，或在对话中让 Agent 打开一个文件"
          action={{ label: "浏览文件树", onClick: () => setRightSidebarTab("files") }}
        />
      )}
    </div>
  );
}

/* ── Files：文件树（点击 → Preview 打开） ── */
function FilesPanel() {
  const { setRightSidebarTab } = useUIStore();
  const { openFile } = useFileStore();

  const handleOpen = useCallback(
    (path: string) => {
      openFile(path);
      setRightSidebarTab("preview");
    },
    [openFile, setRightSidebarTab]
  );

  return (
    <div className="flex-1 min-h-0 overflow-y-auto py-1">
      <FileTree onFileClickOverride={handleOpen} />
    </div>
  );
}

/* ── Diff：变更列表 + 逐块接受/回滚 ── */
function DiffPanel() {
  const { diffs, activeDiffId, setActiveDiff, acceptAll, rejectAll } = useDiffStore();
  const setPrefillInput = useUIStore((s) => s.setPrefillInput);

  if (diffs.length === 0) {
    return (
      <EmptyState
        icon={<GitCompareArrows size={22} className="text-steel-600" />}
        title="暂无待审变更"
        hint="Agent 修改文件后，变更块会出现在这里供你逐块接受或回滚"
        action={{
          label: "给 Agent 派一个小任务试试",
          onClick: () => useUIStore.getState().setPrefillInput("请对项目做一个小改动（如修复一个文案），完成后展示 diff 供我审查"),
        }}
      />
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
      {diffs.map((d) => (
        <div key={d.id} className="space-y-1.5">
          {/* 文件级操作条 */}
          <div className="flex items-center gap-1 px-1">
            <button
              onClick={() => setActiveDiff(d.id)}
              className={`flex-1 min-w-0 text-left text-[11px] font-mono truncate px-1.5 py-0.5 rounded ${
                activeDiffId === d.id ? "text-kuro-azure bg-kuro-azure/8" : "text-steel-500 hover:text-steel-400"
              }`}
              title={d.filePath}
            >
              {d.filePath}
            </button>
            {d.status === "pending" && (
              <>
                <button
                  onClick={() => acceptAll(d.id)}
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-kuro-green
                             border border-kuro-green/30 hover:bg-kuro-green/10 transition-colors flex-shrink-0"
                  title="接受全部变更块"
                >
                  <CheckCheck size={11} /> 全部接受
                </button>
                <button
                  onClick={() => rejectAll(d.id)}
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-steel-500
                             border border-slate-600/60 hover:bg-slate-700/50 transition-colors flex-shrink-0"
                  title="回滚全部变更块"
                >
                  <Undo2 size={11} /> 回滚
                </button>
              </>
            )}
          </div>
          <DiffViewer diff={d} />
        </div>
      ))}
    </div>
  );
}

/* ── 共享空状态（Stage2-e：图标+标题+引导+可点按钮） ── */
function EmptyState({
  icon,
  title,
  hint,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  hint: string;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center">
      {icon}
      <div className="text-[13px] text-steel-500">{title}</div>
      <div className="text-[11px] text-steel-600 leading-relaxed">{hint}</div>
      {action && (
        <button
          onClick={action.onClick}
          className="mt-1.5 px-3.5 py-1.5 rounded-full border border-hairline-strong bg-white
                     text-xs font-medium text-text-secondary hover:text-text-primary
                     hover:border-accent-focus/40 hover:bg-inset-hover transition-colors"
        >
          {action.label}
        </button>
      )}
    </div>
  );
}

/* ════════════════════════════════════════════
   Live Monitor Panel  (D13 + D14)
   ════════════════════════════════════════════ */

// Context max is now dynamic from chatStore (model-dependent)

function fmtElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function fmtNum(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(0)}k` : String(n);
}

/** Extract a concise detail string from tool input for LiveMonitor display */
function getTaskDetail(name: string, input?: Record<string, unknown>): string {
  if (!input) return "";
  switch (name) {
    case "Read": return String(input.file_path || "");
    case "Edit":
    case "Write": return String(input.file_path || "");
    case "Bash": return String(input.description || input.command || "").slice(0, 80);
    case "Glob": return String(input.pattern || "");
    case "Grep": return input.path ? `"${input.pattern}" in ${input.path}` : `"${input.pattern}"`;
    case "Task":
    case "Agent": return String(input.description || input.prompt || "").slice(0, 60);
    case "WebFetch": return String(input.url || "").replace(/^https?:\/\//, "");
    case "WebSearch": return String(input.query || "");
    case "TodoWrite": return `${Array.isArray(input.todos) ? input.todos.length : "?"} 项任务`;
    case "TaskCreate": return String(input.subject || "");
    case "TaskUpdate": return `#${input.taskId} → ${input.status}`;
    default: {
      const v = Object.values(input).find((val) => typeof val === "string") as string | undefined;
      return v?.slice(0, 60) || "";
    }
  }
}

/* ── Plan task types & extraction ── */

interface PlanTask {
  id: string;
  subject: string;
  activeForm?: string;
  status: "pending" | "in_progress" | "completed" | "deleted";
}

interface PlanState {
  tasks: PlanTask[];
  hasPlan: boolean;
  completedCount: number;
  totalCount: number;
  progressPct: number;
}

function extractPlanState(toolCalls: ToolCall[]): PlanState {
  const tasks: PlanTask[] = [];
  for (const tc of toolCalls) {
    if (tc.toolName === "TaskCreate" && tc.status === "done") {
      const idMatch = tc.result?.match(/Task #(\d+)/);
      const taskId = idMatch ? idMatch[1] : `auto_${tasks.length + 1}`;
      const input = tc.toolInput || {};
      tasks.push({
        id: taskId,
        subject: String(input.subject || "未命名任务"),
        activeForm: input.activeForm ? String(input.activeForm) : undefined,
        status: "pending",
      });
    } else if (tc.toolName === "TaskUpdate" && tc.status === "done") {
      const input = tc.toolInput || {};
      const targetId = String(input.taskId || "");
      const newStatus = input.status as PlanTask["status"] | undefined;
      const task = tasks.find((t) => t.id === targetId);
      if (task && newStatus) task.status = newStatus;
    }
  }
  const visible = tasks.filter((t) => t.status !== "deleted");
  const completedCount = visible.filter((t) => t.status === "completed").length;
  const totalCount = visible.length;
  return {
    tasks: visible,
    hasPlan: visible.length > 0,
    completedCount,
    totalCount,
    progressPct: totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0,
  };
}

interface TaskSegment {
  goal: string;
  toolCalls: ToolCall[];
  planState: PlanState;
  taskResult?: TaskResult;
}

function getTaskSegments(activeMessages: { role: string; content: string; toolCalls?: ToolCall[]; taskResult?: TaskResult }[]): TaskSegment[] {
  const segments: TaskSegment[] = [];
  let currentGoal = "";
  let currentToolCalls: ToolCall[] = [];
  let currentTaskResult: TaskResult | undefined;

  for (const msg of activeMessages) {
    if (msg.role === "user") {
      // Save previous segment if it has content
      if (currentGoal && (currentToolCalls.length > 0 || currentTaskResult)) {
        segments.push({
          goal: currentGoal,
          toolCalls: currentToolCalls,
          planState: extractPlanState(currentToolCalls),
          taskResult: currentTaskResult,
        });
      }
      currentGoal = msg.content?.slice(0, 120) || "";
      currentToolCalls = [];
      currentTaskResult = undefined;
    } else if (msg.role === "assistant") {
      if (msg.toolCalls) currentToolCalls.push(...msg.toolCalls);
      if (msg.taskResult) currentTaskResult = msg.taskResult;
    }
  }
  // Push final segment
  if (currentGoal && (currentToolCalls.length > 0 || currentTaskResult)) {
    segments.push({
      goal: currentGoal,
      toolCalls: currentToolCalls,
      planState: extractPlanState(currentToolCalls),
      taskResult: currentTaskResult,
    });
  }
  return segments;
}

function LiveMonitorPanel() {
  const { messages, isStreaming, streamingStartedAt, contextTokens, contextMax, totalCost, totalUsage } = useChatStore();

  // Elapsed timer — tick every second while streaming
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!isStreaming || !streamingStartedAt) { setElapsed(0); return; }
    const tick = () => setElapsed(Date.now() - streamingStartedAt);
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [isStreaming, streamingStartedAt]);

  // Filter out rolled-back messages so Live Monitor doesn't show stale data
  const activeMessages = messages.filter((m) => !m.rolledBack);

  // All tool calls
  const allToolCalls = activeMessages.flatMap((m) => m.toolCalls ?? []);
  const lastUserMsg = [...activeMessages].reverse().find((m) => m.role === "user");
  const currentGoal = lastUserMsg?.content?.slice(0, 120) ?? null;

  // Current task tool calls: only from messages after the last user message
  const lastUserIdx = activeMessages.reduce((acc, m, i) => (m.role === "user" ? i : acc), -1);
  const currentTaskMessages = lastUserIdx >= 0 ? activeMessages.slice(lastUserIdx + 1) : [];
  const currentToolCalls = currentTaskMessages.flatMap((m) => m.toolCalls ?? []);

  const total = currentToolCalls.length;

  // Plan state for current task (Active mode)
  const currentPlanState = extractPlanState(currentToolCalls);

  // Check if TaskCreate is currently running (planning shimmer)
  const isPlanning = currentToolCalls.some((tc) => tc.toolName === "TaskCreate" && tc.status === "running");

  // Task segments for Idle carousel
  const taskSegments = getTaskSegments(activeMessages);

  // Last task result for empty-state check
  const lastTaskResult = activeMessages.reduce<TaskResult | undefined>(
    (acc, m) => (m.role === "assistant" && m.taskResult ? m.taskResult : acc), undefined
  );

  // Context gauge color
  const ctxPct = contextTokens > 0 ? Math.min(100, Math.round(contextTokens / contextMax * 100)) : 0;
  const ctxColor = ctxPct >= 85 ? "#f43f5e" : ctxPct >= 60 ? "#d97757" : "#10b981";

  // ── Idle / empty state (no tool calls AND no task result) ──
  if (!isStreaming && allToolCalls.length === 0 && !lastTaskResult) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center px-6">
        <div className="w-12 h-12 rounded-2xl bg-inset border border-hairline flex items-center justify-center">
          <Activity size={20} className="text-slate-500" />
        </div>
        <div>
          <div className="text-sm font-medium text-slate-300 mb-1">无活跃任务</div>
          <div className="text-xs text-slate-500 leading-relaxed">
            执行任务后，当前目标<br />和工具调用详情将在此显示
          </div>
        </div>
      </div>
    );
  }

  // ── Idle with session summary (D14) — has tool calls OR task result ──
  if (!isStreaming && (allToolCalls.length > 0 || lastTaskResult)) {
    return <IdleSummaryPanel
      taskSegments={taskSegments}
      totalCost={totalCost}
      totalUsage={totalUsage}
    />;
  }

  // ── Active / streaming state (D13) ──
  return (
    <div className="flex-1 overflow-y-auto min-h-0 flex flex-col">
      {/* Header card: Goal + metrics + plan/tool progress（P1-24：sticky 常驻） */}
      {currentGoal && (
        <div className="sticky top-0 z-10 p-4 border-b border-hairline flex-shrink-0 backdrop-blur-sm" style={{ background: "rgba(255,255,255,0.92)" }}>
          <div className="flex items-center justify-between mb-2.5">
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Current Goal</span>
            <span className="px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-400 text-[10px] font-bold border border-blue-500/20">
              IN PROGRESS
            </span>
          </div>
          <p className="text-sm font-medium text-mist leading-snug line-clamp-2">{currentGoal}</p>

          {/* Elapsed + progress indicator */}
          <div className="flex items-center justify-between mt-2.5 mb-1">
            <div className="flex items-center gap-1.5 text-[10px] text-slate-500">
              <Clock size={9} />
              <span>{fmtElapsed(elapsed)}</span>
            </div>
            {currentPlanState.hasPlan ? (
              <span className="text-[10px] text-slate-500">
                计划进度 {currentPlanState.completedCount}/{currentPlanState.totalCount}
              </span>
            ) : (
              <span className="flex items-center gap-1 text-[10px] text-slate-500">
                <Wrench size={9} />
                {total} 工具调用
              </span>
            )}
          </div>

          {/* Plan progress bar (only when plan exists) */}
          {currentPlanState.hasPlan && (
            <div className="h-1 w-full rounded-full overflow-hidden mb-3" style={{ background: "rgba(15,23,42,0.05)" }}>
              <div
                className="h-full rounded-full transition-all duration-500"
                style={{
                  width: `${Math.max(currentPlanState.progressPct, 5)}%`,
                  background: "linear-gradient(90deg, #2563EB 0%, #3B82F6 100%)",
                }}
              />
            </div>
          )}

          {/* Context usage gauge */}
          {contextTokens > 0 && (
            <div>
              <div className="flex items-center justify-between mb-1">
                <span className="text-[10px] text-slate-500">Context 用量</span>
                <span className="text-[10px] font-mono" style={{ color: ctxColor }}>
                  {fmtNum(contextTokens)} / {fmtNum(contextMax)} ({ctxPct}%)
                </span>
              </div>
              <div className="h-1 w-full rounded-full overflow-hidden" style={{ background: "rgba(15,23,42,0.05)" }}>
                <div
                  className="h-full rounded-full transition-all duration-700"
                  style={{ width: `${ctxPct}%`, background: ctxColor }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Plan checklist section */}
      {(currentPlanState.hasPlan || isPlanning) && (
        <div className="p-3 border-b border-hairline flex-shrink-0">
          <div className="flex items-center gap-1.5 mb-2">
            <ListChecks size={12} className="text-purple-glow" />
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">执行计划</span>
          </div>
          {isPlanning && !currentPlanState.hasPlan ? (
            <div className="flex items-center gap-2 py-2">
              <div className="h-2 flex-1 rounded-full overflow-hidden bg-inset">
                <div className="h-full w-1/3 rounded-full bg-purple-glow/40 animate-pulse" />
              </div>
              <span className="text-[10px] text-slate-500">正在规划...</span>
            </div>
          ) : (
            <PlanChecklist tasks={currentPlanState.tasks} />
          )}
        </div>
      )}

      {/* Active tool list (focused) */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        <ActiveToolList toolCalls={currentToolCalls} />
      </div>
    </div>
  );
}

/* ── Idle Summary with Task Segment Carousel ── */
function IdleSummaryPanel({
  taskSegments,
  totalCost,
  totalUsage,
}: {
  taskSegments: TaskSegment[];
  totalCost: number;
  totalUsage: { inputTokens: number; outputTokens: number };
}) {
  const count = taskSegments.length;
  const [viewIndex, setViewIndex] = useState(Math.max(0, count - 1));
  useEffect(() => { setViewIndex(Math.max(0, count - 1)); }, [count]);

  const hasPrev = viewIndex > 0;
  const hasNext = viewIndex < count - 1;
  const seg = taskSegments[viewIndex];

  // Fallback: if no segments (edge case), show minimal
  if (!seg) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-slate-500">无任务记录</div>
    );
  }

  const segToolCount = seg.toolCalls.length;
  const segRecentTools = [...seg.toolCalls].reverse().slice(0, 20);

  return (
    <div className="flex-1 overflow-y-auto min-h-0 flex flex-col">
      {/* Summary card with carousel */}
      <div className="p-4 border-b border-hairline flex-shrink-0" style={{ background: "rgba(255,255,255,0.92)" }}>
        <div className="flex items-center gap-2 mb-3">
          <CheckCircle2 size={13} className="text-emerald-ok" />
          <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex-1">
            任务摘要
          </span>
          {/* Carousel controls */}
          {count > 1 && (
            <div className="flex items-center gap-1">
              <button
                onClick={() => hasPrev && setViewIndex(viewIndex - 1)}
                disabled={!hasPrev}
                className="p-0.5 rounded hover:bg-inset-hover text-slate-400 disabled:opacity-20 transition-colors"
              >
                <ChevronLeft size={12} />
              </button>
              <span className="text-[10px] font-mono text-slate-500 min-w-[3ch] text-center">
                {viewIndex + 1}/{count}
              </span>
              <button
                onClick={() => hasNext && setViewIndex(viewIndex + 1)}
                disabled={!hasNext}
                className="p-0.5 rounded hover:bg-inset-hover text-slate-400 disabled:opacity-20 transition-colors"
              >
                <ChevronRight size={12} />
              </button>
            </div>
          )}
        </div>

        {/* Goal */}
        {seg.goal && (
          <p className="text-xs text-slate-300 mb-3 leading-snug line-clamp-2">{seg.goal}</p>
        )}

        {/* Plan checklist (compact, if present) */}
        {seg.planState.hasPlan && (
          <div className="mb-3 p-2 rounded-lg border border-hairline" style={{ background: "rgba(15,23,42,0.025)" }}>
            <div className="flex items-center gap-1.5 mb-1.5">
              <ListChecks size={10} className="text-purple-glow" />
              <span className="text-[10px] text-slate-500">
                计划 {seg.planState.completedCount}/{seg.planState.totalCount}
              </span>
            </div>
            <PlanChecklist tasks={seg.planState.tasks} compact />
          </div>
        )}

        {/* Stats grid (scoped to this segment) */}
        <div className="grid grid-cols-2 gap-2">
          <SummaryItem icon={<RotateCcw size={10} />} label="工具调用" value={`${segToolCount} 次`} />
          {seg.taskResult?.durationMs && (
            <SummaryItem icon={<Clock size={10} />} label="耗时" value={fmtElapsed(seg.taskResult.durationMs)} />
          )}
          {(totalCost > 0) && (
            <SummaryItem icon={<Coins size={10} />} label="累计花费" value={`$${totalCost.toFixed(4)}`} />
          )}
          {totalUsage.inputTokens > 0 && (
            <SummaryItem icon={<BarChart2 size={10} />} label="Token" value={`${fmtNum(totalUsage.inputTokens + totalUsage.outputTokens)}`} />
          )}
        </div>
      </div>

      {/* Tool calls scoped to this segment */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        {segRecentTools.map((tc, i) => (
          <TaskItem key={tc.id ?? i} name={tc.toolName} status={tc.status} input={tc.toolInput} />
        ))}
      </div>
    </div>
  );
}

function SummaryItem({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="flex items-center gap-1.5 p-2.5 rounded-lg bg-inset border border-hairline">
      <span className="text-slate-500">{icon}</span>
      <span className="text-[10px] text-slate-500">{label}</span>
      <span className="text-[10px] font-mono text-slate-200 ml-auto">{value}</span>
    </div>
  );
}

/* ── Plan Checklist (renders PlanTask list with status indicators) ── */
function PlanChecklist({ tasks, compact }: { tasks: PlanTask[]; compact?: boolean }) {
  if (tasks.length === 0) return null;
  return (
    <div className={compact ? "space-y-1" : "space-y-1.5"}>
      {tasks.map((t) => (
        <div key={t.id} className={`flex items-start gap-2 ${compact ? "py-0.5" : "py-1"} ${
          t.status === "in_progress" ? "pl-2 border-l-2 border-amber-glow/60" : ""
        }`}>
          {/* Status icon */}
          <div className="flex-shrink-0 mt-0.5">
            {t.status === "completed" ? (
              <CheckCircle2 size={compact ? 11 : 13} className="text-emerald-ok" />
            ) : t.status === "in_progress" ? (
              <Loader2 size={compact ? 11 : 13} className="text-amber-glow animate-spin" style={{ animationDuration: "1.5s" }} />
            ) : (
              <div className={`${compact ? "w-[11px] h-[11px]" : "w-[13px] h-[13px]"} rounded-full border border-slate-600`} />
            )}
          </div>
          {/* Text */}
          <div className="flex-1 min-w-0">
            <span className={`${compact ? "text-[10px]" : "text-xs"} leading-snug ${
              t.status === "completed" ? "text-slate-500 line-through decoration-slate-600" :
              t.status === "in_progress" ? "text-mist" :
              "text-slate-400"
            }`}>
              {t.subject}
            </span>
            {!compact && t.status === "in_progress" && t.activeForm && (
              <div className="text-[10px] text-amber-glow/70 mt-0.5 truncate">{t.activeForm}</div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/* ── Active Tool List (all current-task tools as a growing list, newest at top) ── */
function ActiveToolList({ toolCalls }: { toolCalls: ToolCall[] }) {
  if (toolCalls.length === 0) return null;
  // Show all tools in reverse order (newest first) — running/awaiting at top, done below
  const display = [...toolCalls].reverse();
  return (
    <div className="space-y-2">
      {display.map((tc, i) => (
        <TaskItem key={tc.id ?? i} name={tc.toolName} status={tc.status} input={tc.toolInput} />
      ))}
    </div>
  );
}

function TaskItem({
  name, status, input,
}: {
  name: string;
  status: "pending" | "running" | "done" | "error" | "awaiting_permission";
  input?: Record<string, unknown>;
}) {
  const isDone    = status === "done";
  const isRunning = status === "running";
  const isError   = status === "error";

  // Extract a concise detail from input using tool-aware logic
  const detail = getTaskDetail(name, input) || undefined;

  return (
    <div className={`flex gap-3 items-start relative ${!isDone && !isRunning && !isError ? "opacity-50" : ""}`}>
      {/* State indicator */}
      <div className="flex-shrink-0 mt-0.5">
        {isDone ? (
          <div className="w-5 h-5 rounded-full bg-emerald-ok/20 border border-emerald-ok/30 flex items-center justify-center">
            <CheckCircle2 size={11} className="text-emerald-ok" />
          </div>
        ) : isError ? (
          <div className="w-5 h-5 rounded-full bg-rose-err/20 border border-rose-err/30 flex items-center justify-center">
            <X size={11} className="text-rose-err" />
          </div>
        ) : (
          <div className="w-5 h-5 flex items-center justify-center">
            <Loader2 size={14} className="text-amber-glow animate-spin" style={{ animationDuration: "1.5s" }} />
          </div>
        )}
      </div>

      {/* Content */}
      <div className={`flex flex-col gap-0.5 flex-1 min-w-0 ${
        isRunning
          ? "p-2.5 rounded-lg border border-hairline relative overflow-hidden"
          : ""
      }`} style={isRunning ? { background: "rgba(15,23,42,0.035)" } : {}}>
        {/* Running: left accent line */}
        {isRunning && (
          <div className="absolute left-0 top-0 bottom-0 w-0.5 bg-amber-glow rounded-l" />
        )}
        <div className="flex items-center justify-between gap-2">
          <span className={`text-sm font-mono truncate ${
            isDone ? "text-slate-400 line-through decoration-slate-600" :
            isError ? "text-rose-err" :
            "text-mist font-medium"
          }`}>
            {name}
          </span>
          {isRunning && (
            <span className="text-[10px] text-amber-glow bg-amber-glow/10 px-1.5 py-0.5 rounded flex-shrink-0">
              Running
            </span>
          )}
        </div>
        {detail && (
          <span className="text-[10px] text-slate-500 font-mono truncate">
            {detail.slice(0, 60)}
          </span>
        )}
      </div>
    </div>
  );
}

/* ════════════════════════════════════════════
   Extensions Panel (5 sub-tabs)
   ════════════════════════════════════════════ */
type ExtTab = "mcp" | "skills" | "plugins" | "memory" | "hooks";
const EXT_TABS: { id: ExtTab; label: string; icon: typeof Plug; disabled?: boolean }[] = [
  { id: "mcp",     label: "MCP",    icon: Plug, disabled: true },
  { id: "skills",  label: "Skills", icon: Zap },
  { id: "plugins", label: "插件",    icon: Package, disabled: true },
  { id: "memory",  label: "Memory", icon: Brain },
  { id: "hooks",   label: "Hooks",  icon: Webhook, disabled: true },
];

const DISABLED_EXTENSION_INFO: Record<"mcp" | "plugins" | "hooks", { title: string; detail: string }> = {
  mcp: {
    title: "MCP 服务面板暂未启用",
    detail: "已切换至 Kuro 自研内核，依赖外部 Claude CLI 的 MCP 管理暂未启用。",
  },
  plugins: {
    title: "插件与市场面板暂未启用",
    detail: "已切换至 Kuro 自研内核，依赖外部 Claude CLI 的插件安装/市场暂未启用。",
  },
  hooks: {
    title: "Hooks 规则面板暂未启用",
    detail: "已切换至 Kuro 自研内核，Claude CLI 生命周期 Hooks 暂未启用。",
  },
};

function DisabledExtensionNotice({ tab }: { tab: "mcp" | "plugins" | "hooks" }) {
  const info = DISABLED_EXTENSION_INFO[tab];
  return (
    <div className="p-4">
      <div className="rounded-xl border border-hairline bg-inset p-4 space-y-1.5">
        <div className="flex items-center gap-2 text-xs font-medium text-text-primary">
          <span>{info.title}</span>
          <span className="px-1.5 py-0.5 text-[10px] rounded bg-slate-500/15 text-text-muted">未启用</span>
        </div>
        <p className="text-[11px] text-text-muted leading-relaxed">{info.detail}</p>
      </div>
    </div>
  );
}

function ExtensionsPanel() {
  const { extensionsSubTab: tab, setExtensionsSubTab: setTab } = useUIStore();

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Sub-tab bar — compact with hidden scrollbar */}
      <div className="flex items-center gap-0 border-b border-hairline flex-shrink-0 px-2 overflow-x-auto kuro-scrollbar-none">
        {EXT_TABS.map(({ id, label, icon: Icon, disabled }) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            title={disabled ? `${label}（未启用）` : label}
            className={`flex items-center gap-1 px-2 py-2 text-xs font-medium whitespace-nowrap transition-all border-b-2 -mb-px flex-shrink-0 ${
              tab === id ? "tab-active" : "tab-inactive"
            } ${disabled ? "opacity-65" : ""}`}
          >
            <Icon size={11} />
            <span>{label}</span>
            {disabled && (
              <span className="text-[9px] px-1 rounded bg-slate-500/15 text-text-muted">未启用</span>
            )}
          </button>
        ))}
      </div>
      <div className="flex-1 overflow-y-auto min-h-0">
        {tab === "mcp"     && <DisabledExtensionNotice tab="mcp" />}
        {tab === "skills"  && <SkillsManager />}
        {tab === "plugins" && <DisabledExtensionNotice tab="plugins" />}
        {tab === "memory"  && <MemoryManager />}
        {tab === "hooks"   && <DisabledExtensionNotice tab="hooks" />}
      </div>
    </div>
  );
}

/* ════════════════════════════════════════════
   Agent Panel
   ════════════════════════════════════════════ */
type AgentTab = "manager" | "tree" | "tasks" | "workflows" | "teams";
const AGENT_TABS: { id: AgentTab; label: string }[] = [
  { id: "manager",   label: "Agent 管理" },
  { id: "tree",      label: "执行树" },
  { id: "tasks",     label: "后台任务" },
  { id: "workflows", label: "工作流" },
  { id: "teams",     label: "Teams" },
];

function AgentPanel() {
  const [tab, setTab] = useState<AgentTab>("manager");
  const runningTaskCount = useAgentStore((s) => s.backgroundTasks.filter((t) => t.status === "running").length);

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Sub-tab bar */}
      <div className="flex items-center gap-0 border-b border-hairline flex-shrink-0 px-2 overflow-x-auto kuro-scrollbar-none">
        {AGENT_TABS.map(({ id, label }) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={`px-2.5 py-2 text-xs font-medium whitespace-nowrap flex-shrink-0 transition-all border-b-2 -mb-px flex items-center gap-1 ${
              tab === id ? "tab-active" : "tab-inactive"
            }`}
          >
            {label}
            {id === "tasks" && runningTaskCount > 0 && (
              <span className="ml-0.5 min-w-[16px] h-4 flex items-center justify-center rounded-full bg-amber-glow/20 text-amber-glow text-[9px] font-bold px-1">
                {runningTaskCount}
              </span>
            )}
          </button>
        ))}
      </div>
      <div className="flex-1 overflow-y-auto min-h-0">
        {tab === "manager"   && <AgentManager />}
        {tab === "tree"      && <SubAgentTree />}
        {tab === "tasks"     && <BackgroundTasks />}
        {tab === "workflows" && <WorkflowManager />}
        {tab === "teams"     && <TeamPanel />}
      </div>
    </div>
  );
}

/* ════════════════════════════════════════════
   Embedded Terminal  (xterm.js + node-pty, unified header)
   ════════════════════════════════════════════ */
function EmbeddedTerminal({
  projectPath,
  terminalHeight,
  setTerminalHeight,
  toggleTerminal,
  terminalOpen,
  maximized,
  setMaximized,
  variant = "drawer",
}: {
  projectPath: string;
  terminalHeight: number;
  setTerminalHeight: (h: number) => void;
  toggleTerminal: () => void;
  terminalOpen: boolean;
  maximized: boolean;
  setMaximized: (v: boolean) => void;
  /** tab = 占满右侧面板主体；drawer = 底部抽屉（旧行为） */
  variant?: "drawer" | "tab";
}) {
  // Stable initial tab ID — never changes across re-renders
  const initId = useRef(`term_${crypto.randomUUID()}`);
  const tabCountRef = useRef(1);
  const [tabs, setTabs] = useState<TerminalTab[]>([{ id: initId.current, label: "终端 1" }]);
  const [activeTab, setActiveTab] = useState<string | null>(initId.current);

  const createTab = () => {
    if (tabs.length >= 5) return;
    tabCountRef.current += 1;
    const id = `term_${crypto.randomUUID()}`;
    setTabs((prev) => [...prev, { id, label: `终端 ${tabCountRef.current}` }]);
    setActiveTab(id);
  };

  const closeTab = (id: string) => {
    const remaining = tabs.filter((t) => t.id !== id);
    setTabs(remaining);
    if (remaining.length === 0) {
      setActiveTab(null);
      if (maximized) setMaximized(false);
      toggleTerminal();
    } else if (activeTab === id) {
      setActiveTab(remaining[remaining.length - 1]?.id ?? null);
    }
  };

  /* Vertical drag resize (only available when not maximized) */
  const handleResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = terminalHeight;
    const onMove = (ev: MouseEvent) => {
      const delta = startY - ev.clientY;
      setTerminalHeight(Math.max(120, Math.min(600, startH + delta)));
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  /* ── Collapsed state: single minimal row（仅 drawer 形态） ── */
  if (variant === "drawer" && !terminalOpen) {
    return (
      <div
        className="flex-shrink-0 border-t border-hairline flex items-center gap-2 px-3 py-1.5 cursor-pointer hover:bg-inset-hover transition-colors select-none"
        onClick={toggleTerminal}
        title="展开终端"
      >
        <TerminalSquare size={13} className="text-steel-500 flex-shrink-0" />
        <span className="text-xs text-steel-500 flex-1">终端</span>
        {/* 底部状态栏补齐（评审整改：类似 VS Code 状态栏信息） */}
        <span className="text-[10px] font-mono text-steel-600 hidden sm:inline">Shell · UTF-8</span>
        <ChevronUp size={13} className="text-steel-500" />
      </div>
    );
  }

  /*
   * Open state.
   * When maximized: flex-1 fills all available vertical space in RightPanel
   *   (the top tab bar + content area are hidden by RightPanel when maximized=true).
   * When not maximized: fixed pixel height with drag-resize handle.
   * No absolute positioning — the drag handle for panel-width resize remains accessible.
   */
  return (
    <div
      className={`flex flex-col ${
        variant === "tab"
          ? "flex-1 min-h-0 my-2 mx-2.5 rounded-lg border border-slate-600/50 overflow-hidden"
          : "border-t border-hairline"
      } ${
        variant === "drawer" && maximized ? "flex-1 min-h-0" : variant === "drawer" ? "flex-shrink-0" : ""
      }`}
      style={variant === "drawer" && !maximized ? { height: terminalHeight, background: "#0f0e13" } : { background: "#0f0e13" }}
    >
      {/* Drag-resize handle (top edge, only when not maximized) */}
      {variant === "drawer" && !maximized && (
        <div
          onMouseDown={handleResizeMouseDown}
          className="h-1 cursor-ns-resize hover:bg-kuro-azure/20 transition-colors flex-shrink-0"
        />
      )}

      {/* ── Unified single-row header: icon + tabs + controls ── */}
      <div
        className="flex items-center border-b border-hairline flex-shrink-0 px-2 py-1 gap-1"
        style={{ background: "rgba(15,23,42,0.035)" }}
      >
        {/* Terminal icon — click to collapse（tab 形态下隐藏） */}
        {variant === "drawer" && (
          <button
            onClick={toggleTerminal}
            className="p-1 rounded hover:bg-inset-hover text-steel-500 hover:text-steel-400 transition-colors flex-shrink-0"
            title="收起终端"
          >
            <TerminalSquare size={12} />
          </button>
        )}

        {/* Tab list */}
        <div className="flex items-center gap-0.5 flex-1 min-w-0 overflow-x-auto">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`group flex items-center gap-1.5 px-2 py-1 text-xs rounded whitespace-nowrap transition-colors ${
                tab.id === activeTab
                  ? "text-gray-50 bg-inset-hover"
                  : "text-gray-400 hover:text-gray-200 hover:bg-inset-hover"
              }`}
            >
              {tab.label}
              <X
                size={9}
                className="opacity-0 group-hover:opacity-100 hover:text-rose-err flex-shrink-0"
                onClick={(e) => { e.stopPropagation(); closeTab(tab.id); }}
              />
            </button>
          ))}
        </div>

        {/* Right controls: new tab · maximize/restore · collapse */}
        <div className="flex items-center gap-0.5 flex-shrink-0">
          <button
            onClick={createTab}
            disabled={tabs.length >= 5}
            className="p-1 rounded hover:bg-inset-hover text-gray-400 hover:text-gray-200 transition-colors disabled:opacity-40"
            title="新建终端"
          >
            <Plus size={12} />
          </button>
          <button
            onClick={() => setMaximized(!maximized)}
            className="p-1 rounded hover:bg-inset-hover text-gray-400 hover:text-gray-200 transition-colors"
            title={maximized ? "还原" : "最大化"}
          >
            {maximized ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
          </button>
          {variant === "drawer" && (
            <button
              onClick={() => { if (maximized) setMaximized(false); toggleTerminal(); }}
              className="p-1 rounded hover:bg-inset-hover text-gray-400 hover:text-gray-200 transition-colors"
              title="收起终端"
            >
              <ChevronDown size={12} />
            </button>
          )}
        </div>
      </div>

      {/*
       * Terminal render area.
       * P1-9：全部终端实例常驻挂载，非活动 Tab 仅 CSS 隐藏 ——
       * 切换 Tab 不再卸载组件（旧实现卸载即 ws.close → 正在跑的命令被杀）。
       */}
      <div className="flex-1 min-h-0 overflow-hidden" style={{ position: "relative" }}>
        {activeTab === null ? (
          <div className="flex items-center justify-center h-full text-xs text-steel-600">
            无活跃终端
          </div>
        ) : (
          tabs.map((t) => (
            <div
              key={t.id}
              style={{
                position: "absolute",
                inset: 0,
                overflow: "hidden",
                display: t.id === activeTab ? "block" : "none",
              }}
            >
              <XTerminal termId={t.id} cwd={projectPath} />
            </div>
          ))
        )}
      </div>
    </div>
  );
}
