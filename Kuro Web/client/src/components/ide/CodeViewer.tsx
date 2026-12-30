import { X, Copy, Check, FileText, Loader2 } from "lucide-react";
import { useState, useCallback, lazy, Suspense } from "react";
const SyntaxHighlighter = lazy(() =>
  import("react-syntax-highlighter/dist/esm/prism-async-light").then((m) => ({
    default: m.default as unknown as React.ComponentType<Record<string, unknown>>,
  }))
);
import { oneLight } from "react-syntax-highlighter/dist/esm/styles/prism";
import { useFileStore } from "../../stores/fileStore";
import { copyText } from "../../utils/clipboard";

const LANGUAGE_MAP: Record<string, string> = {
  typescript: "typescript",
  tsx: "tsx",
  javascript: "javascript",
  jsx: "jsx",
  python: "python",
  rust: "rust",
  go: "go",
  java: "java",
  c: "c",
  cpp: "cpp",
  css: "css",
  scss: "scss",
  html: "html",
  json: "json",
  yaml: "yaml",
  markdown: "markdown",
  bash: "bash",
  sql: "sql",
  xml: "xml",
  toml: "toml",
  plaintext: "text",
};

export default function CodeViewer() {
  const { openFilePath, openFileContent, fileLoading, closeFile } =
    useFileStore();
  const [copied, setCopied] = useState(false);

  /* P2-35：只关文件，不再越权收起整个右栏（FileViewModal 复用时不再幽灵重弹） */
  const handleClose = useCallback(() => {
    closeFile();
  }, [closeFile]);

  /* P1-21：剪贴板异步确认，失败不显示成功态 */
  const handleCopy = useCallback(async () => {
    if (!openFileContent?.content) return;
    const ok = await copyText(openFileContent.content);
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [openFileContent]);

  if (!openFilePath) return null;

  const fileName = openFilePath.split(/[/\\]/).pop() || "";
  const isImage = openFileContent?.language === "image";
  const language = openFileContent
    ? LANGUAGE_MAP[openFileContent.language] || "text"
    : "text";

  return (
    <div className="flex flex-col h-full bg-charcoal-900">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-slate-700/50 bg-slate-800/60 flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <FileText size={13} className="text-steel-500 flex-shrink-0" />
          <span className="text-xs font-mono text-steel-400 truncate">
            {fileName}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={handleCopy}
            className="p-1.5 rounded hover:bg-slate-700/50 text-steel-500 hover:text-mist transition-colors"
            title="复制全部"
          >
            {copied ? (
              <Check size={13} className="text-emerald-ok" />
            ) : (
              <Copy size={13} />
            )}
          </button>
          <button
            onClick={handleClose}
            className="p-1.5 rounded hover:bg-slate-700/50 text-steel-500 hover:text-mist transition-colors"
            title="关闭"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Content */}
      {fileLoading ? (
        <div className="flex-1 flex items-center justify-center">
          <Loader2 size={20} className="animate-spin text-steel-500" />
        </div>
      ) : openFileContent && isImage ? (
        <div className="flex-1 overflow-auto flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,0.3)" }}>
          <img
            src={openFileContent.content}
            alt={fileName}
            className="max-w-full max-h-full object-contain rounded"
            style={{ imageRendering: "auto" }}
          />
        </div>
      ) : openFileContent ? (
        <div className="flex-1 overflow-auto">
          <Suspense
            fallback={
              <pre className="p-3 text-xs font-mono text-steel-400 whitespace-pre-wrap">
                {openFileContent.content}
              </pre>
            }
          >
            <SyntaxHighlighter
              language={language}
              style={oneLight}
              showLineNumbers
              customStyle={{
                margin: 0,
                padding: "12px 0",
                background: "transparent",
                /* P2-28：统一 IBM Plex Mono */
                fontFamily: "var(--font-mono)",
                fontSize: "12px",
                lineHeight: "1.6",
              }}
              lineNumberStyle={{
                minWidth: "3em",
                paddingRight: "12px",
                color: "var(--color-steel-600)",
                textAlign: "right",
                userSelect: "none",
              }}
            >
              {openFileContent.content}
            </SyntaxHighlighter>
          </Suspense>
        </div>
      ) : (
        <div className="flex-1 flex items-center justify-center text-steel-500 text-sm">
          无法加载文件内容
        </div>
      )}

      {/* Footer */}
      {openFileContent && (
        <div className="flex items-center justify-between px-3 py-1.5 border-t border-slate-700/40 bg-slate-800/40 text-[10px] text-steel-500 font-mono flex-shrink-0">
          <span>{isImage ? "图片" : openFileContent.language}</span>
          {!isImage && <span>{openFileContent.lines} 行</span>}
          <span>{openFileContent.encoding.toUpperCase()}</span>
          <span>
            {openFileContent.size > 1024
              ? `${(openFileContent.size / 1024).toFixed(1)} KB`
              : `${openFileContent.size} B`}
          </span>
        </div>
      )}
    </div>
  );
}
