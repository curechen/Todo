import { initSyncClock } from '@/sync/clock';
import { setSyncMeta } from '@/sync/meta';

import { configureDatabase, getSqlite, switchDatabase } from './client';
import { DATABASE_NAME } from '@/lib/app';
import { runMigrations } from './migrations';
import { seedDatabase } from './seed';
import { purgeExpiredTrash } from './trash-repository';

/** 账户库文件名：每个 userId 一个独立 SQLite 文件，文件即隔离。 */
export function accountDatabaseName(userId: string): string {
  return `xiaochen-todo-${userId}.db`;
}

/**
 * 启动 / 切回游客库：切库 → 迁移 → 初始化同步时钟 → 首次 seed → 清理过期垃圾箱。
 * 已有游客库重复调用是幂等的。
 */
export async function bootstrapGuestDatabase(): Promise<void> {
  switchDatabase(DATABASE_NAME);
  const database = getSqlite();
  configureDatabase(database);
  await runMigrations(database);
  await initSyncClock();
  await seedDatabase(database);
  await purgeExpiredTrash();
}

/**
 * 启动账户库：切库 → 迁移 → 初始化同步时钟 → 记录 account_id → 清理过期垃圾箱。
 * 账户库不跑本地 seed（预置类型和默认设置由服务端初始化，首次通过快照拉下来）。
 */
export async function bootstrapAccountDatabase(userId: string): Promise<void> {
  switchDatabase(accountDatabaseName(userId));
  const database = getSqlite();
  configureDatabase(database);
  await runMigrations(database);
  await initSyncClock();
  await setSyncMeta('account_id', userId);
  await purgeExpiredTrash();
}
