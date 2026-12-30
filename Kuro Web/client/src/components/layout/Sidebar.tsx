import { useEffect, useRef, useState } from "react";
import {
  Plus, Settings, ChevronDown, ChevronLeft, PanelLeftOpen, Folder,
  Search, History, X, Puzzle, MessageSquare, Pencil, Trash2, Loader2,
  ArrowRight,
} from "lucide-react";
import { useUIStore } from "../../stores/uiStore";
import { useSessionStore } from "../../stores/sessionStore";
import { useFileStore } from "../../stores/fileStore";
import { useChatStore } from "../../stores/chatStore";
import { api } from "../../services/api";
import { showToast } from "../shared/Toast";
import type { Session } from "../../types/session";
import CheckpointTimeline from "../agent/CheckpointTimeline";
import { displaySessionTitle } from "../../utils/sessionTitle";

/**
 * 左栏（Codex Rail）：
 * 品牌 → 新建任务 → 统一搜索 → 会话列表（语义标题/骨架/置灰/选中）
 * → 紧凑检查点区 → 单行页脚（头像 + 已就绪 + 设置）。
 * 项目切换已上移至 Composer 的 Repo Pill；上下文用量已上移至 Composer 圆环。
 */

export default function Sidebar() {
  const {
    sidebarOpen, toggleSidebar,
    setFolderBrowserOpen,
    setSettingsPageOpen,
    setHistoryModalOpen,
  } = useUIStore();

  const { sessions, setSessions, removeSession, updateSessionName, loading, setLoading } = useSessionStore();
  const { clearMessages, setSessionId, currentSessionId } = useChatStore();
  const [sessionQuery, setSessionQuery] = useState("");
  const [showCheckpoints, setShowCheckpoints] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /* ── #19 原位重命名：记录正在编辑的会话 id 与草稿 ── */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  /* ── P0-4：删除改为「二次确认 → 落库 → 失败回滚」，不再是点一下就消失 ── */
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  /* ── P0-1：会话加载中的行级 loading 态（图标转圈 + 按钮禁用） ── */
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null);
  /* ── P2-8（QA 二期）：选中项滚入可视区 —— 列表不重排，选中项可能在视口外 ── */
  const itemRefs = useRef(new Map<string, HTMLDivElement>());
  useEffect(() => {
    if (!currentSessionId) return;
    const el = itemRefs.current.get(currentSessionId);
    if (el) el.scrollIntoView({ block: "nearest" });
  }, [currentSessionId, sessions.length]);
  /* ── P2-14：渲染上限兜底（>80 条时先渲染前 80，防 DOM 爆量） ── */
  const [showAllSessions, setShowAllSessions] = useState(false);
  const SESSION_RENDER_CAP = 80;

  /* ── 最近会话（挂载拉取一次） ── */
  useEffect(() => {
    setLoading(true);
    api
      .getSessions(undefined)
      .then((res) => {
        const list = (res.sessions as Session[]).filter(
          (s) => s.name || s.summary || s.messageCount > 0
        );
        /* P1-8：原来在这里 slice(0,20)，超过 20 条的会话在侧栏永远不出现，
           "查看全部 →" 也就成了一个摆设。改为全量入 store，滚动区自己滚。 */
        setSessions(list);
      })
      .catch(() => setSessions([]))
      .finally(() => setLoading(false));
    /* P1-7：持久化的 currentSessionId 若无已加载消息支撑（刷新后停在 Hero 态），
       复位为空 —— 避免侧栏出现「未加载却高亮」的假选中。 */
    const cs = useChatStore.getState();
    if (cs.currentSessionId && cs.messages.length === 0) cs.setSessionId("");
  }, [setSessions, setLoading]);

  /* ── 恢复历史会话（P0-1：全链路不再静默——loading 态 + 空会话/失败都有明确提示） ──
     QA 三期二步（并发防呆）：fetchSeq 守卫 —— 快速连点两个会话时，
     过期响应不再覆盖新选中的会话内容（竞态窗口虽小但存在） ── */
  const selectSeqRef = useRef(0);
  const handleSelectSession = (session: Session) => {
    if (session.projectPath && !session.projectPathValid) {
      useChatStore.getState().setStatusText("该会话的项目文件夹已失效，请先重新选择项目");
      setTimeout(() => useChatStore.getState().setStatusText(""), 3000);
      return;
    }
    if (session.projectPath) {
      useUIStore.getState().setProjectPath(session.projectPath);
    }
    const { clearMessages: cm, setSessionId: ss, loadHistoryMessages: lhm } = useChatStore.getState();
    cm();
    ss(session.id);
    setLoadingSessionId(session.id);
    const seq = ++selectSeqRef.current;
    const clearToast = (msg: string, ms: number) => {
      useChatStore.getState().setStatusText(msg);
      setTimeout(() => useChatStore.getState().setStatusText(""), ms);
    };
    api
      .getSessionMessages(session.id, { offset: 0, limit: 50 })
      .then((res) => {
        if (seq !== selectSeqRef.current) return; // 后端审查三期：过期响应丢弃
        if (res.messages.length > 0) {
          lhm(res.messages as Parameters<typeof lhm>[0], res.total, 0);
        } else {
          clearToast("该会话暂无消息记录", 2600);
        }
      })
      .catch(() => { if (seq === selectSeqRef.current) clearToast("会话加载失败，请检查本地服务后重试", 3200); })
      .finally(() => { if (seq === selectSeqRef.current) setLoadingSessionId(null); });
  };

  const filtered = sessions.filter((s) => {
    if (!sessionQuery.trim()) return true;
    const q = sessionQuery.toLowerCase();
    return (
      (s.name || "").toLowerCase().includes(q) ||
      (s.summary || "").toLowerCase().includes(q) ||
      s.id.toLowerCase().includes(q)
    );
  });

  const newTask = () => {
    clearMessages();
    setSessionId("");
    if (!useUIStore.getState().projectPath) setFolderBrowserOpen(true);
  };

  /* ── #19 重命名：开始 / 提交 / 取消 ── */
  const startRename = (s: Session) => {
    setEditingId(s.id);
    setEditValue(displaySessionTitle(s));
  };
  const commitRename = async (id: string) => {
    const next = editValue.trim();
    setEditingId(null);
    if (!next) return;
    const before = sessions.find((x) => x.id === id);
    /* P0-4：先乐观回写（界面立刻响应），再落库；失败则还原并提示 */
    updateSessionName(id, next);
    try {
      await api.renameSession(id, next);
    } catch {
      if (before) updateSessionName(id, before.name || before.summary || "");
      showToast("重命名失败，已还原", "error");
    }
  };
  const cancelRename = () => setEditingId(null);

  /* ── P0-4：真正删除会话（先确认，再调接口，失败还原） ── */
  const confirmDelete = async (id: string) => {
    const removed = sessions.find((x) => x.id === id);
    if (!removed) return;
    setPendingDeleteId(null);
    setDeletingId(id);
    removeSession(id);
    if (currentSessionId === id) {
      clearMessages();
      setSessionId("");
    }
    try {
      await api.deleteSession(id);
      showToast("会话已删除", "success");
    } catch {
      setSessions([removed, ...sessions.filter((x) => x.id !== id)]);
      showToast("删除失败，已恢复", "error");
    } finally {
      setDeletingId(null);
    }
  };

  if (!sidebarOpen) {
    return null; // Stage2-e：折叠态不留幽灵窄条，由 TopBar 切换按钮接管
  }

  return (
    <aside
      className="w-[232px] flex-shrink-0 relative overflow-hidden panel-transition z-10
                 bg-slate-800 border-r border-hairline-strong flex flex-col"
    >
      {/* ── Brand header（三头部统一 h-11） ── */}
      <div className="h-11 flex items-center gap-2.5 px-4 border-b border-hairline-strong flex-shrink-0">
        <img src="/kuro-cat.png" alt="Kuro" className="w-7 h-7 rounded-md object-cover flex-shrink-0" />
        <div className="flex-1 min-w-0">
          <div className="text-[13px] font-display font-semibold text-mist truncate leading-tight">Kuro</div>
          <div className="text-[10px] text-steel-600 truncate leading-tight">Autonomous Agent CLI</div>
        </div>
        <button
          onClick={toggleSidebar}
          aria-label="收起侧边栏"
          className="p-1.5 rounded-md hover:bg-surface-inset text-steel-500 hover:text-mist transition-colors flex-shrink-0"
        >
          <ChevronLeft size={15} />
        </button>
      </div>

      {/* ── 新建任务 + 统一搜索（替代散落的底部搜索） ── */}
      <div className="px-3 pt-3 space-y-2 flex-shrink-0">
        <button
          onClick={newTask}
          className="w-full h-9 flex items-center justify-center gap-2 rounded-lg
                     bg-white hover:bg-surface-inset border border-hairline
                     text-mist text-[13px] font-medium transition-all active:scale-[0.98]"
        >
          <Plus size={15} strokeWidth={2.25} />
          <span>新建任务</span>
        </button>
        <div className="relative">
          <Search size={13} className="absolute left-2.5 top-2 text-steel-600" />
          <input
            value={sessionQuery}
            onChange={(e) => setSessionQuery(e.target.value)}
            placeholder="搜索历史任务..."
            className="w-full pl-8 pr-7 py-1.5 rounded-lg text-xs bg-inset border border-transparent
                       text-text-secondary placeholder-steel-600
                       focus:outline-none focus:border-accent-focus/40 focus:bg-white transition"
          />
          {sessionQuery && (
            <button
              onClick={() => setSessionQuery("")}
              className="absolute right-2 top-1.5 p-0.5 text-steel-600 hover:text-mist"
              aria-label="清除搜索"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* ── 会话列表（语义标题 + 置灰 + 选中态） ── */}
      <div className="kuro-scroll-thin flex-1 min-h-0 overflow-y-auto px-3 pt-3 pb-2">
        <div className="px-1 mb-1 flex items-center justify-between">
          <span className="text-[11px] font-medium text-steel-600">进行中与最近会话</span>
          <span className="text-[10px] font-mono text-steel-600">{filtered.length}</span>
        </div>
        {loading && sessions.length === 0 ? (
          <div className="mt-2 space-y-1.5 px-1" aria-busy="true" aria-label="正在加载会话">
            <div className="h-6 w-11/12 rounded-md bg-inset-hover animate-pulse" />
            <div className="h-6 w-4/5 rounded-md bg-inset-hover animate-pulse" />
            <div className="h-6 w-5/6 rounded-md bg-inset-hover animate-pulse" />
            <div className="h-6 w-2/3 rounded-md bg-inset-hover animate-pulse" />
          </div>
        ) : (
          <div className="mt-1 space-y-0.5">
            {filtered.length === 0 && (
              <div className="mt-3 mx-1 px-3 py-5 rounded-lg border border-hairline
                              flex flex-col items-center text-center gap-1.5">
                <MessageSquare size={18} className="text-text-disabled" />
                <span className="text-[12px] text-text-secondary">
                  {sessionQuery ? "没有匹配的会话" : "还没有任何会话"}
                </span>
                <span className="text-[11px] text-text-muted leading-relaxed">
                  {sessionQuery
                    ? "换个关键词，或清空搜索框"
                    : "点上方「新建任务」，或在下方输入框直接描述你要做的事"}
                </span>
              </div>
            )}
            {(showAllSessions ? filtered : filtered.slice(0, SESSION_RENDER_CAP)).map((s) => {
              const invalid = Boolean(s.projectPath && !s.projectPathValid);
              const active = s.id === currentSessionId;
              const editing = editingId === s.id;
              const confirming = pendingDeleteId === s.id;
              const busy = deletingId === s.id;
              return (
                <div
                  key={s.id}
                  ref={(el) => { if (el) itemRefs.current.set(s.id, el); else itemRefs.current.delete(s.id); }}
                  className={`kuro-side-row group relative w-full rounded-md transition-colors ${
                    invalid
                      ? "opacity-45 text-steel-600"
                      : active
                        ? "bg-accent-focus/12 text-mist"
                        : "text-text-secondary hover:bg-inset-hover hover:text-mist"
                  }`}
                >
                  {active && (
                    <span className="absolute left-0 top-1/2 -translate-y-1/2 w-0.5 h-4 rounded-full bg-accent-focus" />
                  )}

                  {/* ── P0-4 行内二次确认：删除是破坏性操作，不再一点就没 ── */}
                  {confirming && (
                    <div className="flex items-center gap-1.5 px-2.5 py-1.5">
                      <span className="flex-1 min-w-0 text-[12px] text-text-secondary truncate">
                        删除这条会话？
                      </span>
                      <button
                        autoFocus
                        onClick={() => confirmDelete(s.id)}
                        className="px-2 py-0.5 rounded text-[11px] font-medium
                                   bg-kuro-rose text-white hover:bg-kuro-rose/90 transition-colors"
                      >
                        删除
                      </button>
                      <button
                        onClick={() => setPendingDeleteId(null)}
                        className="px-2 py-0.5 rounded text-[11px] text-text-secondary
                                   hover:bg-inset-hover hover:text-text-primary transition-colors"
                      >
                        取消
                      </button>
                    </div>
                  )}

                  {confirming ? null : editing ? (
                    /* ── #19 原位重命名输入 ── */
                    <input
                      autoFocus
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitRename(s.id);
                        if (e.key === "Escape") cancelRename();
                      }}
                      onBlur={() => commitRename(s.id)}
                      className="w-full ml-1 px-2 py-1 rounded-md text-[13px] leading-snug
                                 bg-surface-app border border-hairline-strong text-text-primary shadow-sm
                                 focus:outline-none focus:border-accent-focus transition"
                    />
                  ) : (
                    <button
                      onClick={() => handleSelectSession(s)}
                      disabled={invalid || loadingSessionId === s.id}
                      className={`w-full px-3 py-1.5 pr-14 rounded-md text-left transition-colors ${
                        invalid || loadingSessionId === s.id ? "cursor-not-allowed" : ""
                      }`}
                      title={invalid ? "项目文件夹已失效" : displaySessionTitle(s)}
                    >
                      <span className="flex items-center gap-1.5">
                        {loadingSessionId === s.id ? (
                          <Loader2 size={12} className="flex-shrink-0 text-accent-focus animate-spin" />
                        ) : (
                          <MessageSquare size={12} className="flex-shrink-0 text-steel-600" />
                        )}
                        <span className="block text-[13px] truncate leading-snug">
                          {displaySessionTitle(s)}
                        </span>
                      </span>
                    </button>
                  )}

                  {/* ── #19 悬停淡入的操作按钮 ── */}
                  {!editing && !confirming && !invalid && (
                    <div className="kuro-side-actions absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
                      <button
                        onClick={(e) => { e.stopPropagation(); startRename(s); }}
                        aria-label="重命名会话"
                        className="p-1 rounded-md text-steel-600 hover:text-mist hover:bg-slate-700 transition-colors"
                      >
                        <Pencil size={11} />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setPendingDeleteId(s.id);
                        }}
                        disabled={busy}
                        aria-label={`删除会话：${displaySessionTitle(s)}`}
                        title="删除会话"
                        className="p-1 rounded-md text-text-muted hover:text-kuro-rose hover:bg-inset-hover transition-colors disabled:opacity-40"
                      >
                        {busy ? <Loader2 size={11} className="animate-spin" /> : <Trash2 size={11} />}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {/* P2-14：渲染上限兜底——超出部分一键展开（搜索始终作用于全量） */}
        {!showAllSessions && filtered.length > SESSION_RENDER_CAP && (
          <button
            onClick={() => setShowAllSessions(true)}
            className="mt-1 w-[calc(100%-8px)] mx-1 px-3 py-1.5 text-[11px] text-text-muted
                       hover:text-accent-focus hover:bg-inset-hover rounded-md transition-colors"
          >
            已显示 {SESSION_RENDER_CAP} 条 · 展开其余 {filtered.length - SESSION_RENDER_CAP} 条
          </button>
        )}

        {/* 列表已全量加载，这条只在"会话多到需要检索"时才有意义 */}
        {sessions.length > 8 && (
          <button
            onClick={() => setHistoryModalOpen(true)}
            className="mt-1 mb-2 px-3 py-1.5 text-[11px] text-text-muted
                       hover:text-accent-focus hover:bg-inset-hover rounded-md transition-colors flex items-center gap-1"
          >
            搜索全部 {sessions.length} 条会话
            <ArrowRight size={11} />
          </button>
        )}
      </div>

      {/* ── 固定底端检查点区（不被长列表推离视口） ── */}
      <div className="flex-shrink-0 px-2.5 py-1.5 border-t border-hairline bg-slate-800">
        <button
          onClick={() => setShowCheckpoints(!showCheckpoints)}
          aria-expanded={showCheckpoints}
          className="w-full flex items-center justify-between px-2 py-1.5 rounded-md text-[11px] font-medium text-text-secondary hover:text-mist hover:bg-inset-hover transition-colors"
        >
          <span className="flex items-center gap-1.5">
            <History size={12} />
            最近代码检查点
          </span>
          <ChevronDown size={11} className={`transition-transform ${showCheckpoints ? "rotate-180" : ""}`} />
        </button>
        {showCheckpoints && (
          <div className="sidebar-content-enter mt-1 max-h-56 overflow-y-auto rounded-lg border border-hairline bg-surface-app">
            <CheckpointTimeline />
          </div>
        )}
      </div>

      {/* ── 单行页脚（原型规格：替代三层堆叠） ── */}
      <div className="flex-shrink-0 border-t border-hairline-strong px-2.5 py-2 flex items-center justify-between bg-surface-panel">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-full bg-accent text-gray-50 flex items-center justify-center text-[12px] font-semibold flex-shrink-0">
            K
          </div>
          <div className="truncate">
            <div className="text-xs font-medium text-mist truncate leading-tight">本地开发者</div>
            <div className="text-[10px] text-steel-600 font-mono truncate leading-tight">127.0.0.1:5173 · 已就绪</div>
          </div>
        </div>
        <button
          onClick={() => setSettingsOpen(!settingsOpen)}
          aria-expanded={settingsOpen}
          aria-label="设置与工具箱"
          className="p-1.5 rounded-lg text-steel-500 hover:text-mist hover:bg-inset-hover transition-colors flex-shrink-0"
        >
          <Settings size={15} />
        </button>
        {settingsOpen && (
          <div className="absolute bottom-14 right-2.5 w-52 rounded-lg bg-white border border-hairline-strong shadow-xl py-1 z-30">
            <button
              onClick={() => { setSettingsOpen(false); useUIStore.getState().setSettingsPageOpen(true); }}
              className="w-full flex items-center gap-2 px-3 py-2 text-[13px] text-text-secondary hover:bg-inset-hover hover:text-mist transition-colors text-left"
            >
              <Settings size={14} />
              设置
            </button>
            <button
              onClick={() => {
                setSettingsOpen(false);
                useUIStore.getState().setRightPanelOpen(true);
                useUIStore.getState().setRightSidebarTab("extensions");
              }}
              className="w-full flex items-center gap-2 px-3 py-2 text-[13px] text-text-secondary hover:bg-inset-hover hover:text-mist transition-colors text-left"
            >
              <Puzzle size={14} />
              工具箱（MCP / 技能 / 插件）
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
