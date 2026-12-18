import { create } from 'zustand';

interface SyncState {
  syncing: boolean;
  pendingCount: number;
  lastSyncedAt: number | null;
  lastError: string | null;
}

/** 同步状态；由 SyncEngine 写入，供「我的」与账户页展示。 */
export const useSyncStore = create<SyncState>(() => ({
  syncing: false,
  pendingCount: 0,
  lastSyncedAt: null,
  lastError: null,
}));
