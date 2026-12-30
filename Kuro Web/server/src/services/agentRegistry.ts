/**
 * 全局活跃 agent 实例登记表。
 *
 * 历史上用于让 REST 路由（rewind 等）查到 Claude Agent SDK 的 stream。
 * 本工程已摘除 Claude Agent SDK，Kuro 内核实例不提供 rewindFiles 快路径，
 * 因此 registry 仅保留注销入口，`getAgent` 恒返回 undefined，
 * 调用方（routes/sessions.ts）自动落到 file-history 手动回滚分支。
 */

/** SDK 快路径所需的最小接口；Kuro 内核不实现，故生产环境恒为空。 */
export interface SdkRewindCapable {
  isRunning(sessionId: string): boolean;
  rewindFiles(
    sessionId: string,
    messageUuid: string,
    dryRun?: boolean
  ): Promise<{
    canRewind: boolean;
    error?: string;
    filesChanged?: string[];
    insertions?: number;
    deletions?: number;
  }>;
}

export function unregisterAgent(_sessionId: string): void {
  /* no-op：Kuro 内核不登记实例 */
}

export function getAgent(_sessionId: string): SdkRewindCapable | undefined {
  return undefined;
}
