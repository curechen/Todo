import { initSyncClock } from '@/sync/clock';

import { configureDatabase, getSqlite } from './client';
import { runMigrations } from './migrations';
import { seedDatabase } from './seed';
import { purgeExpiredTrash } from './trash-repository';

let bootstrapPromise: Promise<void> | null = null;

/**
 * 启动数据库：建表/迁移 → 初始化同步时钟 → 首次 seed → 清理过期的垃圾箱内容。
 * 只执行一次，失败后清空缓存以便重试。
 */
export function bootstrapDatabase(): Promise<void> {
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      const database = getSqlite();
      configureDatabase(database);
      await runMigrations(database);
      await initSyncClock();
      await seedDatabase(database);
      await purgeExpiredTrash();

      if (__DEV__) {
        console.info('[db] bootstrap complete');
      }
    })().catch((error: unknown) => {
      bootstrapPromise = null;
      throw error;
    });
  }

  return bootstrapPromise;
}
