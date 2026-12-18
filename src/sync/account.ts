import { deleteDatabaseAsync } from 'expo-sqlite';

import { accountDatabaseName, bootstrapAccountDatabase, bootstrapGuestDatabase } from '@/db/bootstrap';
import { cancelAllReminders } from '@/notifications/scheduler';
import { useAccountStore } from '@/stores/account';
import { useDataVersion } from '@/stores/data-version';
import { useSettingsStore } from '@/stores/settings';

import { resetPerAccountUiState } from './account-state';
import { getAuthSession, restoreAuthSession, signIn, signOut, signUp } from './auth';
import { waitForSyncIdle } from './engine';
import type { AuthSession } from './secure-storage';

/** 登录 / 注册成功后打开账户库，并把 UI 状态切到该账户。 */
async function openAccountAfterAuth(session: AuthSession): Promise<void> {
  await waitForSyncIdle();
  await bootstrapAccountDatabase(session.userId);
  useAccountStore.getState().setAccount({
    userId: session.userId,
    username: session.username,
  });
  resetPerAccountUiState();
  await useSettingsStore.getState().reload();
  useDataVersion.getState().bump();
}

/**
 * 应用启动入口：有本地会话就打开账户库，否则打开游客库。
 * 账户库为空时会由 SyncEngine 首次快照拉取云端数据。
 */
export async function bootstrapApp(): Promise<void> {
  const session = await restoreAuthSession();

  if (session) {
    await bootstrapAccountDatabase(session.userId);
    useAccountStore.getState().setAccount({
      userId: session.userId,
      username: session.username,
    });
  } else {
    await bootstrapGuestDatabase();
    useAccountStore.getState().setAccount(null);
  }

  resetPerAccountUiState();
  await useSettingsStore.getState().reload();
}

/** 登录并切到对应账户库。 */
export async function loginAndOpenAccount(
  username: string,
  password: string
): Promise<AuthSession> {
  const session = await signIn(username, password);
  await openAccountAfterAuth(session);
  return session;
}

/** 注册并切到新账户库。 */
export async function registerAndOpenAccount(
  username: string,
  password: string,
  email?: string
): Promise<AuthSession> {
  const session = await signUp(username, password, email);
  await openAccountAfterAuth(session);
  return session;
}

/**
 * 退出登录并切回游客库。
 * 先等待进行中的同步结束，避免切库后同步任务继续往错误的数据库写；
 * deleteLocalData=true 时在切库（关闭账户库连接）后删除该账户的本地 SQLite 文件。
 */
export async function logoutAndCloseAccount(deleteLocalData = false): Promise<void> {
  const userId = getAuthSession()?.userId;

  await waitForSyncIdle();

  try {
    await cancelAllReminders();
  } catch {
    // 通知取消失败不阻塞退出登录。
  }

  await signOut();
  await bootstrapGuestDatabase();

  if (deleteLocalData && userId) {
    await deleteDatabaseAsync(accountDatabaseName(userId));
  }

  useAccountStore.getState().setAccount(null);
  resetPerAccountUiState();
  await useSettingsStore.getState().reload();
  useDataVersion.getState().bump();
}
