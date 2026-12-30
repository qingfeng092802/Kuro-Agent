import { useState, useRef, useCallback, useEffect, useLayoutEffect } from "react";
import { Square, Paperclip, ArrowUp, Sparkles, ShieldAlert, ImageUp, FolderOpen } from "lucide-react";
import { useChatStore } from "../../stores/chatStore";
import { useConfigStore } from "../../stores/configStore";
import { useUIStore, type RunMode } from "../../stores/uiStore";
import { wsService } from "../../services/websocket";
import { api } from "../../services/api";
import SlashCommandMenu, { type SlashCommandMenuHandle, type SlashCommand } from "./SlashCommandMenu";
import MentionMenu, { type MentionMenuHandle } from "./MentionMenu";
import AttachmentPreview from "./AttachmentPreview";
import ModelSelector from "../manage/ModelSelector";
import { formatCost, formatTokens } from "../../utils/costCalculator";
import { playUiSound } from "../../utils/kuroSound";
import type { Attachment } from "../../types/agent";

const RUN_MODES: { id: RunMode; label: string }[] = [
  { id: "default", label: "Default" },
  { id: "plan",    label: "Plan" },
  { id: "edit",    label: "Edit" },
];

const ACCEPTED_FILE_TYPES = "image/*,.txt,.md,.json,.js,.ts,.jsx,.tsx,.py,.css,.html,.xml,.yaml,.yml,.toml,.csv,.sh,.bat,.rs,.go,.java,.c,.cpp,.h,.hpp,.rb,.php,.sql,.log,.cfg,.ini,.env";
const MAX_ATTACHMENTS = 5;

