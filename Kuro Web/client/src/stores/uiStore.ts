import { create } from "zustand";

type SidebarTab = "sessions" | "files" | "agents" | "extensions" | "settings";
export type LeftNavPanel = "files" | "search" | "checkpoints";
/** 右侧多功能面板：Codex 四主 Tab + 旧功能入口（监控/扩展/Agent） */
export type RightSidebarTab = "preview" | "files" | "diff" | "terminal" | "monitor" | "extensions" | "agent";
export type RunMode = "default" | "plan" | "edit";
/** 运行权限模式：本地 / Git Worktree 隔离 / 云端沙箱 */
export type PermissionMode = "local" | "worktree" | "cloud";

interface UIState {
  // Left sidebar
  sidebarOpen: boolean;
  sidebarWidth: number;
  sidebarTab: SidebarTab;
  leftNavPanel: LeftNavPanel;

  // Right panel
  rightPanelOpen: boolean;
  rightPanelWidth: number;
  rightSidebarTab: RightSidebarTab;
  /** #7 SPEC-UI-26：非当前 Tab 收到新内容时记一笔，切回去就清空 */
  unreadTabs: Partial<Record<RightSidebarTab, boolean>>;

  // Run permission mode (Local / Worktree / Cloud)
  permissionMode: PermissionMode;

  // Right-panel terminal (collapsed by default)
  terminalOpen: boolean;
  terminalHeight: number;
  /** P0-4：终端最大化提升到全局 —— 挂在局部 state 上会随 Tab 切换把整个右栏清空 */
  termMaximized: boolean;

  // Connection + project
  wsConnected: boolean;
  projectPath: string;

  // Input run mode
  runMode: RunMode;

  // Modal visibility
  historyModalOpen: boolean;
  fileViewModalOpen: boolean;
  settingsModalOpen: boolean;
  settingsActiveTab: "model" | "environment";
  folderBrowserOpen: boolean;
  skillBrowserOpen: boolean;
  skillBrowserInitialSelection: { tab: "project" | "user" | "plugin"; name: string } | null;
  createSkillModalOpen: boolean;

  // Settings full page
  settingsPageOpen: boolean;

  // Extensions sub-tab (driven externally by slash commands)
  extensionsSubTab: "mcp" | "skills" | "plugins" | "memory" | "hooks";

  // Agent prefill (set by AgentManager "launch" button, consumed by InputBar)
  prefillInput: string;

  // Actions
  toggleSidebar: () => void;
  setSidebarWidth: (w: number) => void;
  setSidebarTab: (tab: SidebarTab) => void;
  setLeftNavPanel: (panel: LeftNavPanel) => void;

  setRightPanelOpen: (open: boolean) => void;
  setRightPanelWidth: (w: number) => void;
  setRightSidebarTab: (tab: RightSidebarTab) => void;
  markTabUnread: (tab: RightSidebarTab) => void;

  setPermissionMode: (mode: PermissionMode) => void;

  toggleTerminal: () => void;
  setTerminalOpen: (open: boolean) => void;
  setTerminalHeight: (h: number) => void;
  setTermMaximized: (v: boolean) => void;

  setWsConnected: (c: boolean) => void;
  setProjectPath: (p: string) => void;

  setRunMode: (mode: RunMode) => void;

  setHistoryModalOpen: (open: boolean) => void;
  setFileViewModalOpen: (open: boolean) => void;
  setSettingsModalOpen: (open: boolean) => void;
  setSettingsActiveTab: (tab: "model" | "environment") => void;
  setFolderBrowserOpen: (open: boolean) => void;
  setSkillBrowserOpen: (open: boolean) => void;
  setSkillBrowserInitialSelection: (sel: { tab: "project" | "user" | "plugin"; name: string } | null) => void;
  setCreateSkillModalOpen: (open: boolean) => void;

  setSettingsPageOpen: (open: boolean) => void;

  setExtensionsSubTab: (tab: "mcp" | "skills" | "plugins" | "memory" | "hooks") => void;

  setPrefillInput: (text: string) => void;
}

export const useUIStore = create<UIState>((set) => ({
  sidebarOpen: true,
  sidebarWidth: 240,
  sidebarTab: "sessions",
  leftNavPanel: "files",

  rightPanelOpen: false, // 按需唤醒 Canvas：默认关闭，工具调用/文件点击自动滑出
  rightPanelWidth: 400,  // P1-14：460（约 46% 视口）会把中栏压到 600px 以下，改为 400
  rightSidebarTab: "files",
  unreadTabs: {},

  permissionMode: "local",

  terminalOpen: false,
  terminalHeight: 260,
  termMaximized: false,

  wsConnected: false,
  projectPath: localStorage.getItem("kuro_projectPath") || "",

  runMode: "default",

  historyModalOpen: false,
  fileViewModalOpen: false,
  settingsModalOpen: false,
  settingsActiveTab: "model",
  settingsPageOpen: false,
  folderBrowserOpen: false,
  skillBrowserOpen: false,
  skillBrowserInitialSelection: null,
  createSkillModalOpen: false,
  extensionsSubTab: "mcp",
  prefillInput: "",

  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  setSidebarWidth: (w) => set({ sidebarWidth: w }),
  setSidebarTab: (tab) => set({ sidebarTab: tab }),
  setLeftNavPanel: (panel) => set({ leftNavPanel: panel }),

  setRightPanelOpen: (open) => set({ rightPanelOpen: open }),
  setRightPanelWidth: (w) => set({ rightPanelWidth: w }),
  setRightSidebarTab: (tab) =>
    set((s) => ({
      rightSidebarTab: tab,
      /* 切到哪个 Tab 就把那个 Tab 的小红点清掉 */
      unreadTabs: { ...s.unreadTabs, [tab]: false },
    })),
  markTabUnread: (tab) =>
    set((s) =>
      s.rightSidebarTab === tab
        ? s
        : { unreadTabs: { ...s.unreadTabs, [tab]: true } }
    ),

  setPermissionMode: (mode) => set({ permissionMode: mode }),

  toggleTerminal: () => set((s) => ({ terminalOpen: !s.terminalOpen })),
  setTerminalOpen: (open) => set({ terminalOpen: open }),
  setTerminalHeight: (h) => set({ terminalHeight: h }),
  setTermMaximized: (v) => set({ termMaximized: v }),

  setWsConnected: (c) => set({ wsConnected: c }),
  setProjectPath: (p) => {
    localStorage.setItem("kuro_projectPath", p);
    set({ projectPath: p });
  },

  setRunMode: (mode) => set({ runMode: mode }),

  setHistoryModalOpen: (open) => set({ historyModalOpen: open }),
  setFileViewModalOpen: (open) => set({ fileViewModalOpen: open }),
  setSettingsModalOpen: (open) => set({ settingsModalOpen: open }),
  setSettingsActiveTab: (tab) => set({ settingsActiveTab: tab }),
  setSettingsPageOpen: (open) => set({ settingsPageOpen: open }),
  setFolderBrowserOpen: (open) => set({ folderBrowserOpen: open }),
  setSkillBrowserOpen: (open) => set({ skillBrowserOpen: open }),
  setSkillBrowserInitialSelection: (sel) => set({ skillBrowserInitialSelection: sel }),
  setCreateSkillModalOpen: (open) => set({ createSkillModalOpen: open }),
  setExtensionsSubTab: (tab) => set({ extensionsSubTab: tab }),

  setPrefillInput: (text) => set({ prefillInput: text }),
}));
