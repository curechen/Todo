import { getSqlite } from '@/db/client';

import { advanceHlcState, formatHlc } from './hlc';
import { getOrCreateDeviceId } from './secure-storage';

const DEVICE_ID_KEY = 'device_id';
const HLC_STATE_KEY = 'hlc_state';

/** 当前设备的 8 位短 id，用于 HLC 的设备部分。 */
let deviceShort = '';

/** 上一次 HLC 使用的物理毫秒。 */
let lastPhysical = 0;

/** 当前物理毫秒内已经使用的计数。 */
let counter = 0;

/**
 * 初始化同步时钟：从 SecureStore 取全局设备 id，并恢复当前数据库的 HLC 状态。
 * 切换数据库后需要重新调用；每次调用都会先清零内存状态，避免把上一个库的时钟带过来。
 */
export async function initSyncClock(): Promise<void> {
  const database = getSqlite();
  lastPhysical = 0;
  counter = 0;

  const deviceId = await getOrCreateDeviceId();
  deviceShort = deviceId.replace(/-/g, '').slice(0, 8);
  await database.runAsync(
    `INSERT INTO sync_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
    DEVICE_ID_KEY,
    deviceId
  );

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

/** 把当前 HLC 状态写回 sync_meta（应用远端 HLC 后调用，避免下次启动丢失）。 */
export async function persistClockState(): Promise<void> {
  await getSqlite().runAsync(
    `INSERT INTO sync_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
    HLC_STATE_KEY,
    `${lastPhysical}:${counter}`
  );
}

/**
 * 生成下一个 HLC 并持久化时钟状态。
 * 同一毫秒内多次写入会递增计数；设备时钟被调回时仍保证新值大于旧值。
 */
export async function nextHlc(): Promise<string> {
  const next = advanceHlcState({ physical: lastPhysical, counter }, Date.now());
  lastPhysical = next.physical;
  counter = next.counter;

  await persistClockState();
  return formatHlc(lastPhysical, counter, deviceShort);
}

/**
 * 观察远端行的 HLC：把本地时钟推进到不小于远端的值。
 * 否则远端设备时钟更快时，本地后续写入的 HLC 可能比远端旧，服务端合并会丢掉本地修改。
 */
export function observeHlc(hlc: string | null | undefined): void {
  if (!hlc) return;

  const [physicalPart, counterPart] = hlc.split('-');
  const physical = Number(physicalPart);
  const count = Number(counterPart);
  if (!Number.isFinite(physical) || !Number.isFinite(count)) return;

  if (physical > lastPhysical) {
    lastPhysical = physical;
    counter = count;
  } else if (physical === lastPhysical && count > counter) {
    counter = count;
  }
}
