/**
 * 会话标题清洗（唯一真源）。
 *
 * 顶栏与侧栏此前各写一套截断规则：侧栏 60 字、顶栏 42 字，同一个会话在
 * 两处显示成两个不同的标题。统一到这里，任何地方要显示会话名都调它。
 */
export function displaySessionTitle(input: {
  id?: string;
  name?: string | null;
  summary?: string | null;
}): string {
  const raw = (input.name || input.summary || "").trim();
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("/")) {
    const parts = raw.split(/[\\/]/).filter(Boolean);
    return "任务 · " + (parts[parts.length - 1] || raw).slice(0, 36);
  }
  return raw.slice(0, 60) || (input.id || "").slice(0, 8) || "新对话";
}
