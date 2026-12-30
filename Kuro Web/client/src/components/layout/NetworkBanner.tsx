import { useState } from "react";
import { WifiOff, Loader2 } from "lucide-react";
import { useUIStore } from "../../stores/uiStore";
import { wsService } from "../../services/websocket";

/**
 * #22 SPEC-UI-26 网络断开红条
 * - 由 uiStore.wsConnected 真实状态驱动，不新造状态
 * - 顶部固定红条 + 旋转图标 + 「立即重连」
 * - 入场只做 opacity（避免 transform 冻结导致整条移出视口）
 */
export default function NetworkBanner() {
  const connected = useUIStore((s) => s.wsConnected);
  const projectPath = useUIStore((s) => s.projectPath);
  const [retrying, setRetrying] = useState(false);

  if (connected) return null;

  const handleRetry = () => {
    setRetrying(true);
    wsService.connect(projectPath);
    setTimeout(() => setRetrying(false), 1200);
  };

  return (
    <div
      role="alert"
      className="kuro-netbar fixed top-0 inset-x-0 z-[9998] h-9 px-4
                 flex items-center gap-2.5
                 bg-kuro-rose text-white text-[12px] font-medium
                 rounded-b-xl shadow-lg"
    >
      <WifiOff size={14} strokeWidth={2.25} className="flex-shrink-0" />
      <span className="flex-1 truncate">网络连接已断开，正在尝试重新连接…</span>
      <button
        onClick={handleRetry}
        disabled={retrying}
        className="flex items-center gap-1.5 px-2.5 py-1 rounded-md
                   bg-white/15 hover:bg-white/25 transition-colors
                   disabled:opacity-60 disabled:cursor-not-allowed flex-shrink-0"
      >
        <Loader2 size={12} className={retrying ? "animate-spin" : ""} />
        <span>立即重连</span>
      </button>
    </div>
  );
}
