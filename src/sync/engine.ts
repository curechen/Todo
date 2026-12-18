import { getSqlite } from '@/db/client';
import { purgeExpiredTrash } from '@/db/trash-repository';
import { useDataVersion } from '@/stores/data-version';
import { useSettingsStore } from '@/stores/settings';
import { useSyncStore } from '@/stores/sync';

import {
  fetchChanges,
  fetchSnapshot,
  pushOps,
  type ChangeDto,
  type PushOpDto,
  type PushResultDto,
} from './api';
import { getAuthSession } from './auth';
import { observeHlc, persistClockState } from './clock';
import { ApiError } from './http';
import { getSyncMeta, setSyncMeta } from './meta';
import type { SyncEntity, SyncOp } from './outbox';
import { getOrCreateDeviceId } from './secure-storage';
import { expireSessionToGuest } from './session-expiry';

const OUTBOX_BATCH_SIZE = 50;
const CHANGE_PAGE_SIZE = 200;
const MAX_CONFLICT_RETRIES = 3;
const ERROR_RETRY_MS = 60_000;

/** 一条本地 outbox 记录。 */
interface OutboxRow {
  seq: number;
  opId: string;
  entity: SyncEntity;
  entityId: string;
  op: SyncOp;
  baseRevision: number;
  payload: string;
  contentHlc: string;
  completedHlc: string | null;
  deletedHlc: string | null;
  deleteBatchId: string | null;
}

