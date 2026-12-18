import { getSqlite } from '@/db/client';
import { newId } from '@/lib/ids';

import { advanceHlcState, formatHlc } from './hlc';

const DEVICE_ID_KEY = 'device_id';
const HLC_STATE_KEY = 'hlc_state';

/** 当前设备的 8 位短 id，用于 HLC 的设备部分。 */
let deviceShort = '';

/** 上一次 HLC 使用的物理毫秒。 */
let lastPhysical = 0;

/** 当前物理毫秒内已经使用的计数。 */
let counter = 0;

/**
 * 初始化同步时钟：首次启动生成 device_id 并存入 sync_meta，同时恢复上次的 HLC 状态。
 * 必须在 bootstrap 中、任何写操作之前调用一次。
 */
export async function initSyncClock(): Promise<void> {
  const database = getSqlite();

  const deviceRow = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM sync_meta WHERE key = ?;',
    DEVICE_ID_KEY
  );

  let deviceId = deviceRow?.value;
  if (!deviceId) {
    deviceId = newId();
    await database.runAsync(
      'INSERT INTO sync_meta (key, value) VALUES (?, ?);',
      DEVICE_ID_KEY,
      deviceId
    );
  }
  deviceShort = deviceId.replace(/-/g, '').slice(0, 8);

  const stateRow = await database.getFirstAsync<{ value: string }>(
    'SELECT value FROM sync_meta WHERE key = ?;',
    HLC_STATE_KEY
  );
  if (stateRow) {
    const [physical, count] = stateRow.value.split(':').map(Number);
    lastPhysical = physical;
    counter = count;
  }
}

/**
 * 生成下一个 HLC 并持久化时钟状态。
 * 同一毫秒内多次写入会递增计数；设备时钟被调回时仍保证新值大于旧值。
 * 需要在一个写事务里调用时，此处的 sync_meta 更新会加入同一个事务。
 */
export async function nextHlc(): Promise<string> {
  const next = advanceHlcState({ physical: lastPhysical, counter }, Date.now());
  lastPhysical = next.physical;
  counter = next.counter;

  const hlc = formatHlc(lastPhysical, counter, deviceShort);
  await getSqlite().runAsync(
    `INSERT INTO sync_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
    HLC_STATE_KEY,
    `${lastPhysical}:${counter}`
  );

  return hlc;
}
