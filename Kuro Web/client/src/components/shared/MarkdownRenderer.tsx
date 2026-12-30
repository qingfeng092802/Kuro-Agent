import { memo, useCallback, useMemo, useState, lazy, Suspense } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
// P2-38：Prism 高亮器按需加载（全量语言包不再进入首屏 bundle）
const SyntaxHighlighter = lazy(() =>
  import("react-syntax-highlighter/dist/esm/prism-async-light").then((m) => ({
    default: m.default as unknown as React.ComponentType<Record<string, unknown>>,
  }))
);
import { oneLight } from "react-syntax-highlighter/dist/esm/styles/prism";
import { Copy, Check, Code2 } from "lucide-react";
import { copyText } from "../../utils/clipboard";

interface Props {
  content: string;
  streaming?: boolean;
}

function CodeBlock({
  language,
  children,
}: {
  language: string;
  children: string;
}) {
  const [copied, setCopied] = useState(false);

  // P1-21：剪贴板异步确认，成功才显示成功态
  const handleCopy = useCallback(async () => {
    const ok = await copyText(children);
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [children]);

  return (
    <div className="group relative my-3">
      <div className="flex items-center justify-between rounded-t-lg bg-slate-750 px-4 py-1.5 border border-b-0 border-slate-600/50">
        <span className="flex items-center gap-1.5 text-[11px] font-mono text-steel-500 uppercase tracking-wider min-w-0">
          {/* #10 语言矢量图标（零字符图标） */}
          <Code2 size={12} strokeWidth={2.2} className="flex-shrink-0" aria-hidden />
          <span className="truncate">{language || "text"}</span>
        </span>
        <button
          onClick={handleCopy}
          className="flex items-center gap-1.5 text-[11px] text-steel-500 hover:text-mist transition-opacity flex-shrink-0
                     opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <Suspense
        fallback={
          <pre className="m-0 rounded-b-lg rounded-t-none border border-t-0 border-slate-600 bg-charcoal-950 px-4 py-3 text-[13px] font-mono whitespace-pre-wrap text-text-secondary">
            {children}
          </pre>
        }
      >
        <SyntaxHighlighter
          language={language || "text"}
          style={oneLight}
          customStyle={{
            margin: 0,
            borderRadius: "0 0 8px 8px",
            border: "1px solid var(--color-slate-600)",
            borderTop: "none",
            /* 浅色主题配套高亮：Key/Value 各自着色，去掉错乱深色块 */
            background: "var(--color-charcoal-950)",
            fontFamily: "var(--font-mono)",
            fontSize: "13px",
            lineHeight: "1.6",
          }}
          showLineNumbers
          lineNumberStyle={{
            color: "var(--color-steel-600)",
            fontSize: "11px",
            paddingRight: "16px",
            minWidth: "2.5em",
            userSelect: "none",
          }}
        >
          {children}
        </SyntaxHighlighter>
      </Suspense>
    </div>
  );
}

/**
 * P0-6 / P1-22：
 * - `a` 强制新窗口 + noopener，避免点链接把 SPA 当前页跳走、丢失会话上下文
 * - `pre` 直接透传 children（CodeBlock 根节点是 div，不再产生 <pre><div> 非法嵌套
 *   与双边框；.prose-obsidian pre code 规则也因此能命中）
 */
const components = {
  pre({ children }: { children?: React.ReactNode }) {
    return <>{children}</>;
  },
  a({ href, children }: { href?: string; children?: React.ReactNode }) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-kuro-azure hover:underline break-all"
      >
        {children}
      </a>
    );
  },
  code(props: React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }) {
    const { children, className, ...rest } = props;
    const match = /language-(\w+)/.exec(className || "");
    const text = String(children).replace(/\n$/, "");
    if (match) {
      return <CodeBlock language={match[1]}>{text}</CodeBlock>;
    }
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    );
  },
};

/** Split markdown into closed top-level blocks + active tail so streaming only re-parses the tail. */
function splitStreamingBlocks(content: string): { stable: string[]; tail: string } {
  const lines = content.split("\n");
  const stable: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line.trimStart());
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim() === marker) {
        inFence = false;
      }
    }
    buf.push(line);
    if (!inFence && line.trim() === "" && buf.length > 1 && i < lines.length - 1) {
      stable.push(buf.join("\n"));
      buf = [];
    }
  }
  return { stable, tail: buf.join("\n") };
}

const MarkdownChunk = memo(function MarkdownChunk({ content }: { content: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
      {content}
    </ReactMarkdown>
  );
});

function MarkdownRendererImpl({ content, streaming = false }: Props) {
  const body = useMemo(() => {
    if (!streaming || content.length < 400) {
      return <MarkdownChunk content={content} />;
    }
    const { stable, tail } = splitStreamingBlocks(content);
    if (stable.length === 0) {
      return <MarkdownChunk content={content} />;
    }
    return (
      <>
        {stable.map((block, idx) => (
          <MarkdownChunk key={idx} content={block} />
        ))}
        {tail && <MarkdownChunk content={tail} />}
      </>
    );
  }, [content, streaming]);
  return <div className="prose-obsidian text-[14px]">{body}</div>;
}

/** memo：流式 flush 时未更新的历史消息跳过重渲染 */
const MarkdownRenderer = memo(MarkdownRendererImpl);
export default MarkdownRenderer;
