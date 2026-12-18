import { useFilterStore } from '@/stores/filters';
import { useHighlightStore } from '@/stores/highlight';
import { useSyncStore } from '@/stores/sync';
import { useToastStore } from '@/stores/toast';
import { useTypeHighlightStore } from '@/stores/type-highlight';
import { useUndoStore } from '@/stores/undo';

/** 清空会跨账户串数据的 UI 状态（筛选、高亮、撤销、toast、同步状态）。 */
export function resetPerAccountUiState(): void {
  useFilterStore.getState().clear('pending');
  useFilterStore.getState().clear('completed');
  useHighlightStore.getState().clear();
  useTypeHighlightStore.getState().clear();
  useUndoStore.getState().dismiss();
  useToastStore.getState().dismiss();
  useSyncStore.setState({
    syncing: false,
    pendingCount: 0,
    lastSyncedAt: null,
    lastError: null,
  });
}
