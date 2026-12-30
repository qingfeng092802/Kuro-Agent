/**
 * P1-21：统一的剪贴板工具。
 * 旧实现无 await/.catch 就 setCopied(true) —— 非安全上下文（如 http://192.168.x.x）
 * 下 navigator.clipboard 为 undefined，会抛错但界面仍显示「已复制」。
 * 统一走这里：成功才返回 true，失败静默降级到 execCommand。
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy path
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
