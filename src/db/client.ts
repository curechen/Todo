import { drizzle } from 'drizzle-orm/expo-sqlite';
import { openDatabaseSync, type SQLiteDatabase } from 'expo-sqlite';

import { DATABASE_NAME } from '@/lib/app';
import * as schema from './schema';

let database: SQLiteDatabase | null = null;
let databaseName: string | null = null;
let dbInstance: ReturnType<typeof drizzle> | null = null;

/** 返回当前打开的 SQLite 连接；首次调用时打开游客库。 */
export function getSqlite(): SQLiteDatabase {
  if (!database) {
    database = openDatabaseSync(DATABASE_NAME);
    databaseName = DATABASE_NAME;
  }
  return database;
}

/** 返回当前连接的 Drizzle 实例（切换数据库后会重新创建）。 */
export function getDb(): ReturnType<typeof drizzle> {
  if (!dbInstance) {
    dbInstance = drizzle(getSqlite(), { schema });
  }
  return dbInstance;
}

/** 打开 / 切换到指定数据库文件；已有连接会先关闭，Drizzle 实例同步失效。 */
export function switchDatabase(name: string): void {
  if (database) {
    if (databaseName === name) return;
    database.closeSync();
    database = null;
  }

  database = openDatabaseSync(name);
  databaseName = name;
  dbInstance = null;
}

/** 关闭当前数据库连接（退出登录、删除本机缓存前调用）。 */
export function closeDatabase(): void {
  if (database) {
    database.closeSync();
    database = null;
  }
  databaseName = null;
  dbInstance = null;
}

/** 返回当前数据库文件名（用于调试 / 判断是否已切换）。 */
export function getCurrentDatabaseName(): string | null {
  return databaseName;
}

/** 设置 WAL 与外键约束；每次切换数据库后都要调用。 */
export function configureDatabase(target: SQLiteDatabase): void {
  target.execSync('PRAGMA journal_mode = WAL;');
  target.execSync('PRAGMA foreign_keys = ON;');
}
