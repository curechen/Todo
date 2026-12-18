import { decodeDeletedName, encodeDeletedName } from '@/lib/deleted-name';
import { newId } from '@/lib/ids';
import type { Priority } from '@/lib/priority';
import type { SortMode } from '@/lib/sort';
import { escapeLike } from '@/lib/sql';
import { nextHlc } from '@/sync/clock';
import { maxHlc } from '@/sync/hlc';
import { enqueueOutbox } from '@/sync/outbox';
import { todoPayload } from '@/sync/payload';

import { getSqlite } from './client';
import type { TodoRow } from './schema';
import { TODO_ROW_COLUMNS } from './sync-columns';
import { getTypeDescendantIds } from './type-repository';

export interface TodoFilters {
  typeId: string | null;
  keyword: string;
  priorities: Priority[];
  overdueOnly: boolean;
}

export interface TodoListItem {
  id: string;
  name: string;
  typeId: string;
  typeName: string;
  typeIcon: string;
  priority: Priority;
  dueAt: number | null;
  detail: string;
  completedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CompletedCursor {
  completedAt: number;
  id: string;
}

export interface CompletedPage {
  items: TodoListItem[];
  nextCursor: CompletedCursor | null;
}

export interface TodoInput {
  name: string;
  typeId: string;
  priority: Priority;
  dueAt: number | null;
  detail: string;
}

const TODO_SELECT = `
  SELECT
    t.id,
    t.name,
    t.type_id AS typeId,
    t.priority,
    t.due_at AS dueAt,
    t.detail,
    t.completed_at AS completedAt,
    t.created_at AS createdAt,
    t.updated_at AS updatedAt,
    ty.name AS typeName,
    ty.icon AS typeIcon
  FROM todos t
  JOIN types ty ON ty.id = t.type_id
`;

/** 按排序模式生成列表的 ORDER BY 子句。 */
function sortClause(sortMode: SortMode): string {
  switch (sortMode) {
    case 'priority_asc':
      return 't.priority DESC, t.updated_at DESC';
    case 'created_asc':
      return 't.created_at ASC, t.updated_at DESC';
    case 'created_desc':
      return 't.created_at DESC, t.updated_at DESC';
    case 'priority_desc':
    default:
      return 't.priority ASC, t.updated_at DESC';
  }
}

/** 把类型、优先级、关键词条件追加到 WHERE 列表里（不含「未删除」条件，由调用方加）。 */
async function appendFilters(
  where: string[],
  params: Array<string | number>,
  filters: TodoFilters
): Promise<void> {
  if (filters.typeId) {
    const typeIds = await getTypeDescendantIds(filters.typeId);
    if (typeIds.length === 0) {
      where.push('1 = 0');
      return;
    }
    where.push(`t.type_id IN (${typeIds.map(() => '?').join(', ')})`);
    params.push(...typeIds);
  }

  if (filters.priorities.length > 0) {
    where.push(`t.priority IN (${filters.priorities.map(() => '?').join(', ')})`);
    params.push(...filters.priorities);
  }

  const keyword = filters.keyword.trim();
  if (keyword) {
    const pattern = `%${escapeLike(keyword)}%`;
    where.push("(t.name LIKE ? ESCAPE '\\' OR t.detail LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
}

/** 读取 todo 的完整行（含同步列与软删除字段）；不存在返回 null。 */
async function getTodoRow(id: string): Promise<TodoRow | null> {
  return getSqlite().getFirstAsync<TodoRow>(
    `SELECT ${TODO_ROW_COLUMNS} FROM todos WHERE id = ?;`,
    id
  );
}

/** 查询待完成列表（未删除、未完成），支持筛选、逾期过滤和排序。 */
export async function listPending(
  filters: TodoFilters,
  sortMode: SortMode
): Promise<TodoListItem[]> {
  const where = ['t.completed_at IS NULL', 't.deleted_at IS NULL'];
  const params: Array<string | number> = [];

  await appendFilters(where, params, filters);

  if (filters.overdueOnly) {
    where.push('t.due_at IS NOT NULL AND t.due_at < ?');
    params.push(Date.now());
  }

  return getSqlite().getAllAsync<TodoListItem>(
    `${TODO_SELECT} WHERE ${where.join(' AND ')} ORDER BY ${sortClause(sortMode)};`,
    ...params
  );
}

/** 查询日历范围内有截止时间的待完成待办（不含垃圾箱）。 */
export async function listCalendarTodos(
  rangeStart: number,
  rangeEnd: number
): Promise<TodoListItem[]> {
  return getSqlite().getAllAsync<TodoListItem>(
    `${TODO_SELECT}
     WHERE t.completed_at IS NULL
       AND t.deleted_at IS NULL
       AND t.due_at IS NOT NULL
       AND t.due_at >= ?
       AND t.due_at < ?
     ORDER BY t.due_at ASC, t.priority ASC;`,
    rangeStart,
    rangeEnd
  );
}

/** 查询所有带截止时间的待完成待办（用于排到期提醒，不含垃圾箱）。 */
export async function listPendingWithDue(): Promise<TodoListItem[]> {
  return getSqlite().getAllAsync<TodoListItem>(
    `${TODO_SELECT}
     WHERE t.completed_at IS NULL
       AND t.deleted_at IS NULL
       AND t.due_at IS NOT NULL
     ORDER BY t.due_at ASC;`
  );
}

/** 分页查询已完成列表（不含垃圾箱），按完成时间倒序。 */
export async function listCompleted(
  filters: TodoFilters,
  cursor: CompletedCursor | null,
  limit = 30
): Promise<CompletedPage> {
  const where = ['t.completed_at IS NOT NULL', 't.deleted_at IS NULL'];
  const params: Array<string | number> = [];

  await appendFilters(where, params, filters);

  if (cursor) {
    where.push('(t.completed_at < ? OR (t.completed_at = ? AND t.id < ?))');
    params.push(cursor.completedAt, cursor.completedAt, cursor.id);
  }

  const items = await getSqlite().getAllAsync<TodoListItem>(
    `${TODO_SELECT} WHERE ${where.join(' AND ')}
     ORDER BY t.completed_at DESC, t.id DESC
     LIMIT ?;`,
    ...params,
    limit
  );

  const last = items[items.length - 1];
  const nextCursor =
    items.length === limit && last && last.completedAt != null
      ? { completedAt: last.completedAt, id: last.id }
      : null;

  return { items, nextCursor };
}

/** 按 id 查询单条待办详情（不含垃圾箱）。 */
export async function getTodoById(id: string): Promise<TodoListItem | null> {
  return getSqlite().getFirstAsync<TodoListItem>(
    `${TODO_SELECT} WHERE t.id = ? AND t.deleted_at IS NULL;`,
    id
  );
}

/**
 * 新建待办：本地插入 + 写 outbox。
 * 新行 revision=0（服务端尚未见过），contentHlc 为新生成的 HLC。
 */
export async function createTodo(input: TodoInput): Promise<string> {
  const database = getSqlite();
  const id = newId();
  const now = Date.now();
  const hlc = await nextHlc();

  const row: TodoRow = {
    id,
    name: input.name,
    typeId: input.typeId,
    priority: input.priority,
    dueAt: input.dueAt,
    detail: input.detail,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    deleteBatchId: null,
    revision: 0,
    contentHlc: hlc,
    completedHlc: null,
    deletedHlc: null,
    updatedHlc: hlc,
    updatedBy: '',
  };

  await database.withTransactionAsync(async () => {
    await database.runAsync(
      `INSERT INTO todos
         (id, name, type_id, priority, due_at, detail, completed_at, created_at, updated_at,
          deleted_at, delete_batch_id, revision, content_hlc, completed_hlc, deleted_hlc,
          updated_hlc, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, 0, ?, NULL, NULL, ?, '');`,
      row.id,
      row.name,
      row.typeId,
      row.priority,
      row.dueAt,
      row.detail,
      row.createdAt,
      row.updatedAt,
      row.contentHlc,
      row.updatedHlc
    );

    await enqueueOutbox({
      entity: 'todo',
      entityId: id,
      op: 'upsert',
      baseRevision: 0,
      payload: todoPayload(row),
      contentHlc: hlc,
      completedHlc: null,
      deletedHlc: null,
      deleteBatchId: null,
    });
  });

  return id;
}

/**
 * 编辑待办内容：更新内容字段、contentHlc，并写一条 upsert outbox。
 * 完成状态与删除状态各自的 HLC 不动。
 */
export async function updateTodo(id: string, input: TodoInput): Promise<void> {
  const current = await getTodoRow(id);
  if (!current || current.deletedAt != null) throw new Error('待办不存在');

  const now = Date.now();
  const hlc = await nextHlc();
  const updated: TodoRow = {
    ...current,
    name: input.name,
    typeId: input.typeId,
    priority: input.priority,
    dueAt: input.dueAt,
    detail: input.detail,
    updatedAt: now,
    contentHlc: hlc,
    updatedHlc: maxHlc(hlc, current.completedHlc, current.deletedHlc),
  };

  await getSqlite().withTransactionAsync(async () => {
    await getSqlite().runAsync(
      `UPDATE todos
       SET name = ?, type_id = ?, priority = ?, due_at = ?, detail = ?,
           updated_at = ?, content_hlc = ?, updated_hlc = ?
       WHERE id = ?;`,
      updated.name,
      updated.typeId,
      updated.priority,
      updated.dueAt,
      updated.detail,
      updated.updatedAt,
      updated.contentHlc,
      updated.updatedHlc,
      id
    );

    await enqueueOutbox({
      entity: 'todo',
      entityId: id,
      op: 'upsert',
      baseRevision: current.revision,
      payload: todoPayload(updated),
      contentHlc: hlc,
      completedHlc: current.completedHlc,
      deletedHlc: current.deletedHlc,
      deleteBatchId: current.deleteBatchId,
    });
  });
}

/** 完成待办：写 completedAt 与 completedHlc，不动内容 HLC。 */
export async function completeTodo(id: string): Promise<void> {
  const current = await getTodoRow(id);
  if (!current || current.deletedAt != null || current.completedAt != null) return;

  const now = Date.now();
  const hlc = await nextHlc();
  const updated: TodoRow = {
    ...current,
    completedAt: now,
    completedHlc: hlc,
    updatedAt: now,
    updatedHlc: maxHlc(current.contentHlc, hlc, current.deletedHlc),
  };

  await getSqlite().withTransactionAsync(async () => {
    await getSqlite().runAsync(
      `UPDATE todos
       SET completed_at = ?, completed_hlc = ?, updated_at = ?, updated_hlc = ?
       WHERE id = ?;`,
      now,
      hlc,
      now,
      updated.updatedHlc,
      id
    );

    await enqueueOutbox({
      entity: 'todo',
      entityId: id,
      op: 'upsert',
      baseRevision: current.revision,
      payload: todoPayload(updated),
      contentHlc: current.contentHlc,
      completedHlc: hlc,
      deletedHlc: current.deletedHlc,
      deleteBatchId: current.deleteBatchId,
    });
  });
}

/** 取消完成：清空 completedAt，但写入新的 completedHlc 让服务端按字段合并。 */
export async function uncompleteTodo(id: string): Promise<void> {
  const current = await getTodoRow(id);
  if (!current || current.deletedAt != null || current.completedAt == null) return;

  const now = Date.now();
  const hlc = await nextHlc();
  const updated: TodoRow = {
    ...current,
    completedAt: null,
    completedHlc: hlc,
    updatedAt: now,
    updatedHlc: maxHlc(current.contentHlc, hlc, current.deletedHlc),
  };

  await getSqlite().withTransactionAsync(async () => {
    await getSqlite().runAsync(
      `UPDATE todos
       SET completed_at = NULL, completed_hlc = ?, updated_at = ?, updated_hlc = ?
       WHERE id = ?;`,
      hlc,
      now,
      updated.updatedHlc,
      id
    );

    await enqueueOutbox({
      entity: 'todo',
      entityId: id,
      op: 'upsert',
      baseRevision: current.revision,
      payload: todoPayload(updated),
      contentHlc: current.contentHlc,
      completedHlc: hlc,
      deletedHlc: current.deletedHlc,
      deleteBatchId: current.deleteBatchId,
    });
  });
}

/**
 * 把待办移入垃圾箱（软删除）。
 * 只改 deletedAt / deletedHlc / 名称编码，保留 completedAt 等字段；
 * 写 delete outbox，返回实际被删除的 id 列表（供撤销使用）。
 */
export async function deleteTodos(ids: string[]): Promise<string[]> {
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) return [];

  const database = getSqlite();
  const now = Date.now();
  const hlc = await nextHlc();
  const deletedIds: string[] = [];

  await database.withTransactionAsync(async () => {
    for (const id of uniqueIds) {
      const current = await getTodoRow(id);
      if (!current || current.deletedAt != null) continue;

      const updated: TodoRow = {
        ...current,
        name: encodeDeletedName(current.name, current.id),
        deletedAt: now,
        deletedHlc: hlc,
        updatedAt: now,
        updatedHlc: maxHlc(current.contentHlc, current.completedHlc, current.deletedHlc, hlc),
      };

      await database.runAsync(
        `UPDATE todos
         SET name = ?, deleted_at = ?, deleted_hlc = ?, updated_at = ?, updated_hlc = ?
         WHERE id = ?;`,
        updated.name,
        now,
        hlc,
        now,
        updated.updatedHlc,
        id
      );

      await enqueueOutbox({
        entity: 'todo',
        entityId: id,
        op: 'delete',
        baseRevision: current.revision,
        payload: todoPayload(updated),
        contentHlc: current.contentHlc,
        completedHlc: current.completedHlc,
        deletedHlc: hlc,
        deleteBatchId: null,
      });

      deletedIds.push(id);
    }
  });

  return deletedIds;
}

/**
 * 从垃圾箱恢复待办：清空 deletedAt / deleteBatchId，还原名称，保留 completedAt。
 * 如果所属类型仍在垃圾箱里则拒绝恢复，避免恢复出一条挂在已删除类型下的待办。
 */
export async function restoreTodos(ids: string[]): Promise<void> {
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) return;

  const database = getSqlite();
  const now = Date.now();
  const hlc = await nextHlc();

  await database.withTransactionAsync(async () => {
    for (const id of uniqueIds) {
      const current = await getTodoRow(id);
      if (!current || current.deletedAt == null) continue;

      const type = await database.getFirstAsync<{ deletedAt: number | null }>(
        'SELECT deleted_at AS deletedAt FROM types WHERE id = ?;',
        current.typeId
      );
      if (!type || type.deletedAt != null) {
        throw new Error('所属类型在垃圾箱中，请先恢复类型');
      }

      const updated: TodoRow = {
        ...current,
        name: decodeDeletedName(current.name),
        deletedAt: null,
        deleteBatchId: null,
        deletedHlc: hlc,
        updatedAt: now,
        updatedHlc: maxHlc(current.contentHlc, current.completedHlc, current.deletedHlc, hlc),
      };

      await database.runAsync(
        `UPDATE todos
         SET name = ?, deleted_at = NULL, delete_batch_id = NULL,
             deleted_hlc = ?, updated_at = ?, updated_hlc = ?
         WHERE id = ?;`,
        updated.name,
        hlc,
        now,
        updated.updatedHlc,
        id
      );

      await enqueueOutbox({
        entity: 'todo',
        entityId: id,
        op: 'restore',
        baseRevision: current.revision,
        payload: todoPayload(updated),
        contentHlc: current.contentHlc,
        completedHlc: current.completedHlc,
        deletedHlc: hlc,
        deleteBatchId: null,
      });
    }
  });
}