export default function InputBar({ variant = "docked" }: { variant?: "hero" | "docked" }) {
  const [text, setText] = useState("");
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState("");

  /* ── @ 文件引用浮层状态 ── */
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const mentionStartRef = useRef(0); // '@' 在 text 中的下标
  const caretRef = useRef(0);

  /* ── 拖拽上传 ── */
  const [dragOver, setDragOver] = useState(false);

  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const slashMenuRef = useRef<SlashCommandMenuHandle>(null);
  const mentionMenuRef = useRef<MentionMenuHandle>(null);
  /* ── #15 发送历史：↑ 空输入时回溯上一条（仅本地 ref，不入 store） ── */
  const sentHistoryRef = useRef<string[]>([]);
  const historyCursorRef = useRef(-1);

  const isStreaming = useChatStore((s) => s.isStreaming);
  const statusText = useChatStore((s) => s.statusText);
  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const pendingPermCount = useChatStore((s) => s.pendingPermissions.size);
  const pendingFork = useChatStore((s) => s.pendingFork);
  const model = useConfigStore((s) => s.model);
  const effort = useConfigStore((s) => s.effort);
  const apiKey = useConfigStore((s) => s.apiKey);
  const { runMode, setRunMode, projectPath, prefillInput, setPrefillInput, setFolderBrowserOpen, historyModalOpen, settingsPageOpen } = useUIStore();

  const noProject = !projectPath;

  /* ── #16 上下文预警：≥80% 时给 Composer 加呼吸琥珀光环 ── */
  const ctxTokens = useChatStore((s) => s.contextTokens);
  const ctxMax = useChatStore((s) => s.contextMax);
  const ctxRatio = ctxMax > 0 ? ctxTokens / ctxMax : 0;
  const ctxWarning = ctxRatio >= 0.8;

  // Listen for Agent launch prefill
  useEffect(() => {
    if (prefillInput) {
      setText(prefillInput);
      setPrefillInput("");
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [prefillInput, setPrefillInput]);

  const cycleRunMode = () => {
    const idx = RUN_MODES.findIndex((m) => m.id === runMode);
    setRunMode(RUN_MODES[(idx + 1) % RUN_MODES.length].id);
  };

  /* P2-36：错误提示定时器登记到 ref，unmount/二次失败统一清理 */
  const uploadErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (uploadErrorTimerRef.current) clearTimeout(uploadErrorTimerRef.current);
    };
  }, []);

  /* ── 附件上传（点击选择 & 拖拽共用） ── */
  const uploadFiles = useCallback(async (files: File[]) => {
    if (!projectPath || files.length === 0 || uploading) return;

    const remaining = MAX_ATTACHMENTS - attachments.length;
    const toUpload = files.slice(0, remaining);
    if (toUpload.length === 0) return;

    setUploading(true);
    setUploadError("");
    try {
      const results: Attachment[] = [];
      for (const file of toUpload) {
        const meta = await api.uploadAttachment(file, projectPath);
        const previewUrl = file.type.startsWith("image/")
          ? URL.createObjectURL(file)
          : undefined;
        results.push({ ...meta, previewUrl });
      }
      setAttachments((prev) => [...prev, ...results]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "上传失败";
      setUploadError(msg);
      console.error("[attachment upload]", err);
      // P2-36：重置旧定时器，避免上一次失败提前清掉本次错误提示
      if (uploadErrorTimerRef.current) clearTimeout(uploadErrorTimerRef.current);
      uploadErrorTimerRef.current = setTimeout(() => setUploadError(""), 5000);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }, [attachments.length, projectPath, uploading]);

  const handleFileSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (!files) return;
      uploadFiles(Array.from(files));
    },
    [uploadFiles]
  );

  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachments((prev) => {
      const removed = prev.find((a) => a.id === id);
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return prev.filter((a) => a.id !== id);
    });
    if (projectPath) {
      api.deleteAttachment(id, projectPath).catch(() => {});
    }
  }, [projectPath]);

  /* ── 发送 ── */
  const handleSend = useCallback(() => {
    const prompt = text.trim();
    if (!prompt || isStreaming || noProject) return;

    // P0-2：离线时 send() 会被静默丢弃 → 不再伪造"已发送"，直接提示
    if (!wsService.connected) {
      useChatStore.getState().setStatusText("⚠ 未连接后端服务，消息未发送（请确认 :3001 后端已启动）");
      return;
    }

    if (prompt === "/compact" || prompt.startsWith("/compact ")) {
      if (!currentSessionId) {
        useChatStore.getState().setStatusText("⚠ 当前尚无会话历史，无法压缩");
        return;
      }
      const instructions = prompt.slice("/compact".length).trim();
      useChatStore.getState().addUserMessage(prompt);
      wsService.send("compact", {
        sessionId: currentSessionId,
        ...(instructions ? { instructions } : {}),
        ...(apiKey ? { apiKey } : {}),
      });
      useChatStore.getState().startStreaming();
      useChatStore.getState().setStatusText("正在压缩上下文...");
      playUiSound("send");
      setText("");
      setMentionOpen(false);
      setSlashMenuOpen(false);
      return;
    }

    const currentAttachments = attachments.length > 0 ? [...attachments] : undefined;
    const attachmentPaths = currentAttachments?.map((a) => a.serverPath).filter(Boolean) as string[] | undefined;

    useChatStore.getState().addUserMessage(prompt, currentAttachments);

    // If pendingFork is set, this message triggers a session fork
    const forkInfo = useChatStore.getState().pendingFork;
    wsService.send("send_message", {
      prompt, model, effort, runMode,
      apiKey: apiKey || undefined,
      sessionId: forkInfo?.sessionId || currentSessionId || undefined,
      forkSession: forkInfo ? true : undefined,
      attachmentPaths: attachmentPaths?.length ? attachmentPaths : undefined,
    });
    if (forkInfo) {
      useChatStore.getState().clearPendingFork();
    }

    useChatStore.getState().startStreaming();

    /* #26 发送音效 */
    playUiSound("send");

    setText("");
    /* #15：记录发送历史，供 ↑ 回溯 */
    sentHistoryRef.current = [...sentHistoryRef.current, prompt].slice(-50);
    historyCursorRef.current = -1;
    for (const a of attachments) {
      if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
    }
    setAttachments([]);
    setMentionOpen(false);
    setSlashMenuOpen(false);
    // P1-41：高度由 useLayoutEffect([text]) 统一重算
  }, [text, isStreaming, model, effort, runMode, noProject, currentSessionId, pendingFork, attachments]);

  const handleAbort = useCallback(() => wsService.send("abort", {}), []);

  /* ── QA 三期 P1-4：全局 Esc —— 浮层（菜单/弹窗）优先关闭；
        无浮层且流式中 → 中断生成（Agent 产品惯例的 Esc 中断）。
        他处弹窗（历史/设置/文件夹浏览器）开着时交给各自的 Escape 处理，
        本监听器不做任何事，避免双触发。 ── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const ui = useUIStore.getState();
      if (ui.historyModalOpen || ui.settingsPageOpen || ui.folderBrowserOpen) return;
      if (slashMenuOpen) { setSlashMenuOpen(false); e.preventDefault(); return; }
      if (mentionOpen) { setMentionOpen(false); setMentionQuery(""); e.preventDefault(); return; }
      if (isStreaming) { e.preventDefault(); handleAbort(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [slashMenuOpen, mentionOpen, isStreaming, handleAbort]);

  /* ── 浮层互斥：/ 优先（仅行首），其次 @ ── */
  const detectTriggers = (val: string, caret: number) => {
    // Slash command：仅当整段输入以 "/" 开头且未出现空格
    if (val.startsWith("/") && !val.includes(" ")) {
      setSlashMenuOpen(true);
      setSlashQuery(val.slice(1));
      setMentionOpen(false);
      setMentionQuery("");
      return;
    }
    setSlashMenuOpen(false);
    setSlashQuery("");

    // @ mention：caret 前的文本里找 "非词首 @token$"（支持输入中任意位置）
    const beforeCaret = val.slice(0, caret);
    const m = beforeCaret.match(/(^|\s)@([^\s@]*)$/);
    if (m && !noProject) {
      mentionStartRef.current = caret - m[2].length - 1;
      setMentionOpen(true);
      setMentionQuery(m[2]);
    } else {
      setMentionOpen(false);
      setMentionQuery("");
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    const overlayOpen = (slashMenuOpen && slashMenuRef.current) || (mentionOpen && mentionMenuRef.current);

    if (overlayOpen) {
      // Enter：浮层可消费则消费；否则关闭浮层并发送
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const handled = slashMenuOpen
          ? slashMenuRef.current?.handleKey(e.key)
          : mentionMenuRef.current?.handleKey(e.key);
        if (!handled) {
          setSlashMenuOpen(false);
          setSlashQuery("");
          setMentionOpen(false);
          setMentionQuery("");
          handleSend();
        }
        return;
      }
      // 导航键转发给当前浮层
      const forwarded = ["ArrowUp", "ArrowDown", "Tab", "Escape"];
      if (forwarded.includes(e.key)) {
        e.preventDefault();
        if (slashMenuOpen) slashMenuRef.current?.handleKey(e.key);
        else mentionMenuRef.current?.handleKey(e.key);
        return;
      }
      // Backspace 在 query 为空时关闭浮层（@ 场景下让默认删除继续）
      if (e.key === "Backspace" && ((slashMenuOpen && slashQuery === "") || (mentionOpen && mentionQuery === ""))) {
        if (slashMenuOpen) {
          e.preventDefault();
          slashMenuRef.current?.handleKey("Backspace");
          return;
        }
        setMentionOpen(false);
        return;
      }
    }

    // P1-14：中文输入法组合期间（选词/确认拼音）不触发发送
    if (e.nativeEvent.isComposing) return;

    /* ── #15 ↑ / ↓ 历史回溯：仅在本条输入为空或正在回溯时生效 ── */
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !overlayOpen) {
      const hist = sentHistoryRef.current;
      if (hist.length > 0 && (text === "" || historyCursorRef.current >= 0)) {
        e.preventDefault();
        if (e.key === "ArrowUp") {
          const next = historyCursorRef.current < 0
            ? hist.length - 1
            : Math.max(0, historyCursorRef.current - 1);
          historyCursorRef.current = next;
          setText(hist[next]);
        } else {
          if (historyCursorRef.current < 0) return;
          const next = historyCursorRef.current + 1;
          if (next >= hist.length) {
            historyCursorRef.current = -1;
            setText("");
          } else {
            historyCursorRef.current = next;
            setText(hist[next]);
          }
        }
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    const caret = e.target.selectionStart ?? val.length;
    caretRef.current = caret;
    setText(val);
    detectTriggers(val, caret);
  };

  /* P1-41：text 任何来源（手输/prefill/@插入/slash insert）统一在这里重算高度
     P1-3（QA）：上限 120→220 —— 任务型 Composer 需要更多可见行数，
     120px 约 5 行即出现内部滚动条，220px 约 9-10 行。
     QA 补充：空文本时直接吸附回 minHeight——挂载瞬间字体/布局未稳时
     scrollHeight 可能测到脏值（实测被撑到 220 后不再收缩），不再信任。 */
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const base = variant === "hero" ? 96 : 72;
    if (!text) {
      el.style.height = base + "px";
      return;
    }
    el.style.height = Math.max(Math.min(el.scrollHeight, 220), base) + "px";
  }, [text, variant]);

  /* 光标移动也可能切换 @ token 边界 */
  const handleSelect = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    caretRef.current = el.selectionStart ?? 0;
    detectTriggers(el.value, caretRef.current);
  };

  /* ── @ 选中：把 "@query" 替换为 "@path " ── */
  const handleMentionSelect = useCallback((path: string) => {
    const start = mentionStartRef.current;
    const end = caretRef.current;
    setText((prev) => {
      const next = prev.slice(0, start) + "@" + path + " " + prev.slice(end);
      // 恢复焦点并移动光标到插入文本末尾
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          const pos = start + path.length + 2;
          el.focus();
          el.setSelectionRange(pos, pos);
          caretRef.current = pos;
        }
      });
      return next;
    });
    setMentionOpen(false);
    setMentionQuery("");
  }, []);

  const handleSlashSelect = useCallback((cmd: SlashCommand) => {
    setSlashMenuOpen(false);
    setSlashQuery("");

    // "insert" — place text in input for user to add arguments, keep focus
    if (cmd.type === "insert" && cmd.insertText) {
      setText(cmd.insertText);
      requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }

    // "prompt" — send as message to the agent via WebSocket
    if (cmd.type === "prompt" && cmd.promptText) {
      const prompt = cmd.promptText;
      // P0-2：离线守卫（同 handleSend）
      if (!wsService.connected) {
        useChatStore.getState().setStatusText("⚠ 未连接后端服务，命令未执行");
        return;
      }
      const sid = useChatStore.getState().currentSessionId;
      const { model: m, effort: e, apiKey: k } = useConfigStore.getState();
      if (prompt === "/compact" || prompt.startsWith("/compact ")) {
        if (!sid) {
          useChatStore.getState().setStatusText("⚠ 当前尚无会话历史，无法压缩");
          return;
        }
        useChatStore.getState().addUserMessage(prompt);
        const instructions = prompt.slice("/compact".length).trim();
        wsService.send("compact", {
          sessionId: sid,
          ...(instructions ? { instructions } : {}),
          ...(k ? { apiKey: k } : {}),
        });
        useChatStore.getState().startStreaming();
        useChatStore.getState().setStatusText("正在压缩上下文...");
        setText("");
        if (textareaRef.current) textareaRef.current.style.height = "auto";
        return;
      }
      useChatStore.getState().addUserMessage(prompt);
      const { runMode: rm } = useUIStore.getState();
      wsService.send("send_message", {
        prompt, model: m, effort: e, runMode: rm,
        apiKey: k || undefined, sessionId: sid || undefined,
      });
      useChatStore.getState().startStreaming();
      setText("");
      if (textareaRef.current) textareaRef.current.style.height = "auto";
      return;
    }

    // "action" — execute local UI action
    cmd.action?.();
    const feedbackMap: Record<string, string> = {
      clear: "✓ 对话已清空", plan: "✓ 已切换到 Plan 模式",
      fork: "✓ 对话已 Fork，下次发送将创建分支",
      export: "✓ 对话已导出",
      "fast-on": "✓ Fast 模式已开启", "fast-off": "✓ Fast 模式已关闭",
    };
    const fb = feedbackMap[cmd.id];
    if (fb) {
      useChatStore.getState().setStatusText(fb);
      setTimeout(() => {
        if (useChatStore.getState().statusText === fb) {
          useChatStore.getState().setStatusText("");
        }
      }, 2000);
    }
    setText("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  }, []);

  const handleSlashDismiss = useCallback(() => {
    setSlashMenuOpen(false);
    setSlashQuery("");
  }, []);

  const handleMentionDismiss = useCallback(() => {
    setMentionOpen(false);
    setMentionQuery("");
  }, []);

  /* ── 拖拽 ── */
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer.types.includes("Files")) setDragOver(true);
  };
  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
  };
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    uploadFiles(Array.from(e.dataTransfer.files));
  };

  return (
    <div className="w-full">
      <div className="relative w-full">

        {/* / 命令浮层 */}
        {slashMenuOpen && !isStreaming && (
          <SlashCommandMenu
            ref={slashMenuRef}
            query={slashQuery}
            onSelect={handleSlashSelect}
            onDismiss={handleSlashDismiss}
          />
        )}

        {/* @ 文件引用浮层 */}
        {mentionOpen && !slashMenuOpen && !isStreaming && (
          <MentionMenu
            ref={mentionMenuRef}
            query={mentionQuery}
            onSelect={handleMentionSelect}
            onDismiss={handleMentionDismiss}
          />
        )}

        {/* 主输入容器（不设 overflow-hidden，以免裁切 ModelSelector/ContextRing 向上弹层） */}
        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`relative rounded-3xl border transition-all ${
            ctxWarning ? "composer-warning-ring " : ""
          }${
            noProject
              ? "border-kuro-rose/30 focus-within:border-kuro-rose/60"
              : dragOver
                ? "border-kuro-azure border-dashed"
                : "border-hairline-strong focus-within:border-kuro-azure/45 focus-within:ring-1 focus-within:ring-kuro-azure/20 shadow-[0_1px_2px_rgba(15,23,42,0.04)]"
          } bg-slate-850`}
        >
          {/* 拖拽遮罩 */}
          {dragOver && (
            <div className="absolute inset-0 z-20 rounded-3xl flex flex-col items-center justify-center gap-1.5
                            bg-charcoal-900/85 backdrop-blur-sm pointer-events-none">
              <ImageUp size={20} className="text-kuro-azure" />
              <span className="text-xs text-kuro-azure">松开以上传截图 / 文件</span>
            </div>
          )}

          {/* 文本输入区（单独圆角裁切无项目蒙层，不再遮挡底部工具栏） */}
          <div className="relative rounded-t-3xl overflow-hidden">
            {/* 左侧装饰图标 */}
            <div className="absolute left-4 top-4 sm:left-5 text-steel-600 pointer-events-none" style={{ zIndex: 1 }}>
              <Sparkles size={18} />
            </div>

            <textarea
              ref={textareaRef}
              id="promptTextarea"
              value={text}
              onChange={handleInput}
              onKeyDown={handleKeyDown}
              onSelect={handleSelect}
              onKeyUp={(e) => { caretRef.current = e.currentTarget.selectionStart ?? 0; }}
              placeholder={
                noProject
                  ? "选择项目文件夹后开始对话…"
                  : pendingFork
                    ? "输入消息继续（将创建分支会话）..."
                    : isStreaming
                      ? "Agent 正在执行，可先输入下一条消息排队…"
                      : "描述任务，@ 引用文件，/ 调用命令…"
              }
              disabled={noProject}
              rows={variant === "hero" ? 3 : 2}
              className="w-full block bg-transparent text-sm text-text-primary placeholder:text-text-disabled pl-11 pr-4 py-3.5 sm:pl-14 sm:py-4 resize-none focus:outline-none font-sans leading-relaxed disabled:opacity-50"
              style={{ minHeight: variant === "hero" ? "96px" : "72px" }}
            />

            {/* P1-12：无项目时只覆盖输入区（底栏与模型选择器保持完全可用） */}
            {noProject && (
              <button
                onClick={() => setFolderBrowserOpen(true)}
                className="absolute inset-0 z-10 flex items-center justify-center gap-2
                           bg-slate-850/60 hover:bg-slate-850/30 transition-colors"
              >
                <span className="flex items-center gap-2 px-4 py-2 rounded-full bg-surface-panel
                                 border border-accent-focus/30 text-[13px] font-medium text-accent-focus shadow-sm">
                  <FolderOpen size={15} />
                  选择项目文件夹
                </span>
              </button>
            )}
          </div>

          {/* Attachment preview */}
          <AttachmentPreview
            attachments={attachments}
            onRemove={handleRemoveAttachment}
            uploading={uploading}
          />

          {/* 触点4：Agent 运行态底边流光（1.5px，避开圆角） */}
          {isStreaming && (
            <div className="absolute bottom-0 left-5 right-5 h-[1.5px] kuro-composer-beam pointer-events-none" />
          )}

          {/* Upload error */}
          {uploadError && (
            <div className="px-4 py-1.5 text-xs text-kuro-rose border-t border-kuro-rose/10">
              附件上传失败: {uploadError}
            </div>
          )}

          {/* ── 一体化底部工具栏（严格单行 + 留白缩进，不切入圆角） ── */}
          <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-2 border-t border-hairline">
            {/* Left: 附件 + 项目 Pill + 运行模式 + 流式状态 */}
            <div className="flex items-center gap-1 min-w-0 flex-1 overflow-hidden">
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={noProject || isStreaming || attachments.length >= MAX_ATTACHMENTS}
                className="p-2 h-8 w-8 flex-shrink-0 flex items-center justify-center hover:bg-inset-hover rounded-full text-steel-500 hover:text-mist transition-all active:scale-95 disabled:opacity-30 disabled:cursor-not-allowed"
                aria-label="添加附件"
                title={attachments.length >= MAX_ATTACHMENTS ? `最多 ${MAX_ATTACHMENTS} 个附件` : "添加附件（或直接拖入输入框）"}
              >
                <Paperclip size={15} />
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={ACCEPTED_FILE_TYPES}
                onChange={handleFileSelect}
                className="hidden"
              />

              {/* Repo Pill：项目切换上移至 Composer（超窄时内部省略，不挤折右栏） */}
              <button
                onClick={() => setFolderBrowserOpen(true)}
                disabled={isStreaming}
                className="flex items-center gap-1.5 px-2.5 h-8 rounded-full text-xs font-medium text-text-secondary bg-inset hover:bg-inset-hover transition-colors disabled:opacity-40 min-w-0 shrink max-w-[180px]"
                title={projectPath || "选择项目文件夹"}
              >
                <FolderOpen size={13} className="flex-shrink-0 text-steel-500" />
                <span className="truncate">
                  {projectPath ? projectPath.split(/[\\/]/).filter(Boolean).pop() || projectPath : "选择项目"}
                </span>
              </button>

              {/* Run mode cycle button */}
              <button
                onClick={cycleRunMode}
                disabled={noProject}
                className={`flex items-center gap-1.5 px-2.5 h-8 flex-shrink-0 rounded-full text-xs font-medium border transition-all hover:opacity-90 disabled:opacity-30 disabled:cursor-not-allowed ${
                  runMode === "plan"
                    ? "border-kuro-azure/30 bg-kuro-azure/10 text-kuro-azure-b"
                    : runMode === "edit"
                      ? "border-state-success/30 bg-state-success/10 text-state-success"
                      : "border-hairline bg-inset text-steel-500"
                }`}
                title="点击切换运行模式"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-current flex-shrink-0" />
                {runMode === "default" ? "Default" : runMode === "plan" ? "Plan" : "Edit"}
              </button>

              {/* 流式状态 / 权限提示（移到左侧，过窄时截断） */}
              {pendingPermCount > 0 && (
                <span className="ml-1 text-[11px] text-state-warning flex items-center gap-1.5 min-w-0 truncate animate-pulse">
                  <ShieldAlert size={12} className="flex-shrink-0" />
                  <span className="truncate">等待权限确认 ({pendingPermCount})</span>
                </span>
              )}
              {pendingPermCount === 0 && statusText && (
                <span className={`ml-1 text-[11px] flex items-center gap-1.5 min-w-0 truncate ${
                  isStreaming ? "text-state-running animate-pulse" : "text-steel-500"
                }`}>
                  {isStreaming && <span className="w-1.5 h-1.5 rounded-full bg-state-running flex-shrink-0" />}
                  <span className="truncate">{statusText}</span>
                </span>
              )}
            </div>

            {/* Right: 上下文环 + 模型/推理控制（真实模型名）+ 发送/停止 */}
            <div className="flex items-center gap-1.5 flex-shrink-0">
              <ContextRing />
              <ModelSelector />
              {/* #5 SPEC-UI-26：同一个按钮圆→圆角方块（旋转 90°）变形，不再切换两个按钮 */}
              <button
                onClick={isStreaming ? handleAbort : handleSend}
                disabled={!isStreaming && (!text.trim() || noProject)}
                className={`kuro-send-morph h-8 w-8 flex-shrink-0 flex items-center justify-center rounded-full
                            disabled:cursor-not-allowed active:scale-95
                            ${text.trim() || isStreaming ? "send-ready" : "send-idle"}
                            text-gray-50 ${
                              isStreaming
                                ? "kuro-stop-active"
                                : "bg-accent hover:bg-accent/85 disabled:hover:bg-accent"
                            }`}
                title={
                  isStreaming
                    ? "停止生成"
                    : noProject
                      ? "请先选择项目文件夹"
                      : "发送 (Enter)"
                }
                aria-label={
                  isStreaming ? "停止生成" : noProject ? "请先选择项目文件夹" : "发送消息"
                }
              >
                {isStreaming ? (
                  <Square size={13} strokeWidth={2.5} />
                ) : (
                  <ArrowUp size={16} strokeWidth={2.5} />
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── 上下文环：SVG 圆环 + Hover 气泡（Token/费用/一键压缩） ── */
function ContextRing() {
  const { contextTokens, contextMax, totalCost, currentSessionId } = useChatStore();
  const pct = contextMax > 0 ? Math.min((contextTokens / contextMax) * 100, 100) : 0;
  const R = 7;
  const C = 2 * Math.PI * R;
  const ringColor = pct > 90 ? "state-error" : pct > 70 ? "state-warning" : "state-success";

  const handleCompact = useCallback(() => {
    if (!wsService.connected || !currentSessionId || useChatStore.getState().isStreaming) return;
    useChatStore.getState().addUserMessage("/compact");
    const { apiKey } = useConfigStore.getState();
    wsService.send("compact", {
      sessionId: currentSessionId,
      ...(apiKey ? { apiKey } : {}),
    });
    useChatStore.getState().startStreaming();
    useChatStore.getState().setStatusText("正在压缩上下文...");
  }, [currentSessionId]);

  return (
    <div className="relative group">
      <button
        className={`flex items-center gap-1 px-1.5 h-8 rounded-full hover:bg-inset-hover transition-all ${
          pct === 0 ? "opacity-65 hover:opacity-100" : ""
        }`}
        title={`上下文 ${formatTokens(contextTokens)} / ${formatTokens(contextMax)} · 累计 ${formatCost(totalCost)}（点击压缩）`}
        onClick={handleCompact}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" className="-rotate-90">
          {/* 轨道：永远画满一整圈，让"这是一个用量环"这件事一眼可读 */}
          <circle cx="8" cy="8" r={R} fill="none" stroke="var(--color-hairline-strong)" strokeWidth="2" />
          {pct > 0 && (
            <circle
              cx="8" cy="8" r={R} fill="none"
              stroke={`var(--color-${ringColor})`}
              strokeWidth="2" className="kuro-ring-anim" strokeLinecap="round"
              strokeDasharray={`${(C * pct) / 100} ${C}`}
            />
          )}
        </svg>
        {/* 0% 也要有数字：空着会被当成坏掉的控件；空态整组降透明度（QA P2-10） */}
        <span className="font-mono text-[11px] text-text-secondary hidden lg:inline tabular-nums">
          {`${Math.round(pct)}%`}
        </span>
      </button>
      {/* Hover 气泡 */}
      <div className="absolute bottom-full right-0 mb-2 hidden group-hover:block w-56 rounded-xl bg-surface-app border border-hairline-strong shadow-xl p-3 z-50">
        <div className="text-[11px] text-text-secondary leading-relaxed">
          上下文 <span className="font-mono">{formatTokens(contextTokens)}</span> / {formatTokens(contextMax)}
        </div>
        <div className="text-[11px] text-text-muted mt-1">本次累计 {formatCost(totalCost)}</div>
        <button
          onClick={handleCompact}
          disabled={!currentSessionId}
          className="mt-2 w-full text-[11px] py-1.5 rounded-lg bg-accent text-gray-50 hover:bg-accent/85 transition-colors disabled:opacity-40"
        >
          一键压缩上下文
        </button>
      </div>
    </div>
  );
}
