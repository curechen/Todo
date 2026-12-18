import { getValidAccessToken, refreshAuthSession } from './auth';
import { ApiError, requestJson } from './http';

/** 推送 outbox 的一条变更（字段与 Java 端 PushOp 对齐）。 */
export interface PushOpDto {
  opId: string;
  entity: 'type' | 'todo' | 'setting';
  entityId: string;
  op: 'upsert' | 'delete' | 'restore' | 'purge';
  baseRevision: number;
  contentHlc: string;
  completedHlc: string | null;
  deletedHlc: string | null;
  payload: Record<string, unknown>;
  deleteBatchId: string | null;
}

/** 服务端对单条 push 的处理结果。 */
export interface PushResultDto {
  opId: string;
  status: 'applied' | 'conflict' | 'error';
  revision: number | null;
  current: Record<string, unknown> | null;
  code: string | null;
}

export interface PushResponseDto {
  results: PushResultDto[];
  latestSeq: number;
}

/** 一条服务端变更日志。 */
export interface ChangeDto {
  seq: number;
  entity: 'type' | 'todo' | 'setting';
  entityId: string;
  op: 'upsert' | 'delete' | 'restore' | 'purge';
  revision: number;
  payload: Record<string, unknown>;
  deviceId: string | null;
  changedAt: number;
}

export interface ChangesResponseDto {
  changes: ChangeDto[];
  nextSeq: number;
  hasMore: boolean;
  fullResyncRequired: boolean;
}

export interface SnapshotResponseDto {
  entity: 'type' | 'todo' | 'setting';
  rows: Array<Record<string, unknown>>;
  nextCursor: string | null;
  done: boolean;
  snapshotSeq: number;
}

interface AuthedOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
}

/** 带 Bearer token 的请求；遇到 401 时刷新一次 token 再重试。 */
async function authedRequest<T>(path: string, options: AuthedOptions = {}): Promise<T> {
  const token = await getValidAccessToken();
  try {
    return await requestJson<T>(path, { ...options, token });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;

    const refreshed = await refreshAuthSession();
    if (!refreshed) throw error;
    return requestJson<T>(path, { ...options, token: refreshed.accessToken });
  }
}

/** 批量推送 outbox（单批最多 50 条）。 */
export async function pushOps(
  deviceId: string,
  ops: PushOpDto[]
): Promise<PushResponseDto> {
  return authedRequest<PushResponseDto>('/sync/push', {
    method: 'POST',
    body: { deviceId, ops },
  });
}

/** 按游标拉取服务端增量变更。 */
export async function fetchChanges(
  afterSeq: number,
  limit = 200
): Promise<ChangesResponseDto> {
  return authedRequest<ChangesResponseDto>(
    `/sync/changes?after_seq=${afterSeq}&limit=${limit}`
  );
}

/** 分页拉取某实体的全量快照（含垃圾箱 tombstone）。 */
export async function fetchSnapshot(
  entity: 'type' | 'todo' | 'setting',
  afterId: string | null,
  limit = 200
): Promise<SnapshotResponseDto> {
  const cursor = afterId == null ? '' : `&after_id=${encodeURIComponent(afterId)}`;
  return authedRequest<SnapshotResponseDto>(
    `/sync/snapshot?entity=${entity}&limit=${limit}${cursor}`
  );
}
