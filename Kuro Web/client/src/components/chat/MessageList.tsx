import { memo, useState, useCallback, useEffect, useMemo, useRef } from "react";
import { Loader2, Image as ImageIcon, FileText, RotateCcw, Brain, ChevronDown, AlertTriangle, ArrowDown, Check, X, Circle, Copy, Quote } from "lucide-react";
import { useChatStore } from "../../stores/chatStore";
import { useConfigStore } from "../../stores/configStore";
import { useUIStore } from "../../stores/uiStore";
import { useAutoScroll } from "../../hooks/useAutoScroll";
import { api } from "../../services/api";
import { wsService } from "../../services/websocket";
import MarkdownRenderer from "../shared/MarkdownRenderer";
import { showToast } from "../shared/Toast";
import ToolCallCard from "./ToolCallCard";
import ErrorBoundary from "../shared/ErrorBoundary";
import TaskResultCard from "./TaskResultCard";
import CompactDivider from "./CompactDivider";

const VIRTUAL_HISTORY_STYLE = {
  contentVisibility: "auto",
  containIntrinsicSize: "auto 120px",
} as const;

function formatTime(ts: number) {
  return new Date(ts).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function MessageList() {
  const messages = useChatStore((s) => s.messages);
  const isStreaming = useChatStore((s) => s.isStreaming);
  const currentAssistantId = useChatStore((s) => s.currentAssistantId);
  const streamingText = useChatStore((s) => s.streamingText);
  const statusText = useChatStore((s) => s.statusText);
  const hasMoreHistory = useChatStore((s) => s.hasMoreHistory);
  const historyOffset = useChatStore((s) => s.historyOffset);
  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const loadHistoryMessages = useChatStore((s) => s.loadHistoryMessages);
  const { containerRef, handleScroll } = useAutoScroll([messages, streamingText], isStreaming, currentSessionId ?? "");
  const [loadingMore, setLoadingMore] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const userScrolledRef = useRef(false);

  // P1-42：切会话时重置滚动状态（跨会话不残留"用户已上滚"标记）
  useEffect(() => {
    userScrolledRef.current = false;
    setShowScrollBottom(false);
  }, [currentSessionId]);

  // P1-42：滚离底部时显示「回到最新」悬浮按钮（监听挂在容器 scroll 上）
  const onContainerScroll = useCallback(() => {
    handleScroll();
    const el = containerRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    userScrolledRef.current = !atBottom;
    setShowScrollBottom(!atBottom);
  }, [handleScroll, containerRef]);

  const handleLoadMore = useCallback(async () => {
    if (!currentSessionId || loadingMore || !hasMoreHistory) return;
    setLoadingMore(true);
    try {
      const scrollEl = containerRef.current;
      // P1-42：prepend 前记录高度，加载后补偿 scrollTop，防止视口跳到新内容底部
      const prevHeight = scrollEl?.scrollHeight ?? 0;
      const res = await api.getSessionMessages(currentSessionId, {
        offset: historyOffset,
        limit: 50,
      });
      if (res.messages.length > 0) {
        loadHistoryMessages(
          res.messages as Parameters<typeof loadHistoryMessages>[0],
          res.total,
          historyOffset
        );
        requestAnimationFrame(() => {
          if (!scrollEl) return;
          const delta = scrollEl.scrollHeight - prevHeight;
          scrollEl.scrollTop += delta;
        });
      }
    } catch {
      /* ignore */
    } finally {
      setLoadingMore(false);
    }
  }, [currentSessionId, loadingMore, hasMoreHistory, historyOffset, loadHistoryMessages, containerRef]);

  const scrollToBottom = useCallback(() => {
    containerRef.current?.scrollTo({
      top: containerRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [containerRef]);

  const handleRegenerate = useCallback((assistantFirstIdx: number) => {
    const chat = useChatStore.getState();
    if (chat.isStreaming) return;
    if (!useUIStore.getState().projectPath) {
      showToast("请先选择项目目录", "info");
      return;
    }
    let prevUser: (typeof chat.messages)[number] | undefined;
    for (let i = assistantFirstIdx - 1; i >= 0; i--) {
      const m = chat.messages[i];
      if (m.role === "user" && !m.rolledBack && m.content.trim()) {
        prevUser = m;
        break;
      }
    }
    if (!prevUser) {
      showToast("未找到可重新生成的用户消息", "info");
      return;
    }
    const prompt = prevUser.content.trim();
    if (prompt.startsWith("/compact")) {
      showToast("压缩指令不支持重新生成", "info");
      return;
    }
    const { model, effort, apiKey } = useConfigStore.getState();
    const { runMode } = useUIStore.getState();
    const attachmentPaths = prevUser.attachments
      ?.map((a) => a.serverPath)
      .filter((p): p is string => Boolean(p));
    chat.addUserMessage(prompt, prevUser.attachments);
    wsService.send("send_message", {
      prompt,
      model,
      effort,
      runMode,
      apiKey: apiKey || undefined,
      sessionId: chat.currentSessionId || undefined,
      attachmentPaths: attachmentPaths?.length ? attachmentPaths : undefined,
    });
    chat.startStreaming();
  }, []);

  // QA 三期 P1-3：分组计算 memo 化 —— messages/isStreaming/currentAssistantId 变化才重算，
  // 产出引用稳定的 renderItems，配合 AssistantGroup 的 memo 跳过未变组重渲
  const grouped = useMemo(() => {
          // Find the index of the last compact divider to dim messages before it
          const lastCompactIdx = messages.reduce(
            (acc, m, i) => (m.role === "system" && m.compactData ? i : acc), -1
          );

          // Group consecutive rolledBack messages into collapsible groups
          type MsgRef = { msg: typeof messages[0]; idx: number };
          type DisplayItem =
            | { kind: "msg"; msg: typeof messages[0]; idx: number }
            | { kind: "rolledBackGroup"; items: MsgRef[] };

          const displayItems: DisplayItem[] = [];
          let mi = 0;
          while (mi < messages.length) {
            if (messages[mi].rolledBack) {
              const group: MsgRef[] = [];
              while (mi < messages.length && messages[mi].rolledBack) {
                group.push({ msg: messages[mi], idx: mi });
                mi++;
              }
              displayItems.push({ kind: "rolledBackGroup", items: group });
            } else {
              displayItems.push({ kind: "msg", msg: messages[mi], idx: mi });
              mi++;
            }
          }

          const isCurrentAssistant = (id: string) =>
            isStreaming && id === currentAssistantId;

          // 滤掉无任何可见内容的 assistant 消息
          const visibleItems = displayItems.filter((item) => {
            if (item.kind !== "msg") return true;
            const m = item.msg;
            if (m.role !== "assistant") return true;
            return Boolean(
              m.content || m.toolCalls?.length || m.taskResult || m.thinking ||
              isCurrentAssistant(m.id)
            );
          });

          // ── 消息组聚合（左右对话式布局）：连续 assistant 共享一次头像/名字 ──
          type RenderItem =
            | { kind: "user"; msg: typeof messages[0]; idx: number }
            | { kind: "system"; msg: typeof messages[0]; idx: number }
            | { kind: "aiGroup"; items: MsgRef[] }
            | { kind: "rolledBackGroup"; items: MsgRef[] };

          const renderItems: RenderItem[] = [];
          for (const item of visibleItems) {
            if (item.kind === "rolledBackGroup") {
              renderItems.push({ kind: "rolledBackGroup", items: item.items });
              continue;
            }
            const { msg, idx } = item;
            if (msg.role === "user") { renderItems.push({ kind: "user", msg, idx }); continue; }
            if (msg.role === "system") { renderItems.push({ kind: "system", msg, idx }); continue; }
            const last = renderItems[renderItems.length - 1];
            if (last && last.kind === "aiGroup") {
              last.items.push({ msg, idx });
            } else {
              renderItems.push({ kind: "aiGroup", items: [{ msg, idx }] });
            }
          }

          const dimmedBanner = (
            <div className="text-[10px] text-text-muted text-center mb-3 px-4 py-1 rounded bg-inset border border-hairline">
              以下为完整历史记录 — Kuro 已将这些内容压缩为摘要，不再逐条记忆
            </div>
          );

    return { items: renderItems, lastCompactIdx, dimmedBanner };
  }, [messages, isStreaming, currentAssistantId]);

  return (
    <div
      ref={containerRef}
      onScroll={onContainerScroll}
      className="kuro-scroll-thin flex-1 min-h-0 overflow-y-auto overscroll-contain relative"
    >
      <div className="max-w-4xl mx-auto w-full px-3 py-4 sm:px-6 sm:py-6 space-y-5 sm:space-y-6">
        {/* Load more history button（P1-24：sticky 顶部常驻） */}
        {hasMoreHistory && (
          <div className="sticky top-0 z-10 flex justify-center pt-2 pb-1 -mx-3 sm:-mx-6 px-3 sm:px-6 bg-charcoal-900/85 backdrop-blur-sm">
            <button
              onClick={handleLoadMore}
              disabled={loadingMore}
              className="flex items-center gap-2 px-4 py-1.5 rounded-full border border-hairline-strong text-xs text-text-secondary hover:text-text-primary hover:border-hairline-strong bg-inset hover:bg-inset-hover transition-all disabled:opacity-50"
            >
              {loadingMore ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <span>↑</span>
              )}
              加载更早的消息
            </button>
          </div>
        )}

        {/* P1-24：首轮流式且尚无消息时给加载占位，不再纯白 */}
        {messages.length === 0 && isStreaming && (
          <div className="flex flex-col items-center justify-center min-h-[58vh] gap-3 select-none">
            <Loader2 size={22} className="animate-spin text-steel-500" />
            <span className="text-xs text-steel-500">Agent 正在思考…</span>
          </div>
        )}

        {grouped.items.map((item, renderIdx) => {
            const historyStyle =
              grouped.items.length > 40 && renderIdx < grouped.items.length - 20
                ? VIRTUAL_HISTORY_STYLE
                : undefined;
            if (item.kind === "rolledBackGroup") {
              return (
                <div key={`rb-${item.items[0].msg.id}`} style={historyStyle}>
                  <RolledBackGroup items={item.items} />
                </div>
              );
            }
            if (item.kind === "system") {
              const isDimmed = grouped.lastCompactIdx >= 0 && item.idx < grouped.lastCompactIdx;
              return (
                <div key={item.msg.id} data-kuro-role="system" style={historyStyle} className={`min-w-0 ${isDimmed ? "opacity-50" : ""}`}>
                  {isDimmed && item.idx === 0 && grouped.dimmedBanner}
                  <CompactDivider
                    tokensBefore={item.msg.compactData!.tokensBefore}
                    tokensAfter={item.msg.compactData!.tokensAfter}
                    summary={item.msg.compactData!.summary}
                  />
                </div>
              );
            }
            if (item.kind === "user") {
              const isDimmed = grouped.lastCompactIdx >= 0 && item.idx < grouped.lastCompactIdx;
              return (
                <div key={item.msg.id} data-kuro-role="user" style={historyStyle} className={`min-w-0 ${isDimmed ? "opacity-50" : ""}`}>
                  {isDimmed && item.idx === 0 && grouped.dimmedBanner}
                  <UserBubble
            content={item.msg.content}
            attachments={item.msg.attachments}
            enter={isStreaming && item.idx === messages.length - 1}
          />
                </div>
              );
            }
            // aiGroup — 整组共用一个 data-kuro-role，内部消息零重复头像
            const first = item.items[0];
            const isDimmed = grouped.lastCompactIdx >= 0 && first.idx < grouped.lastCompactIdx;
            const groupActive = item.items.some((it) => isStreaming && it.msg.id === currentAssistantId);
            return (
              <div
                key={`ai-${first.msg.id}`}
                data-kuro-role="assistant"
                style={groupActive ? undefined : historyStyle}
                className={`min-w-0 ${isDimmed ? "opacity-50" : ""}`}
              >
                {isDimmed && first.idx === 0 && grouped.dimmedBanner}
                <AssistantGroup
                  items={item.items}
                  streamingText={groupActive ? streamingText : undefined}
                  statusText={groupActive ? statusText : undefined}
                  onRegenerate={handleRegenerate}
                />
              </div>
            );
        })}

      </div>

      {/* P1-42：滚离底部时悬浮「回到最新」按钮 */}
      {showScrollBottom && (
        <button
          onClick={scrollToBottom}
          className="absolute bottom-4 right-6 z-20 flex items-center gap-1.5 px-3 py-1.5 rounded-full
                     bg-white border border-hairline-strong shadow-md text-xs text-text-secondary hover:text-mist
                     hover:border-hairline-strong transition-colors"
          title="回到最新消息"
        >
          <ArrowDown size={12} />
          最新
        </button>
      )}
    </div>
  );
}

/* ── Rolled-back messages: collapsible group ── */
function RolledBackGroup({
  items,
}: {
  items: { msg: import("../../types/agent").ChatMessage; idx: number }[];
}) {
  const [expanded, setExpanded] = useState(false);
  const count = items.length;

  return (
    <div>
      {/* Divider + summary toggle */}
      <div className="flex items-center gap-3 py-2 my-2">
        <div className="flex-1 h-px bg-state-warning/20" />
        <button
          onClick={() => setExpanded(!expanded)}
          className="flex items-center gap-1.5 px-3 py-1 rounded-full
                     bg-state-warning/5 border border-state-warning/15
                     text-[11px] text-state-warning/70 hover:text-state-warning
                     hover:bg-state-warning/10 transition-colors"
        >
          <RotateCcw size={10} />
          <span>{count} 条已回滚消息</span>
          <span className="text-[9px] text-text-muted ml-1">
            {expanded ? "收起" : "展开"}
          </span>
        </button>
        <div className="flex-1 h-px bg-state-warning/20" />
      </div>

      {/* Expanded: show original messages with reduced opacity + amber left border */}
      {expanded && (
        <div className="border-l-2 border-state-warning/25 pl-4 ml-2 space-y-8 [&_*]:!text-text-muted [&_.prose]:!text-text-muted">
          {items.map(({ msg }) => (
            <div key={msg.id}>
              {msg.role === "system" && msg.compactData ? (
                <CompactDivider
                  tokensBefore={msg.compactData.tokensBefore}
                  tokensAfter={msg.compactData.tokensAfter}
                />
              ) : msg.role === "user" ? (
                <UserBubble content={msg.content} attachments={msg.attachments} />
              ) : (
                <AssistantGroup items={[{ msg, idx: -1 }]} />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── AI avatar: 黑猫头（延哥提供的头像裁切图） ── */
function AiAvatar({ state }: { state?: "idle" | "working" | "approval" }) {
  const glow =
    state === "approval"
      ? " kuro-avatar-approval"
      : state === "working"
        ? " kuro-avatar-working"
        : "";
  return (
    <span
      data-kuro-avatar
      className={"relative block w-8 h-8 rounded-full flex-shrink-0 select-none" + glow}
    >
      <img
        src="/kuro-avatar.png"
        alt="Kuro"
        className="w-8 h-8 rounded-full object-cover border border-hairline-strong select-none block"
      />
    </span>
  );
}

/* ── 用户消息：右对齐气泡，无头像/名字/时间戳（左右对话式布局） ── */
/* #17 SPEC-UI-26：悬停在气泡左侧淡入「复制 / 引用」操作栏 */
function UserBubble({ content, attachments, enter }: { content: string; attachments?: import("../../types/agent").Attachment[]; enter?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={`kuro-msg-row group flex items-center justify-end gap-1 min-w-0 ${enter ? "kuro-msg-enter" : ""}`}>
      <div className="kuro-msg-actions flex items-center gap-0.5 flex-shrink-0">
        <button
          onClick={() => {
            navigator.clipboard?.writeText(content).then(() => {
              setCopied(true);
              showToast("已复制消息", "success");
              setTimeout(() => setCopied(false), 1200);
            }).catch(() => {});
          }}
          aria-label="复制消息"
          className="p-1.5 rounded-md text-steel-600 hover:text-mist hover:bg-inset-hover transition-colors"
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
        </button>
        <button
          onClick={() => {
            useUIStore.getState().setPrefillInput("> " + content.replace(/\n/g, "\n> ") + "\n\n");
            showToast("已引用到输入框", "info");
          }}
          aria-label="引用消息"
          className="p-1.5 rounded-md text-steel-600 hover:text-mist hover:bg-inset-hover transition-colors"
        >
          <Quote size={13} />
        </button>
      </div>
      <div
        className="max-w-[85%] px-4 py-2.5 rounded-2xl rounded-br-md bg-blue-50 border border-blue-100
                   text-blue-900 text-sm leading-relaxed break-words"
        title={content.length > 80 ? content : undefined}
      >
        <MarkdownRenderer content={content} />
        {attachments && attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-2">
            {attachments.map((a) => (
              <span
                key={a.id}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gray-50 border border-blue-200/70 text-xs text-blue-900/80"
              >
                {a.type.startsWith("image/") ? (
                  <ImageIcon size={12} className="text-blue-500" />
                ) : (
                  <FileText size={12} className="text-blue-400" />
                )}
                {a.name}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Tool call grouping (D9) ─────────────────────────────────

type ToolCallDisplayItem =
  | { type: "single"; tc: import("../../types/agent").ToolCall }
  | { type: "group"; toolName: string; items: import("../../types/agent").ToolCall[] };

/** Group ≥3 consecutive same-type tool calls into a foldable group. */
function groupToolCalls(
  toolCalls: import("../../types/agent").ToolCall[],
  threshold = 3
): ToolCallDisplayItem[] {
  const result: ToolCallDisplayItem[] = [];
  let i = 0;
  while (i < toolCalls.length) {
    const name = toolCalls[i].toolName;
    let j = i + 1;
    while (j < toolCalls.length && toolCalls[j].toolName === name) j++;
    const count = j - i;
    if (count >= threshold) {
      result.push({ type: "group", toolName: name, items: toolCalls.slice(i, j) });
    } else {
      for (let k = i; k < j; k++) result.push({ type: "single", tc: toolCalls[k] });
    }
    i = j;
  }
  return result;
}

const GROUP_LABELS: Record<string, string> = {
  Read: "读取了",
  Glob: "扫描了",
  Grep: "找到",
  Edit: "编辑了",
  Write: "创建了",
  Bash: "执行了",
  WebFetch: "请求了",
  WebSearch: "搜索了",
  Task: "派发了",
};
const GROUP_UNITS: Record<string, string> = {
  Read: "个文件",
  Glob: "个目录",
  Grep: "处匹配",
  Edit: "个文件",
  Write: "个文件",
  Bash: "条命令",
  WebFetch: "个链接",
  WebSearch: "次",
  Task: "个子任务",
};

function ToolCallGroup({
  toolName,
  items,
}: {
  toolName: string;
  items: import("../../types/agent").ToolCall[];
}) {
  const [expanded, setExpanded] = useState(false);
  const label = GROUP_LABELS[toolName] || "调用了";
  const unit  = GROUP_UNITS[toolName]  || "次";
  const allDone  = items.every((tc) => tc.status === "done");
  const anyError = items.some((tc) => tc.status === "error");
  const running  = items.some((tc) => tc.status === "running");

  return (
    <div className="w-full min-w-0">
      <button
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-hairline bg-inset hover:bg-inset-hover transition-colors w-full text-left"
      >
        {/* P2-27：状态字形统一为 Lucide 图标 */}
        <span className={`flex-shrink-0 ${anyError ? "text-state-error" : allDone ? "text-state-success/80" : "text-state-warning/80"}`}>
          {anyError ? (
            <X size={11} />
          ) : running ? (
            <Loader2 size={11} className="animate-spin" />
          ) : allDone ? (
            <Check size={11} />
          ) : (
            <Circle size={9} />
          )}
        </span>
        <span className="text-[11px] text-text-secondary flex-1">
          {label} <span className="text-text-primary font-medium">{items.length}</span> {unit}
          <span className="text-text-muted ml-1">({toolName})</span>
        </span>
        <ChevronDown size={11} className={`text-text-muted transition-transform duration-200 ${expanded ? "rotate-180" : ""}`} />
      </button>
      {expanded && (
        <div className="pl-3 mt-1">
          {items.map((tc) => <ToolCallCard key={tc.id} toolCall={tc} />)}
        </div>
      )}
    </div>
  );
}

function renderToolCalls(toolCalls: import("../../types/agent").ToolCall[]) {
  return groupToolCalls(toolCalls).map((item, idx) =>
    item.type === "single"
      ? <ErrorBoundary key={item.tc.id} scope="ToolCall"><ToolCallCard toolCall={item.tc} /></ErrorBoundary>
      : <ToolCallGroup key={`grp-${item.items[0].id}`} toolName={item.toolName} items={item.items} />
  );
}

/* ── Thinking block：折叠态降噪（中性底色，仅左侧保留强调边），
      展开后才浮现蓝色 tint —— QA P1-5：蓝块高频出现会打断工具行的灰调节奏 ── */
function ThinkingBlock({ thinking }: { thinking: string }) {
  const [open, setOpen] = useState(false);
  /* QA 三期二步（思考流跟随）：展开且流式追加时自动滚到底部，
     用户上滑（scrollTop + clientHeight < scrollHeight - 24）则暂停跟随 */
  const preRef = useRef<HTMLPreElement>(null);
  const followRef = useRef(true);
  useEffect(() => {
    if (!open || !preRef.current) return;
    const el = preRef.current;
    if (followRef.current) el.scrollTop = el.scrollHeight;
  }, [open, thinking]);
  return (
    <div
      className={`w-full min-w-0 border-l-2 border-kuro-azure/70 rounded-r-lg overflow-hidden transition-colors ${
        open ? "bg-kuro-azure/5" : "bg-inset"
      }`}
    >
      <button
        onClick={() => setOpen(!open)}
        className={`w-full flex items-center gap-2 px-3 py-2 text-left transition-colors ${
          open ? "hover:bg-kuro-azure/10" : "hover:bg-inset-hover"
        }`}
      >
        <Brain
          size={12}
          className={`flex-shrink-0 ${open ? "text-kuro-azure" : "text-steel-500"}`}
        />
        <span className={`text-[11px] font-medium flex-1 ${open ? "text-kuro-azure" : "text-text-secondary"}`}>
          思考过程
        </span>
        <ChevronDown
          size={12}
          className={`transition-transform duration-200 ${
            open ? "text-kuro-azure/70 rotate-180" : "text-text-disabled"
          }`}
        />
      </button>
      {/* Stage2-d：grid-rows 折叠动画 */}
      <div
        className={`grid transition-[grid-template-rows] duration-200 ${
          open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
        }`}
      >
        <div className="overflow-hidden">
          <div className="px-4 py-2 border-t border-kuro-azure/10">
            <pre
              ref={preRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                followRef.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight < 24;
              }}
              className="animate-step-in text-xs font-mono text-steel-500 whitespace-pre-wrap leading-relaxed max-h-72 overflow-y-auto kuro-scroll-thin"
            >
              {thinking}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── 系统报错识别（历史 JSONL 无 is_error 标记，仅展示层启发式） ── */
const SYSTEM_ERROR_PATTERNS: RegExp[] = [
  /^There'?s an issue with the selected model/i,
  /^API Error/i,
  /^Error:\s/i,
  /^Failed to (start|connect|run|spawn)/i,
  /^模型.{0,12}(不可用|不存在|无响应)/,
  /^(无法连接|请求失败|调用失败|执行失败)/,
];

function looksLikeSystemError(text: string): boolean {
  const head = text.trim().slice(0, 200);
  return SYSTEM_ERROR_PATTERNS.some((re) => re.test(head));
}

/* ── 报错专属卡片：浅红底 + 红色警告图标，与普通回复明确区分 ── */
function ErrorCard({ content }: { content: string }) {
  return (
    <div className="flex items-start gap-2.5 rounded-lg border border-kuro-rose/25 border-l-2 border-l-kuro-rose bg-kuro-rose/5 px-3 py-2.5 min-w-0">
      <AlertTriangle size={14} className="text-kuro-rose mt-0.5 flex-shrink-0" />
      <div className="flex-1 min-w-0 text-sm text-text-primary leading-relaxed break-words">
        <MarkdownRenderer content={content} />
      </div>
    </div>
  );
}

/* ── AI 消息组：连续 assistant 输出共享一次头像/名字，内容纵向堆叠 ──
 * QA 三期 P1-3：memo 化 —— renderItems 已 useMemo 化，未活动组 props 全稳定 */
const AssistantGroup = memo(function AssistantGroup({
  items,
  streamingText,
  statusText,
  onRegenerate,
}: {
  items: { msg: import("../../types/agent").ChatMessage; idx: number }[];
  streamingText?: string;
  statusText?: string;
  onRegenerate?: (assistantFirstIdx: number) => void;
}) {
  const first = items[0].msg;
  const isStreaming = useChatStore((s) => s.isStreaming);
  const currentAssistantId = useChatStore((s) => s.currentAssistantId);
  const isCurrent = (id: string) => isStreaming && id === currentAssistantId;
  const permCount = useChatStore((s) => s.pendingPermissions.size);
  const groupActive = items.some((it) => isCurrent(it.msg.id));
  const avatarState: "idle" | "working" | "approval" = !groupActive
    ? "idle"
    : permCount > 0
      ? "approval"
      : "working";

  return (
    <div className={`kuro-msg-row group flex gap-3 min-w-0 ${items.some((it) => isCurrent(it.msg.id)) ? "kuro-msg-enter" : ""}`}>
      <AiAvatar state={avatarState} />
      <div className="flex flex-col gap-1.5 flex-1 min-w-0">
        {/* 组头：整组唯一 */}
        <div className="flex items-baseline gap-2 min-w-0 flex-wrap">
          <span className="text-[13px] font-semibold text-mist">Kuro</span>
          {first.timestamp && (
            <span className="text-[11px] text-steel-600 tabular-nums shrink-0">
              {formatTime(first.timestamp)}
            </span>
          )}
          {/* #17 SPEC-UI-26：悬停淡入「复制 / 重新生成」 */}
          {!groupActive && (
            <div className="kuro-msg-actions ml-auto flex items-center gap-0.5 flex-shrink-0">
              <button
                onClick={() => {
                  const text = items.map((it) => it.msg.content || "").filter(Boolean).join("\n\n");
                  navigator.clipboard?.writeText(text).then(() => {
                    showToast("已复制回复", "success");
                  }).catch(() => {});
                }}
                aria-label="复制回复"
                className="p-1.5 rounded-md text-steel-600 hover:text-mist hover:bg-inset-hover transition-colors"
              >
                <Copy size={13} />
              </button>
              <button
                onClick={() => onRegenerate?.(items[0].idx)}
                disabled={isStreaming}
                title={isStreaming ? "生成中无法重新生成" : "重新生成"}
                aria-label="重新生成"
                className="p-1.5 rounded-md text-steel-600 hover:text-mist hover:bg-inset-hover transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <RotateCcw size={13} />
              </button>
            </div>
          )}
        </div>
        {/* 组体：连续 Agent 动作（思考/BASH/工具/正文）用左侧 2px 引导线串起，零重复头像 */}
        <div
          className={`relative flex flex-col gap-1.5 min-w-0 pl-3.5 ${
            items.some((it) => isCurrent(it.msg.id)) ? "kuro-streaming-aura" : ""
          }`}
        >
          <span
            className="absolute left-0.5 top-1 bottom-1 w-0.5 rounded-full bg-hairline"
            aria-hidden
          />
          {items.map(({ msg }) => (
            <AssistantContent
              key={msg.id}
              msg={msg}
              isCurrent={isCurrent(msg.id)}
              streamingText={isCurrent(msg.id) ? streamingText : undefined}
              statusText={isCurrent(msg.id) ? statusText : undefined}
            />
          ))}
        </div>
      </div>
    </div>
  );
});

/* ── 思考中状态：spinner + 具体文案 + 计时（Stage2-d） ──
 * #2 SPEC-UI-26：100ms 步进，结束时定格为「思考用时 X.Xs」 */
function ThinkingStatus({ statusText }: { statusText: string }) {
  const [tenths, setTenths] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTenths((s) => s + 1), 100);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="flex items-center gap-2 py-1" aria-live="polite">
      <span className="agent-pulse-ring w-2 h-2 rounded-full bg-state-running flex-shrink-0" aria-hidden="true" />
      <span className="text-sm kuro-thinking-shimmer">{statusText}</span>
      <span className="text-[11px] font-mono text-steel-600 tabular-nums">
        {(tenths / 10).toFixed(1)}s
      </span>
    </div>
  );
}

/* ── 组内单条 assistant 消息的内容渲染 ── */
function AssistantContent({
  msg,
  isCurrent,
  streamingText: liveText,
  statusText,
}: {
  msg: import("../../types/agent").ChatMessage;
  isCurrent: boolean;
  streamingText?: string;
  statusText?: string;
}) {
  const { content, thinking, toolCalls, taskResult } = msg;
  const showErrorCard = Boolean(taskResult?.isError) || (Boolean(content) && looksLikeSystemError(content));

  return (
    <div className="min-w-0 w-full flex flex-col gap-2">
      {thinking && <ThinkingBlock thinking={thinking} />}
      {/* Committed text — 系统报错走 ErrorCard，普通文本无实心气泡 */}
      {content && (
        showErrorCard ? (
          <ErrorCard content={content} />
        ) : (
          <div className="text-steel-400 leading-relaxed text-sm break-words min-w-0">
            <MarkdownRenderer content={content} />
          </div>
        )
      )}
      {/* Live streaming text — also rendered as markdown for consistent formatting.
          kuro-typing：流式未完成时在渲染文本末尾追加主题色闪烁光标（QA 三期 P1-1） */}
      {liveText && (
        <div className="kuro-typing text-steel-400 leading-relaxed text-sm break-words min-w-0">
          <MarkdownRenderer content={liveText} streaming />
        </div>
      )}
      {/* Status indicator: shows when streaming but no text content yet */}
      {isCurrent && !content && !liveText && statusText && (
        <ThinkingStatus statusText={statusText} />
      )}
      {toolCalls && renderToolCalls(toolCalls)}
      {taskResult && <TaskResultCard result={taskResult} />}
    </div>
  );
}

