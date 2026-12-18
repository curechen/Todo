export interface SyncStatusInput {
  syncing: boolean;
  pendingCount: number;
  lastSyncedAt: number | null;
  lastError: string | null;
}

/** 把同步 store 的状态转成一句用户能看懂的话（「我的」页与账户页共用）。 */
export function formatSyncStatus(input: SyncStatusInput): string {
  if (input.syncing) return '同步中…';
  if (input.lastError) return input.lastError;
  if (input.pendingCount > 0) return `${input.pendingCount} 条待上传`;
  if (input.lastSyncedAt) return '已同步';
  return '等待首次同步';
}
