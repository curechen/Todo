import { nextHlc } from '@/sync/clock';
import { enqueueOutbox } from '@/sync/outbox';
import { settingPayload } from '@/sync/payload';
import { useDataVersion } from '@/stores/data-version';

import { getSqlite } from './client';
import type { SettingRow } from './schema';
import { SETTING_ROW_COLUMNS } from './sync-columns';

/** 账户级、需要同步的设置 key；其余（notification_prompted、seeded）只属于本机。 */
const SYNCED_SETTING_KEYS = new Set(['reminders_enabled', 'daily_summary_time', 'sort_mode']);

/** 读取一个设置的字符串值；不存在返回 null。 */
export async function getSetting(key: string): Promise<string | null> {
  const row = await getSqlite().getFirstAsync<{ value: string }>(
    'SELECT value FROM settings WHERE key = ?;',
    key
  );
  return row?.value ?? null;
}

/**
 * 写入设置。
 * - 账户级设置（提醒开关、汇总时间、排序）：更新 contentHlc，并写一条 upsert outbox；
 * - 设备级设置（通知提示标记等）：只写本机，不写 outbox，避免多设备互相覆盖。
 */
export async function setSetting(key: string, value: string): Promise<void> {
  const database = getSqlite();

  if (!SYNCED_SETTING_KEYS.has(key)) {
    await database.runAsync(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
      key,
      value
    );
    return;
  }

  const current = await database.getFirstAsync<SettingRow>(
    `SELECT ${SETTING_ROW_COLUMNS} FROM settings WHERE key = ?;`,
    key
  );

  const now = Date.now();
  const hlc = await nextHlc();
  const next: SettingRow = {
    key,
    value,
    updatedAt: now,
    revision: current?.revision ?? 0,
    contentHlc: hlc,
    updatedHlc: hlc,
    updatedBy: current?.updatedBy ?? '',
  };

  await database.withTransactionAsync(async () => {
    if (current) {
      await database.runAsync(
        `UPDATE settings
         SET value = ?, updated_at = ?, content_hlc = ?, updated_hlc = ?
         WHERE key = ?;`,
        value,
        now,
        hlc,
        hlc,
        key
      );
    } else {
      await database.runAsync(
        `INSERT INTO settings
           (key, value, updated_at, revision, content_hlc, updated_hlc, updated_by)
         VALUES (?, ?, ?, 0, ?, ?, '');`,
        key,
        value,
        now,
        hlc,
        hlc
      );
    }

    await enqueueOutbox({
      entity: 'setting',
      entityId: key,
      op: 'upsert',
      baseRevision: next.revision,
      payload: settingPayload(next),
      contentHlc: hlc,
      completedHlc: null,
      deletedHlc: null,
      deleteBatchId: null,
    });
  });

  // 账户级设置写入 outbox 后要通知同步触发器；设备级设置不触发同步。
  useDataVersion.getState().bump();
}