/** 把 JSON 里的数字字段转成 number；缺失或非法时用 fallback。 */
function numberFrom(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 可空数字字段：缺失 / null 返回 null。 */
function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 可空字符串字段：缺失 / null 返回 null。 */
function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** 统计当前 outbox 待推送条数。 */
export async function countOutbox(): Promise<number> {
  const row = await getSqlite().getFirstAsync<{ count: number }>(
    'SELECT COUNT(*) AS count FROM sync_outbox;'
  );
  return row?.count ?? 0;
}

/** 把 sync_meta 里的上次同步时间与 outbox 数量同步到 UI store。 */
export async function refreshSyncState(): Promise<void> {
  const [lastSyncedAt, pendingCount] = await Promise.all([
    getSyncMeta('last_sync_at'),
    countOutbox(),
  ]);
  useSyncStore.setState({
    lastSyncedAt: lastSyncedAt ? Number(lastSyncedAt) : null,
    pendingCount,
  });
}

/** 某个实体当前是否还有待推送的本地变更（有则拉取时不能覆盖它）。 */
async function hasPendingChange(entity: string, entityId: string): Promise<boolean> {
  const row = await getSqlite().getFirstAsync<{ found: number }>(
    `SELECT 1 AS found FROM sync_outbox
     WHERE entity = ? AND entity_id = ? LIMIT 1;`,
    entity,
    entityId
  );
  return row != null;
}

/** 读取一批可推送的 outbox 行（跳过退避中的错误行），按 seq 升序保证依赖顺序。 */
async function readOutboxBatch(): Promise<OutboxRow[]> {
  return getSqlite().getAllAsync<OutboxRow>(
    `SELECT seq, op_id AS opId, entity, entity_id AS entityId, op,
            base_revision AS baseRevision, payload, content_hlc AS contentHlc,
            completed_hlc AS completedHlc, deleted_hlc AS deletedHlc,
            delete_batch_id AS deleteBatchId
     FROM sync_outbox
     WHERE next_retry_at IS NULL OR next_retry_at <= ?
     ORDER BY seq ASC
     LIMIT ?;`,
    Date.now(),
    OUTBOX_BATCH_SIZE
  );
}

/** 把本地行的 revision 更新为服务端已确认的 revision。 */
async function setLocalRevision(
  entity: SyncEntity,
  entityId: string,
  revision: number
): Promise<void> {
  const database = getSqlite();
  if (entity === 'todo') {
    await database.runAsync('UPDATE todos SET revision = ? WHERE id = ?;', revision, entityId);
  } else if (entity === 'type') {
    await database.runAsync('UPDATE types SET revision = ? WHERE id = ?;', revision, entityId);
  } else {
    await database.runAsync('UPDATE settings SET revision = ? WHERE key = ?;', revision, entityId);
  }
}

/** 删除本地实体行（服务端已 purge / 不存在时使用）。 */
async function deleteLocalRow(entity: SyncEntity, entityId: string): Promise<void> {
  const database = getSqlite();
  if (entity === 'todo') {
    await database.runAsync('DELETE FROM todos WHERE id = ?;', entityId);
  } else if (entity === 'type') {
    await database.runAsync('DELETE FROM types WHERE id = ?;', entityId);
  } else {
    await database.runAsync('DELETE FROM settings WHERE key = ?;', entityId);
  }
}

/** 写入 / 覆盖 shadow（最近一次已知的服务端行快照）。 */
async function saveShadow(
  entity: SyncEntity,
  entityId: string,
  revision: number,
  payload: Record<string, unknown>
): Promise<void> {
  await getSqlite().runAsync(
    `INSERT INTO sync_shadow (entity, entity_id, revision, payload)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(entity, entity_id) DO UPDATE SET
       revision = excluded.revision, payload = excluded.payload;`,
    entity,
    entityId,
    revision,
    JSON.stringify(payload)
  );
}

/** 删除 shadow（远端 purge 后不再有基线）。 */
async function deleteShadow(entity: SyncEntity, entityId: string): Promise<void> {
  await getSqlite().runAsync(
    'DELETE FROM sync_shadow WHERE entity = ? AND entity_id = ?;',
    entity,
    entityId
  );
}

/** 把一条服务端 todo 快照 upsert 到本地（含软删除字段）。 */
async function upsertTodoFromPayload(payload: Record<string, unknown>): Promise<void> {
  await getSqlite().runAsync(
    `INSERT INTO todos (
       id, name, type_id, priority, due_at, detail, completed_at, created_at, updated_at,
       deleted_at, delete_batch_id, revision, content_hlc, completed_hlc, deleted_hlc,
       updated_hlc, updated_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       type_id = excluded.type_id,
       priority = excluded.priority,
       due_at = excluded.due_at,
       detail = excluded.detail,
       completed_at = excluded.completed_at,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       deleted_at = excluded.deleted_at,
       delete_batch_id = excluded.delete_batch_id,
       revision = excluded.revision,
       content_hlc = excluded.content_hlc,
       completed_hlc = excluded.completed_hlc,
       deleted_hlc = excluded.deleted_hlc,
       updated_hlc = excluded.updated_hlc,
       updated_by = excluded.updated_by;`,
    String(payload.id ?? ''),
    String(payload.name ?? ''),
    String(payload.typeId ?? ''),
    numberFrom(payload.priority, 3),
    nullableNumber(payload.dueAt),
    String(payload.detail ?? ''),
    nullableNumber(payload.completedAt),
    numberFrom(payload.createdAt, 0),
    numberFrom(payload.updatedAt, 0),
    nullableNumber(payload.deletedAt),
    nullableString(payload.deleteBatchId),
    numberFrom(payload.revision, 0),
    String(payload.contentHlc ?? ''),
    nullableString(payload.completedHlc),
    nullableString(payload.deletedHlc),
    String(payload.updatedHlc ?? ''),
    String(payload.updatedBy ?? '')
  );
}

/** 把一条服务端 type 快照 upsert 到本地（含软删除字段）。 */
async function upsertTypeFromPayload(payload: Record<string, unknown>): Promise<void> {
  await getSqlite().runAsync(
    `INSERT INTO types (
       id, parent_id, name, icon, sort_order, created_at, updated_at,
       deleted_at, delete_batch_id, revision, content_hlc, deleted_hlc, updated_hlc, updated_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       parent_id = excluded.parent_id,
       name = excluded.name,
       icon = excluded.icon,
       sort_order = excluded.sort_order,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       deleted_at = excluded.deleted_at,
       delete_batch_id = excluded.delete_batch_id,
       revision = excluded.revision,
       content_hlc = excluded.content_hlc,
       deleted_hlc = excluded.deleted_hlc,
       updated_hlc = excluded.updated_hlc,
       updated_by = excluded.updated_by;`,
    String(payload.id ?? ''),
    nullableString(payload.parentId),
    String(payload.name ?? ''),
    String(payload.icon ?? ''),
    numberFrom(payload.sortOrder, 0),
    numberFrom(payload.createdAt, 0),
    numberFrom(payload.updatedAt, 0),
    nullableNumber(payload.deletedAt),
    nullableString(payload.deleteBatchId),
    numberFrom(payload.revision, 0),
    String(payload.contentHlc ?? ''),
    nullableString(payload.deletedHlc),
    String(payload.updatedHlc ?? ''),
    String(payload.updatedBy ?? '')
  );
}

/** 把一条服务端 setting 快照 upsert 到本地。 */
async function upsertSettingFromPayload(payload: Record<string, unknown>): Promise<void> {
  await getSqlite().runAsync(
    `INSERT INTO settings (key, value, updated_at, revision, content_hlc, updated_hlc, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at,
       revision = excluded.revision,
       content_hlc = excluded.content_hlc,
       updated_hlc = excluded.updated_hlc,
       updated_by = excluded.updated_by;`,
    String(payload.key ?? ''),
    String(payload.value ?? ''),
    numberFrom(payload.updatedAt, 0),
    numberFrom(payload.revision, 0),
    String(payload.contentHlc ?? ''),
    String(payload.updatedHlc ?? ''),
    String(payload.updatedBy ?? '')
  );
}

/** 按实体分发，把服务端 payload upsert 到本地表。 */
async function upsertRowFromPayload(
  entity: SyncEntity,
  payload: Record<string, unknown>
): Promise<void> {
  if (entity === 'todo') {
    await upsertTodoFromPayload(payload);
  } else if (entity === 'type') {
    await upsertTypeFromPayload(payload);
  } else {
    await upsertSettingFromPayload(payload);
  }
}

/** 观察 payload 中所有 HLC 字段，把本地时钟推进到不小于远端。 */
function observePayloadHlcs(payload: Record<string, unknown>): void {
  observeHlc(typeof payload.contentHlc === 'string' ? payload.contentHlc : null);
  observeHlc(typeof payload.completedHlc === 'string' ? payload.completedHlc : null);
  observeHlc(typeof payload.deletedHlc === 'string' ? payload.deletedHlc : null);
  observeHlc(typeof payload.updatedHlc === 'string' ? payload.updatedHlc : null);
}

/**
 * 应用一条服务端变更日志：
 * upsert / delete / restore 都把 payload 的完整行写回本地（服务端已做过字段级合并和改名）；
 * purge 则删除本地行与 shadow。
 */
async function applyChange(change: ChangeDto): Promise<void> {
  if (change.op === 'purge') {
    await deleteLocalRow(change.entity, change.entityId);
    await deleteShadow(change.entity, change.entityId);
    return;
  }

  await upsertRowFromPayload(change.entity, change.payload);
  await saveShadow(change.entity, change.entityId, change.revision, change.payload);
  observePayloadHlcs(change.payload);
}

/** 给类型快照按树深度排序（父在前），避免外键检查时子类型先于父类型插入。 */
function sortTypeRowsParentFirst(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const parentById = new Map<string, string | null>();
  for (const row of rows) {
    parentById.set(String(row.id), nullableString(row.parentId));
  }

  const depthOf = (id: string): number => {
    let depth = 0;
    let parentId = parentById.get(id) ?? null;
    while (parentId != null && depth < 100) {
      depth += 1;
      parentId = parentById.get(parentId) ?? null;
    }
    return depth;
  };

  return [...rows].sort((a, b) => depthOf(String(a.id)) - depthOf(String(b.id)));
}

/**
 * 全量快照：先分页拉完 type / todo / setting，再在一个事务里写入本地。
 * 有本地 pending 的行跳过（等 push 后再处理），最后把游标设为第一页的 snapshotSeq，
 * 之后继续用 changes 拉取快照期间的增量。
 */
async function loadSnapshot(): Promise<number> {
  const fetched: Array<{ entity: SyncEntity; rows: Array<Record<string, unknown>> }> = [];
  let snapshotSeq: number | null = null;

  for (const entity of ['type', 'todo', 'setting'] as const) {
    const rows: Array<Record<string, unknown>> = [];
    let cursor: string | null = null;

    for (;;) {
      const page = await fetchSnapshot(entity, cursor, 200);
      snapshotSeq =
        snapshotSeq == null ? page.snapshotSeq : Math.min(snapshotSeq, page.snapshotSeq);
      rows.push(...page.rows);

      if (page.done || !page.nextCursor) break;
      cursor = page.nextCursor;
    }

    fetched.push({ entity, rows });
  }

  const database = getSqlite();
  let applied = 0;

  await database.withTransactionAsync(async () => {
    for (const { entity, rows } of fetched) {
      const ordered = entity === 'type' ? sortTypeRowsParentFirst(rows) : rows;

      for (const payload of ordered) {
        const entityId = String(entity === 'setting' ? payload.key : payload.id);
        if (await hasPendingChange(entity, entityId)) continue;

        await upsertRowFromPayload(entity, payload);
        await saveShadow(entity, entityId, numberFrom(payload.revision, 0), payload);
        observePayloadHlcs(payload);
        applied += 1;
      }
    }
  });

  await persistClockState();
  await setSyncMeta('last_seq', String(snapshotSeq ?? 0));
  return applied;
}

/**
 * 推送 outbox，按 seq 升序分批（每批 ≤ 50）。
 * 冲突时把该 op 的 base_revision 改成服务端当前 revision 后重试（最多 3 次），
 * 由服务端按字段 HLC 合并；随后 pull 会把合并后的服务端行拉回本地。
 * 返回本轮被解决（应用 / 丢弃）的 outbox 行数。
 */
async function pushOutbox(): Promise<number> {
  const deviceId = await getOrCreateDeviceId();
  const database = getSqlite();
  const conflictAttempts = new Map<string, number>();
  let resolved = 0;

  for (;;) {
    const rows = await readOutboxBatch();
    if (rows.length === 0) break;

    const ops: PushOpDto[] = rows.map((row) => ({
      opId: row.opId,
      entity: row.entity,
      entityId: row.entityId,
      op: row.op,
      baseRevision: row.baseRevision,
      contentHlc: row.contentHlc,
      completedHlc: row.completedHlc,
      deletedHlc: row.deletedHlc,
      payload: JSON.parse(row.payload) as Record<string, unknown>,
      deleteBatchId: row.deleteBatchId,
    }));

    const response = await pushOps(deviceId, ops);
    const resultByOpId = new Map<string, PushResultDto>(
      response.results.map((result) => [result.opId, result])
    );
    let retryNeeded = false;

    for (const row of rows) {
      const result = resultByOpId.get(row.opId);
      if (!result) {
        await markOutboxError(row.seq, 'missing_result');
        continue;
      }

      if (result.status === 'applied') {
        await database.runAsync('DELETE FROM sync_outbox WHERE seq = ?;', row.seq);
        await setLocalRevision(row.entity, row.entityId, result.revision ?? row.baseRevision);
        resolved += 1;
        continue;
      }

      if (result.status === 'conflict') {
        const attempts = (conflictAttempts.get(row.opId) ?? 0) + 1;
        conflictAttempts.set(row.opId, attempts);
        if (attempts > MAX_CONFLICT_RETRIES) {
          await markOutboxError(row.seq, 'conflict');
          continue;
        }

        if (result.current == null) {
          if (row.op === 'upsert') {
            // 服务端没有这行（被 purge 或从未存在）：以 base=0 重新创建。
            await updateOutboxBase(row.seq, 0);
            await setLocalRevision(row.entity, row.entityId, 0);
            retryNeeded = true;
          } else {
            // 删除 / 恢复 / 永久删除找不到行：丢掉 op，并清掉本地残留。
            await database.runAsync('DELETE FROM sync_outbox WHERE seq = ?;', row.seq);
            await deleteLocalRow(row.entity, row.entityId);
            resolved += 1;
          }
          continue;
        }

        const currentRev = numberFrom(result.current.revision, 0);
        await updateOutboxBase(row.seq, currentRev);
        await setLocalRevision(row.entity, row.entityId, currentRev);
        await saveShadow(row.entity, row.entityId, currentRev, result.current);
        retryNeeded = true;
        continue;
      }

      if (result.code === 'not_found') {
        await database.runAsync('DELETE FROM sync_outbox WHERE seq = ?;', row.seq);
        if (row.op !== 'upsert') {
          await deleteLocalRow(row.entity, row.entityId);
        }
        resolved += 1;
      } else {
        await markOutboxError(row.seq, result.code ?? 'sync_error');
      }
    }

    if (!retryNeeded) break;
  }

  return resolved;
}

/** 冲突后把 outbox 行的 base_revision 改成服务端当前 revision，并清掉旧的退避标记。 */
async function updateOutboxBase(seq: number, baseRevision: number): Promise<void> {
  await getSqlite().runAsync(
    `UPDATE sync_outbox
     SET base_revision = ?, next_retry_at = NULL, last_error = NULL
     WHERE seq = ?;`,
    baseRevision,
    seq
  );
}

/** 给 outbox 行记录错误并退避 60 秒，避免一条坏数据卡死整个同步循环。 */
async function markOutboxError(seq: number, code: string): Promise<void> {
  await getSqlite().runAsync(
    `UPDATE sync_outbox
     SET attempts = attempts + 1, next_retry_at = ?, last_error = ?
     WHERE seq = ?;`,
    Date.now() + ERROR_RETRY_MS,
    code,
    seq
  );
}

type PullOutcome = 'done' | 'blocked' | 'resync';

/**
 * 从 last_seq 开始拉增量并应用。
 * - 遇到某个实体本地还有 pending outbox：停在它之前，先让 push 解决，避免覆盖本地修改；
 * - 服务端要求全量重建时返回 resync；
 * - 每个批次在同一个本地事务里应用，并推进 last_seq。
 */
async function pullChanges(): Promise<{ outcome: PullOutcome; applied: number }> {
  const database = getSqlite();
  let appliedTotal = 0;

  for (;;) {
    const lastSeq = Number((await getSyncMeta('last_seq')) ?? '0');
    const response = await fetchChanges(lastSeq, CHANGE_PAGE_SIZE);

    if (response.fullResyncRequired) {
      return { outcome: 'resync', applied: appliedTotal };
    }

    if (response.changes.length === 0) {
      if (response.nextSeq > lastSeq) {
        await setSyncMeta('last_seq', String(response.nextSeq));
      }
      break;
    }

    const applicable: ChangeDto[] = [];
    let blocked = false;
    for (const change of response.changes) {
      if (await hasPendingChange(change.entity, change.entityId)) {
        blocked = true;
        break;
      }
      applicable.push(change);
    }

    if (applicable.length > 0) {
      await database.withTransactionAsync(async () => {
        await database.execAsync('PRAGMA defer_foreign_keys = ON;');
        for (const change of applicable) {
          await applyChange(change);
        }
        await setSyncMeta(
          'last_seq',
          String(applicable[applicable.length - 1].seq)
        );
      });
      await persistClockState();
      appliedTotal += applicable.length;
    }

    if (blocked) return { outcome: 'blocked', applied: appliedTotal };

    if (!response.hasMore) {
      if (response.nextSeq > lastSeq) {
        await setSyncMeta('last_seq', String(response.nextSeq));
      }
      break;
    }
  }

  return { outcome: 'done', applied: appliedTotal };
}

/** 把同步异常转成给用户看的短句。 */
function describeSyncError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  return '同步失败，请稍后重试';
}

