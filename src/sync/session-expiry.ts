import { bootstrapGuestDatabase } from '@/db/bootstrap';
import { useAccountStore } from '@/stores/account';
import { useDataVersion } from '@/stores/data-version';
import { useSettingsStore } from '@/stores/settings';

import { resetPerAccountUiState } from './account-state';
import { clearAuthSession } from './auth';

/** refresh token 失效时：清掉本地会话并退回游客库，避免界面继续显示已登录。 */
export async function expireSessionToGuest(): Promise<void> {
  await clearAuthSession();
  await bootstrapGuestDatabase();
  useAccountStore.getState().setAccount(null);
  resetPerAccountUiState();
  await useSettingsStore.getState().reload();
  useDataVersion.getState().bump();
}
