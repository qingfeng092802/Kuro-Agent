import { useEffect, useState } from "react";
import { Check, Info, TriangleAlert, X } from "lucide-react";

/**
 * #21 Toast 胶囊（SPEC-UI-26）
 * 极简订阅式实现：模块内维护单条消息，组件挂载后自动监听。
 * 不引入第三方依赖，也不改动任何 store 结构。
 */
export type ToastKind = "success" | "info" | "error";

interface ToastPayload {
  id: number;
  message: string;
  kind: ToastKind;
}

type Listener = (t: ToastPayload | null) => void;

let listener: Listener | null = null;
let seq = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

export function showToast(message: string, kind: ToastKind = "info"): void {
  if (timer) clearTimeout(timer);
  listener?.({ id: ++seq, message, kind });
  timer = setTimeout(() => listener?.(null), 2600);
}

const ICONS = { success: Check, info: Info, error: TriangleAlert } as const;

export default function Toast() {
  const [toast, setToast] = useState<ToastPayload | null>(null);

  useEffect(() => {
    listener = setToast;
    return () => {
      listener = null;
    };
  }, []);

  if (!toast) return null;
  const Icon = ICONS[toast.kind];

  return (
    <div
      role="status"
      aria-live="polite"
      className="kuro-toast fixed top-5 left-1/2 z-[9999] -translate-x-1/2
                 flex items-center gap-2 px-4 py-2 rounded-full
                 bg-mist text-gray-50 shadow-lg text-[12px] font-medium
                 whitespace-nowrap max-w-[70vw]"
    >
      <Icon size={14} strokeWidth={2.25} className="flex-shrink-0" />
      <span className="truncate">{toast.message}</span>
      <button
        onClick={() => setToast(null)}
        aria-label="关闭提示"
        className="p-0.5 rounded-full opacity-60 hover:opacity-100 transition-opacity flex-shrink-0"
      >
        <X size={12} />
      </button>
    </div>
  );
}
