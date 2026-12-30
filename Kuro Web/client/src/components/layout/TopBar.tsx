import { useState, useRef, useEffect } from "react";
import {
  PanelRightOpen, PanelRightClose, Clock,
  Wifi, WifiOff, ShieldCheck, ChevronDown, Check,
} from "lucide-react";
import { useUIStore, type PermissionMode } from "../../stores/uiStore";
import { useChatStore } from "../../stores/chatStore";
import { useSessionStore } from "../../stores/sessionStore";
import { displaySessionTitle } from "../../utils/sessionTitle";
import { formatCost } from "../../utils/costCalculator";

/** 运行权限模式：Local / Worktree / Cloud（评审整改：三分段合并为单个下拉） */
const PERMISSION_MODES: { id: PermissionMode; label: string; desc: string }[] = [
  { id: "local",    label: "Local",    desc: "直接在项目目录执行" },
  { id: "worktree", label: "Worktree", desc: "在独立 Git worktree 中隔离执行" },
  { id: "cloud",    label: "Cloud",    desc: "在云端沙箱中执行" },
];

export default function TopBar() {
  const { sidebarOpen, toggleSidebar, rightPanelOpen, setRightPanelOpen, wsConnected, permissionMode, setPermissionMode, setHistoryModalOpen } = useUIStore();
  const { messages, isStreaming, totalCost, currentSessionId } = useChatStore();
  const [pmOpen, setPmOpen] = useState(false);
  const pmRef = useRef<HTMLDivElement>(null);

  /* P1-9：标题不再自己截 42 字，改用与侧栏同一个清洗函数（utils/sessionTitle），
     同一个会话在顶栏和侧栏显示同一个名字。未取到用户消息时回落到会话名。 */
  const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
  const currentSession = useSessionStore((st) =>
    st.sessions.find((x) => x.id === currentSessionId)
  );
  const taskTitle = lastUserMsg
    ? displaySessionTitle({ name: lastUserMsg.content })
    : displaySessionTitle({
        id: currentSessionId ?? "",
        name: currentSession?.name,
        summary: currentSession?.summary,
      });

  // Click outside / Escape closes permission-mode dropdown（P2-33）
  useEffect(() => {
    if (!pmOpen) return;
    const onDown = (e: MouseEvent) => {
      if (pmRef.current && !pmRef.current.contains(e.target as Node)) setPmOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPmOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pmOpen]);

  const currentMode = PERMISSION_MODES.find((m) => m.id === permissionMode)!;

  return (
    /* P0（双 Logo 合并 + 去除重复收起按钮）：侧栏展开时折叠由侧栏内部 < 负责，TopBar 仅折叠态显示入口 */
    <header className="h-11 flex-shrink-0 flex items-center gap-1.5 px-3 border-b border-hairline z-20">

      {/* Brand：仅侧栏折叠时显示，点击头像展开侧栏 */}
      {!sidebarOpen && (
        <>
          <button
            onClick={toggleSidebar}
            className="flex items-center gap-2 flex-shrink-0 group"
            title="展开侧栏"
          >
            <img
              src="/kuro-cat.png"
              alt="Kuro"
              className="w-7 h-7 rounded-md object-cover transition-transform group-hover:scale-105"
            />
            <span className="font-display font-semibold text-[14px] tracking-tight text-mist hidden sm:inline">Kuro</span>
          </button>
          <div className="w-px h-5 bg-slate-600/60 flex-shrink-0" />
        </>
      )}

      {/* Task title + status */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {isStreaming ? (
          <span className="agent-pulse-ring w-2 h-2 rounded-full bg-state-running flex-shrink-0" />
        ) : (
          <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${wsConnected ? "bg-state-success" : "bg-kuro-rose"}`} />
        )}
        <h1 className="text-[13px] font-medium text-mist truncate" title={taskTitle}>
          {taskTitle}
        </h1>
        {currentSessionId && messages.length > 0 && (
          <span className="font-mono text-[11px] text-steel-600 flex-shrink-0 hidden lg:inline">
            #{currentSessionId.slice(0, 8)}
          </span>
        )}
      </div>

      {/* ── Status chips（视觉降噪：灰阶为主，选中才出现主色） ── */}
      {/* P0 清洗后：模型/推理控制移至输入框工具条右下（图二位置），TopBar 不再重复 */}

      {/* Permission mode：单一下拉选择器 */}
      <div className="relative flex-shrink-0" ref={pmRef}>
        <button
          onClick={() => setPmOpen(!pmOpen)}
          className="flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] font-medium
                     text-steel-500 hover:text-mist hover:bg-slate-700/50 border border-transparent
                     hover:border-slate-600/60 transition-colors"
          title="运行权限模式"
        >
          <ShieldCheck size={13} />
          <span>{currentMode.label}</span>
          <ChevronDown size={11} className={`transition-transform ${pmOpen ? "rotate-180" : ""}`} />
        </button>
        {pmOpen && (
          <div className="absolute right-0 top-full mt-1.5 w-56 rounded-lg bg-slate-800 border border-slate-600/60
                          shadow-2xl shadow-black/50 py-1 z-40">
            {PERMISSION_MODES.map((m) => (
              <button
                key={m.id}
                onClick={() => { setPermissionMode(m.id); setPmOpen(false); }}
                className="w-full flex items-start gap-2.5 px-3 py-2 text-left hover:bg-slate-700/50 transition-colors"
              >
                <span className="mt-0.5 w-3.5 flex-shrink-0">
                  {permissionMode === m.id && <Check size={13} className="text-kuro-azure" />}
                </span>
                <span className="min-w-0">
                  <span className={`block text-[13px] leading-tight ${permissionMode === m.id ? "text-mist font-medium" : "text-slate-300"}`}>
                    {m.label}
                  </span>
                  <span className="block text-[11px] text-steel-600 leading-snug mt-0.5">{m.desc}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* History */}
      <button
        onClick={() => setHistoryModalOpen(true)}
        className="p-1.5 rounded-md hover:bg-slate-700/60 text-steel-500 hover:text-mist transition-colors flex-shrink-0"
        title="历史会话"
      >
        <Clock size={15} />
      </button>

      {/* Cost pill */}
      <div
        className="hidden lg:flex items-center px-2 py-0.5 rounded-full bg-slate-850/90 border border-slate-600/50
                   text-[11px] font-mono text-steel-500 flex-shrink-0"
        title="本次会话累计花费"
      >
        {formatCost(totalCost)}
      </div>

      {/* Connection */}
      <div
        className={`hidden lg:flex items-center px-1.5 py-0.5 rounded-full text-[11px] flex-shrink-0 ${
          wsConnected ? "text-state-success bg-state-success/10" : "text-kuro-rose bg-kuro-rose/8"
        }`}
        title={wsConnected ? "WebSocket 已连接" : "WebSocket 离线"}
      >
        {wsConnected ? <Wifi size={12} /> : <WifiOff size={12} />}
      </div>

      {/* Right panel toggle —— 宽屏切换面板；窄屏（<1280px）派发事件交给 RightPanel 的
          覆盖式抽屉，因为窄屏下抽屉由 RightPanel 的本地状态掌舵，直接写 store 会被忽略或反复收回。 */}
      <button
        onClick={() => {
          if (typeof window !== "undefined" && window.matchMedia("(max-width: 1279px)").matches) {
            window.dispatchEvent(new CustomEvent("kuro:toggle-right-panel"));
            return;
          }
          setRightPanelOpen(!rightPanelOpen);
        }}
        className="p-1.5 rounded-md hover:bg-inset-hover text-text-muted hover:text-text-primary transition-colors flex-shrink-0"
        title={rightPanelOpen ? "收起右侧面板" : "展开右侧面板"}
        aria-label={rightPanelOpen ? "收起右侧面板" : "展开右侧面板"}
        aria-expanded={rightPanelOpen}
      >
        {rightPanelOpen ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}
      </button>
    </header>
  );
}
