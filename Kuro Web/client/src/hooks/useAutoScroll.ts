import { useRef, useEffect, useCallback } from "react";

/**
 * @param deps - dependencies that trigger auto-scroll
 * @param instant - when true, use instant scroll (no CSS animation overhead during streaming)
 * @param resetKey - P1-42：变化时重置 userScrolledUp（切会话不残留"已上滚"状态）
 */
export function useAutoScroll(deps: unknown[], instant = false, resetKey?: string) {
  const containerRef = useRef<HTMLDivElement>(null);
  const userScrolledUp = useRef(false);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const threshold = 80;
    const atBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
    userScrolledUp.current = !atBottom;
  }, []);

  // P1-42：会话切换重置
  useEffect(() => {
    userScrolledUp.current = false;
  }, [resetKey]);

  useEffect(() => {
    if (userScrolledUp.current || !containerRef.current) return;
    const raf = requestAnimationFrame(() => {
      const el = containerRef.current;
      if (!el || userScrolledUp.current) return;
      el.scrollTo({
        top: el.scrollHeight,
        behavior: instant ? "auto" : "smooth",
      });
    });
    return () => cancelAnimationFrame(raf);
  }, deps);

  return { containerRef, handleScroll };
}
