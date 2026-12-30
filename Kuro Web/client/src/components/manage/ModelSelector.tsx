import { useState, useRef, useEffect } from "react";
import { ChevronDown, Gauge, Sparkles, Cpu } from "lucide-react";
import { useConfigStore } from "../../stores/configStore";
import { useSystemStore } from "../../stores/systemStore";
import type { EffortLevel } from "../../types/agent";

const EFFORT_OPTIONS: { value: EffortLevel; label: string }[] = [
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
];

/**
 * 模型/推理控制（P0 清洗后版本）：
 * - 不再显示 Opus/Sonnet/Haiku 假分档 —— 直接展示内核真实使用的模型
 *   （来自 KURO_MODEL / kuro/.env，经 /api/system/model 下发）
 * - 位置移到输入框工具条右下（图二位置），TopBar 不再重复放置
 */
export default function ModelSelector() {
  const { effort, thinking, setEffort, setThinking } = useConfigStore();
  const realModel = useSystemStore((s) => s.realModel);
  const loadRealModel = useSystemStore((s) => s.loadRealModel);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadRealModel();
  }, [loadRealModel]);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const effortLabel =
    EFFORT_OPTIONS.find((o) => o.value === effort)?.label ?? String(effort);

  return (
    <div className="relative min-w-0" ref={ref}>
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] font-mono max-w-full
                   text-steel-500 hover:text-mist hover:bg-slate-700/40 transition-colors"
        title={`模型: ${realModel} · 推理力度: ${effortLabel}`}
        aria-label="切换模型与推理强度"
      >
        <Cpu size={12} className="flex-shrink-0" />
        <span className="max-w-[115px] sm:max-w-[155px] truncate">{realModel}</span>
        <span className="text-steel-600 flex-shrink-0">/</span>
        <span className="flex-shrink-0">{effortLabel}</span>
        <ChevronDown
          size={11}
          className={`flex-shrink-0 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <div className="absolute right-0 bottom-full mb-2 w-64 rounded-xl bg-white border border-slate-300 shadow-2xl shadow-black/20 overflow-hidden z-50">
          {/* 真实模型（只读） */}
          <div className="p-3 border-b border-slate-200">
            <div className="text-[10px] uppercase tracking-wider text-steel-600 font-medium mb-1.5 flex items-center gap-1">
              <Cpu size={11} />
              当前模型
            </div>
            <div className="px-2.5 py-1.5 rounded-lg bg-slate-750 text-[13px] font-mono text-mist">
              {realModel}
            </div>
            <div className="text-[10px] text-steel-600 mt-1.5 leading-relaxed">
              由 ~/.kuro/config.json 或环境变量 KURO_MODEL 配置
            </div>
          </div>

          {/* 推理力度 */}
          <div className="p-3 border-b border-slate-200">
            <div className="text-[10px] uppercase tracking-wider text-steel-600 font-medium mb-1.5 flex items-center gap-1">
              <Gauge size={11} />
              推理力度
            </div>
            <div className="flex gap-1.5">
              {EFFORT_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  onClick={() => setEffort(opt.value)}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                    effort === opt.value
                      ? "bg-kuro-azure/15 text-kuro-azure border border-kuro-azure/25"
                      : "bg-slate-750 text-text-secondary hover:bg-inset-hover hover:text-mist"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* 扩展思考 */}
          <div className="p-2">
            <button
              onClick={() => setThinking(!thinking)}
              className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-sm hover:bg-slate-750 transition-colors"
            >
              <span className="flex items-center gap-2 text-text-primary">
                <Sparkles size={14} className="text-kuro-azure" />
                扩展思考
              </span>
              <div
                className={`w-8 h-4.5 rounded-full transition-colors relative ${
                  thinking ? "bg-kuro-azure" : "bg-slate-300"
                }`}
              >
                <div
                  className={`absolute top-0.5 w-3.5 h-3.5 rounded-full bg-white shadow transition-transform ${
                    thinking ? "translate-x-[16px]" : "translate-x-0.5"
                  }`}
                />
              </div>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
