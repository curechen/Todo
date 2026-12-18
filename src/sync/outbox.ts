import { getSqlite } from '@/db/client';
import { newId } from '@/lib/ids';

export type SyncEntity = 'type' | 'todo' | 'setting';

export type SyncOp = 'upsert' | 'delete' | 'restore' | 'purge';

/** 一条等待推送到服务端的本地变更。 */
export interface OutboxChange {
  entity: SyncEntity;
  entityId: string;
  op: SyncOp;
  baseRevision: number;
  payload: Record<string, unknown>;
  contentHlc: string;
  completedHlc: string | null;
  deletedHlc: string | null;
  deleteBatchId: string | null;
}

/**
 * 把一次本地变更写入 outbox。
 * payload 是变更后的完整行快照；后续由 SyncEngine 批量 push。
 * 调用方负责在同一个本地事务里完成业务写入和这里的入队，避免只写一半。
 */
export async function enqueueOutbox(change: OutboxChange): Promise<void> {
  await getSqlite().runAsync(
    `INSERT INTO sync_outbox
       (op_id, entity, entity_id, op, base_revision, payload,
        content_hlc, completed_hlc, deleted_hlc, delete_batch_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
    newId(),
    change.entity,
    change.entityId,
    change.op,
    change.baseRevision,
    JSON.stringify(change.payload),
    change.contentHlc,
    change.completedHlc,
    change.deletedHlc,
    change.deleteBatchId,
    Date.now()
  );
}
