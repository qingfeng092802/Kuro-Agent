import { useEffect, useState } from "react";
import { RotateCcw, ArrowRight } from "lucide-react";
import MessageList from "./MessageList";
import InputBar from "./InputBar";
import SettingsPage from "../../pages/SettingsPage";
import { useUIStore } from "../../stores/uiStore";
import { useChatStore } from "../../stores/chatStore";
import { api } from "../../services/api";
import type { Session } from "../../types/session";

/**
 * 中间主舞台（状态驱动 + 触点1 空间下沉）：
 *  - Composer 保持单实例挂载，Hero↔沉底通过 spacer flex-grow 与
 *    max-h 塌缩做 FLIP 式补间（280ms Expo-Out），不再瞬间换树。
 *  - 消息区在 Hero 态 max-h 塌隐（保留挂载以维持滚动位置）。
 */

function displaySessionTitle(s: Session): string {
  const raw = (s.name || s.summary || "").trim();
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("/")) {
    const parts = raw.split(/[\\/]/).filter(Boolean);
    return "任务 · " + (parts[parts.length - 1] || raw).slice(0, 36);
  }
  return raw.slice(0, 60) || s.id.slice(0, 8);
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} 天前`;
  return new Date(iso).toLocaleDateString("zh-CN");
}

export default function ChatPanel() {
  const { settingsPageOpen } = useUIStore();
  const messages = useChatStore((s) => s.messages);
  const isStreaming = useChatStore((s) => s.isStreaming);
  const isHero = messages.length === 0 && !isStreaming;

  const [recent, setRecent] = useState<Session | null>(null);
  useEffect(() => {
    if (!isHero) return;
    api
      .getSessions(undefined)
      .then((res) => {
        const list = (res.sessions as Session[]).filter(
          (s) =>
            (!s.projectPath || s.projectPathValid) &&
            Boolean(s.name || s.summary || s.messageCount > 0)
        );
        setRecent(list[0] ?? null);
      })
      .catch(() => {});
  }, [isHero]);

  /* P2-13（QA）：相对时间每分钟自愈刷新，跨天挂机不再显示过期快照 */
  const [, setClockTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setClockTick((x) => x + 1), 60_000);
    return () => clearInterval(t);
  }, []);

  /* ── Composer 正中（用户反馈"输入框要正中"）：
     问候头改为 absolute（bottom-full 锚定在 Composer 上方），不占 flex 流；
     Composer 成为 Hero 态唯一 flow 内容，被上下 1:1 spacer 精确居中——
     任何视口高度下严格成立，且问候头异步加载 resume pill 不再引起布局跳动。
     退出动画回归规范：淡出 + 上移（opacity/translate 过渡）。 ── */

  const handleResumeRecent = async () => {
    if (!recent) return;
    const { clearMessages, setSessionId, loadHistoryMessages } = useChatStore.getState();
    if (recent.projectPath && recent.projectPathValid) {
      useUIStore.getState().setProjectPath(recent.projectPath);
    }
    clearMessages();
    setSessionId(recent.id);
    try {
      const res = await api.getSessionMessages(recent.id, { offset: 0, limit: 50 });
      if (res.messages.length > 0) {
        loadHistoryMessages(
          res.messages as Parameters<typeof loadHistoryMessages>[0],
          res.total,
          0
        );
      }
    } catch {
      /* 历史加载失败不阻塞 */
    }
  };

  return (
    <main className="flex-1 flex flex-col min-w-0 min-h-0 relative">
      {settingsPageOpen && <SettingsPage />}

      {/* 顶部弹性 spacer：与底部 spacer 配合使 Hero 在主舞台 1:1 垂直居中 */}
      <div
        className={`transition-[flex-grow] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          isHero ? "grow" : "grow-0"
        }`}
        aria-hidden
      />

      {/* Hero 列（in-flow）：居中引导标题 + 最近有效会话，与下方 max-w-3xl 输入框同轴居中 */}
      <div
        className={`overflow-hidden flex-shrink-0 transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          isHero ? "max-h-[420px] opacity-100 py-4" : "max-h-0 opacity-0 py-0"
        }`}
        aria-hidden={!isHero}
      >
        <div className="px-4 sm:px-6 pb-2">
          <div className="w-full max-w-3xl mx-auto flex flex-col items-center text-center gap-2.5 mb-5">
            <h1 className="text-xl font-semibold text-mist tracking-tight leading-snug">
              今天想让 Kuro 构建或重构什么？
            </h1>
            <p className="text-xs text-steel-500 leading-relaxed">
              指派全栈特性、修复 Bug 或运行回归评测；文件 Diff 与终端流将在右侧画布按需展开。
            </p>
            {recent && (
              <button
                onClick={handleResumeRecent}
                className="mt-1 inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-[11px] font-medium
                           bg-accent-focus/10 hover:bg-accent-focus/15 text-accent-focus
                           border border-accent-focus/20 transition-colors max-w-full"
                title={displaySessionTitle(recent)}
              >
                <RotateCcw size={11} className="flex-shrink-0" />
                <span className="truncate max-w-[260px]">{displaySessionTitle(recent)}</span>
                <ArrowRight size={11} className="opacity-75 flex-shrink-0" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 对话流：flex flex-col min-h-0 使内部 MessageList flex-1 overflow-y-auto 正常接管滚动 */}
      <div
        className={`overflow-hidden transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          isHero ? "max-h-0 opacity-0 flex-none" : "max-h-full opacity-100 flex-1 min-h-0 flex flex-col pb-3"
        }`}
      >
        <MessageList />
      </div>

      {/* Composer（唯一挂载实例；Hero 与 docked 统一 max-w-3xl 同轴对齐） */}
      <div
        className={`px-4 sm:px-6 flex-shrink-0 transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          isHero ? "" : "pb-4 pt-1 bg-gradient-to-t from-charcoal-900 via-charcoal-900 to-transparent"
        }`}
      >
        <div className="relative">
          <div className="mx-auto max-w-3xl">
            <InputBar variant={isHero ? "hero" : "docked"} />
          </div>
        </div>
      </div>

      {/* 底部弹性 spacer */}
      <div
        className={`transition-[flex-grow] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          isHero ? "grow" : "grow-0"
        }`}
        aria-hidden
      />
    </main>
  );
}
