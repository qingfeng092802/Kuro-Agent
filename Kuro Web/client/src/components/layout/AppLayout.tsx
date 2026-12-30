import { useEffect } from "react";
import Sidebar from "./Sidebar";
import TopBar from "./TopBar";
import RightPanel from "./RightPanel";
import ChatPanel from "../chat/ChatPanel";
import HistoryModal from "../modals/HistoryModal";
import FileViewModal from "../modals/FileViewModal";
import SettingsModal from "../modals/SettingsModal";
import FolderBrowserModal from "../modals/FolderBrowserModal";
import SkillBrowserModal from "../modals/SkillBrowserModal";
import CreateSkillModal from "../modals/CreateSkillModal";
import Toast from "../shared/Toast";
import NetworkBanner from "./NetworkBanner";
import { useSystemStore } from "../../stores/systemStore";
import { useUIStore } from "../../stores/uiStore";
import { useDoubleEsc } from "../../hooks/useDoubleEsc";

/**
 * Codex 式三栏工作台：
 * ┌──────────┬─────────────────────────────┬───────────┐
 * │ Sidebar  │ TopBar + ChatView + InputBox │ RightPanel │
 * │ (232px)  │ (flex-1)                     │ (380px)    │
 * └──────────┴─────────────────────────────┴───────────┘
 */
export default function AppLayout() {
  const { loadAgentInfo, loadAuthStatus, loadAgentSettings } = useSystemStore();
  const setRightPanelOpen = useUIStore((s) => s.setRightPanelOpen);

  useEffect(() => {
    loadAgentInfo();
    loadAuthStatus();
    loadAgentSettings();
  }, [loadAgentInfo, loadAuthStatus, loadAgentSettings]);

  /* 窄视口（<1280px）自动收起右侧面板，避免中栏被压扁与 Tab 裁切。
     P0-1：只在「跨越断点」的那一次翻转时收起，绝不在调用时同步执行 ——
     否则窄屏下用户点开抽屉会被立刻关闭（开了就关），抽屉永远打不开。
     窄屏的开启/关闭由 RightPanel 自己的 drawer 状态管理，不写回 rightPanelOpen。 */
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1279px)");
    const handleChange = (e: MediaQueryListEvent) => {
      if (e.matches) setRightPanelOpen(false);
    };
    /* 初始挂载：若已是窄屏，直接以收起态开局（无动画、无抖动） */
    if (mq.matches) setRightPanelOpen(false);
    mq.addEventListener("change", handleChange);
    return () => mq.removeEventListener("change", handleChange);
  }, [setRightPanelOpen]);

  useDoubleEsc();

  /* ── #20 Ctrl/Cmd+B 折叠侧栏（与 TopBar 切换按钮共用现有 toggleSidebar） ── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "b") return;
      const t = e.target as HTMLElement | null;
      /* 输入态不劫持，避免与终端 / 文本编辑的快捷键冲突 */
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA)$/.test(t.tagName))) return;
      e.preventDefault();
      useUIStore.getState().toggleSidebar();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* ── #12 Ctrl/Cmd+K 聚焦输入框（非输入焦点时） ──
     P0-2：去掉"裸空格"触发。空格是浏览器的原生滚动键，
     也会触发按钮/链接的激活行为 —— 全局劫持它会导致：
       ① 对话区无法用空格翻页；
       ② 焦点停在「删除会话」「发送」等按钮上时按空格，
          焦点被抢到输入框，按钮点不动（功能不可点）。
     只保留 Ctrl/Cmd+K，与主流产品一致。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.isContentEditable || /^(INPUT|TEXTAREA)$/.test(t.tagName));
      if (typing) return;

      if (!((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k")) return;

      e.preventDefault();
      const el = document.getElementById("promptTextarea") as HTMLTextAreaElement | null;
      if (!el) return;
      el.focus();
      /* 光环闪一下，提示「焦点已落到输入框」 */
      el.classList.add("kuro-focus-flash");
      setTimeout(() => el.classList.remove("kuro-focus-flash"), 700);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="h-screen flex overflow-hidden bg-charcoal-900">

      {/* ── 左栏：导航与任务管理 ── */}
      <Sidebar />

      {/* ── 中+右：主办公桌 ── */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">

        {/* 顶部状态栏：模型 / 推理强度 / 权限模式 */}
        <TopBar />

        {/* 对话流 + 右侧成果展示台 */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <ChatPanel />
          <RightPanel />
        </div>
      </div>

      {/* Global modals */}
      <HistoryModal />
      <FileViewModal />
      <SettingsModal />
      <FolderBrowserModal />
      <SkillBrowserModal />
      <CreateSkillModal />

      {/* #21 Toast 胶囊 */}
      <Toast />

      {/* #22 网络断开红条 */}
      <NetworkBanner />
    </div>
  );
}