/** 同步主流程：必要时先快照，再 push → pull；被本地 pending 挡住时再推一轮。 */
async function runSync(): Promise<boolean> {
  if (!getAuthSession()) return false;

  useSyncStore.setState({ syncing: true, lastError: null });
  let changed = false;

  try {
    let needSnapshot = (await getSyncMeta('last_seq')) == null;

    for (let round = 0; round < 5; round += 1) {
      if (needSnapshot) {
        const snapshotApplied = await loadSnapshot();
        await purgeExpiredTrash();
        changed = changed || snapshotApplied > 0;
        needSnapshot = false;
      }

      const pushed = await pushOutbox();
      const { outcome, applied } = await pullChanges();
      changed = changed || applied > 0;

      if (outcome === 'resync') {
        needSnapshot = true;
        continue;
      }
      if (outcome === 'blocked' && pushed > 0) continue;
      break;
    }

    if (changed) {
      useDataVersion.getState().bump();
      await useSettingsStore.getState().reload();
    }

    const failed = await getSqlite().getFirstAsync<{ lastError: string }>(
      `SELECT last_error AS lastError FROM sync_outbox
       WHERE last_error IS NOT NULL ORDER BY seq LIMIT 1;`
    );
    await setSyncMeta('last_sync_at', String(Date.now()));
    useSyncStore.setState({
      lastSyncedAt: Date.now(),
      lastError: failed ? '有变更未能同步，稍后自动重试' : null,
      pendingCount: await countOutbox(),
    });
    return true;
  } catch (error) {
    useSyncStore.setState({
      lastError: describeSyncError(error),
      pendingCount: await countOutbox(),
    });

    if (error instanceof ApiError && error.status === 401 && !getAuthSession()) {
      await expireSessionToGuest();
    }
    return false;
  } finally {
    useSyncStore.setState({ syncing: false });
  }
}

let activeSync: Promise<boolean> | null = null;
let rerunRequested = false;

/**
 * 触发一次同步（单飞）。
 * 同步进行中再次调用会记一次 rerun，当前轮结束后自动再跑一轮。
 */
export function syncNow(): Promise<boolean> {
  if (activeSync) {
    rerunRequested = true;
    return activeSync;
  }

  activeSync = (async () => {
    let ok = false;
    do {
      rerunRequested = false;
      ok = await runSync();
    } while (rerunRequested && getAuthSession());
    return ok;
  })().finally(() => {
    activeSync = null;
  });

  return activeSync;
}

/** 等待当前正在进行的同步结束（退出登录 / 切换账户前调用，避免切库时还在写数据）。 */
export async function waitForSyncIdle(): Promise<void> {
  if (activeSync) {
    try {
      await activeSync;
    } catch {
      // 同步失败不影响退出 / 切换账户。
    }
  }
}
