import { getSqlite } from '@/db/client';

/** 读取当前数据库 sync_meta 里的一个值；不存在返回 null。 */
export async function getSyncMeta(key: string): Promise<string | null> {
  const row = await getSqlite().getFirstAsync<{ value: string }>(
    'SELECT value FROM sync_meta WHERE key = ?;',
    key
  );
  return row?.value ?? null;
}

/** 写入 / 覆盖当前数据库 sync_meta 里的一个值。 */
export async function setSyncMeta(key: string, value: string): Promise<void> {
  await getSqlite().runAsync(
    `INSERT INTO sync_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
    key,
    value
  );
}

/** 删除当前数据库 sync_meta 里的一个值。 */
export async function deleteSyncMeta(key: string): Promise<void> {
  await getSqlite().runAsync('DELETE FROM sync_meta WHERE key = ?;', key);
}
