import { useState, useEffect, forwardRef, useImperativeHandle, useRef } from "react";
import { FileText, Folder } from "lucide-react";
import { api } from "../../services/api";
import { useUIStore } from "../../stores/uiStore";

/**
 * `@` 文件快速引用浮层：
 * - 输入 @ 后跟随的字符作为关键字，防抖搜索项目内文件
 * - ↑/↓ 选择，Enter 确认，Esc 关闭
 */

export interface MentionMenuHandle {
  /** 处理输入框转发过来的按键；返回 true 表示已消费 */
  handleKey: (key: string) => boolean;
}

interface MentionMenuProps {
  query: string;
  onSelect: (path: string) => void;
  onDismiss: () => void;
}

const DEBOUNCE_MS = 150;
const MAX_RESULTS = 12;

export interface FileSearchResult {
  path: string;
  type: string;
}

const MentionMenu = forwardRef<MentionMenuHandle, MentionMenuProps>(
  ({ query, onSelect, onDismiss }, ref) => {
    const [results, setResults] = useState<FileSearchResult[]>([]);
    const [loading, setLoading] = useState(false);
    const [activeIdx, setActiveIdx] = useState(0);
    const projectPath = useUIStore((s) => s.projectPath);
    const listRef = useRef<HTMLDivElement>(null);

    /* ── 防抖搜索 ──
       P1-4（QA）：裸 @（空 query）不再直接返回 null —— 服务端允许空关键字，
       返回项目内默认文件列表；有关键字时才走 150ms 防抖。 */
    useEffect(() => {
      if (!projectPath) {
        setResults([]);
        setLoading(false);
        return;
      }
      setLoading(true);
      const timer = setTimeout(() => {
        api
          .searchFiles(projectPath, query.trim())
          .then(({ results }) => {
            setResults(results.slice(0, MAX_RESULTS));
            setActiveIdx(0);
          })
          .catch(() => setResults([]))
          .finally(() => setLoading(false));
      }, query.trim() ? DEBOUNCE_MS : 0);
      return () => clearTimeout(timer);
    }, [query, projectPath]);

    /* ── 选中项滚动到可视区 ── */
    useEffect(() => {
      const el = listRef.current?.children[activeIdx] as HTMLElement | undefined;
      el?.scrollIntoView({ block: "nearest" });
    }, [activeIdx]);

    const confirm = (idx: number) => {
      const item = results[idx];
      if (item) onSelect(item.path);
    };

    useImperativeHandle(ref, () => ({
      handleKey: (key: string) => {
        if (results.length === 0) return false;
        if (key === "ArrowDown") {
          setActiveIdx((i) => (i + 1) % results.length);
          return true;
        }
        if (key === "ArrowUp") {
          setActiveIdx((i) => (i - 1 + results.length) % results.length);
          return true;
        }
        if (key === "Enter" || key === "Tab") {
          confirm(activeIdx);
          return true;
        }
        if (key === "Escape") {
          onDismiss();
          return true;
        }
        return false;
      },
    }));

    return (
      <div
        className="absolute bottom-full mb-2 left-0 right-0 max-h-64 overflow-y-auto rounded-xl
                   bg-slate-800 border border-slate-600/60 shadow-2xl shadow-black/50 z-30"
        ref={listRef}
        role="listbox"
      >
        <div className="px-3 py-1.5 text-[10px] font-medium uppercase tracking-wider text-steel-600 border-b border-slate-700/60 sticky top-0 bg-slate-800">
          {query.trim()
            ? "文件引用"
            : "文件引用 · 项目文件"}{" "}
          {loading && <span className="text-steel-600 normal-case tracking-normal">· 搜索中…</span>}
        </div>
        {results.length === 0 && !loading && (
          <div className="px-3 py-4 text-xs text-steel-600 text-center">
            {query.trim() ? "无匹配文件" : "项目内暂无可引用的文件"}
          </div>
        )}
        {results.map((r, idx) => {
          const isDir = r.type === "dir";
          const segments = r.path.split("/");
          const name = segments.pop() || r.path;
          return (
            <button
              key={r.path}
              role="option"
              aria-selected={idx === activeIdx}
              onClick={() => confirm(idx)}
              onMouseEnter={() => setActiveIdx(idx)}
              className={`w-full flex items-center gap-2.5 px-3 py-2 text-left transition-colors ${
                idx === activeIdx ? "bg-kuro-azure/10" : ""
              }`}
            >
              {isDir ? (
                <Folder size={14} className="flex-shrink-0 text-kuro-azure" />
              ) : (
                <FileText size={14} className="flex-shrink-0 text-steel-500" />
              )}
              <span className="flex-1 min-w-0">
                <span className="block text-[13px] text-mist truncate leading-tight">{name}</span>
                {segments.length > 0 && (
                  <span className="block text-[10px] font-mono text-steel-600 truncate leading-tight">
                    {segments.join("/")}
                  </span>
                )}
              </span>
              <kbd className="text-[10px] text-steel-600 font-mono flex-shrink-0">↵</kbd>
            </button>
          );
        })}
      </div>
    );
  }
);

MentionMenu.displayName = "MentionMenu";
export default MentionMenu;
