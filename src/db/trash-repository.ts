import { decodeDeletedName } from '@/lib/deleted-name';
import { enqueueOutbox } from '@/sync/outbox';
import { todoPayload, typePayload } from '@/sync/payload';

import { getSqlite } from './client';
import type { TodoRow, TypeRow } from './schema';
import { TODO_ROW_COLUMNS, TYPE_ROW_COLUMNS } from './sync-columns';

/** 垃圾箱保留时长：7 天。 */
export const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** 垃圾箱里单独删除的一条待办。 */
export interface TrashTodoItem {
  kind: 'todo';
  id: string;
  name: string;
  typeName: string;
  completedAt: number | null;
  deletedAt: number;
}

/** 垃圾箱里整批删除的类型子树（按 delete_batch_id 折叠成一条）。 */
export interface TrashTypeBatchItem {
  kind: 'typeBatch';
  batchId: string;
  name: string;
  typeCount: number;
  todoCount: number;
  deletedAt: number;
}

export type TrashItem = TrashTodoItem | TrashTypeBatchItem;

/** 列出垃圾箱中单独删除的待办（不含随类型子树整批删除的）。 */
async function listTrashTodos(): Promise<TrashTodoItem[]> {
  const rows = await getSqlite().getAllAsync<{
    id: string;
    name: string;
    typeName: string;
    completedAt: number | null;
    deletedAt: number;
  }>(
    `SELECT t.id, t.name, ty.name AS typeName, t.completed_at AS completedAt, t.deleted_at AS deletedAt
     FROM todos t
     JOIN types ty ON ty.id = t.type_id
     WHERE t.deleted_at IS NOT NULL AND t.delete_batch_id IS NULL
     ORDER BY t.deleted_at DESC;`
  );

  return rows.map((row) => ({
    kind: 'todo',
    id: row.id,
    name: decodeDeletedName(row.name),
    typeName: decodeDeletedName(row.typeName),
    completedAt: row.completedAt,
    deletedAt: row.deletedAt,
  }));
}

/** 列出垃圾箱中的类型批次：每个 delete_batch_id 一条，取批次里根类型的名称。 */
async function listTrashTypeBatches(): Promise<TrashTypeBatchItem[]> {
  const database = getSqlite();

  const types = await database.getAllAsync<{
    id: string;
    parentId: string | null;
    name: string;
    deletedAt: number;
    deleteBatchId: string;
  }>(
    `SELECT id, parent_id AS parentId, name, deleted_at AS deletedAt, delete_batch_id AS deleteBatchId
     FROM types
     WHERE deleted_at IS NOT NULL AND delete_batch_id IS NOT NULL;`
  );

  const counts = await database.getAllAsync<{ batchId: string; count: number }>(
    `SELECT delete_batch_id AS batchId, COUNT(*) AS count
     FROM todos
     WHERE delete_batch_id IS NOT NULL
     GROUP BY delete_batch_id;`
  );
  const countByBatch = new Map(counts.map((row) => [row.batchId, row.count]));

  const typesByBatch = new Map<string, typeof types>();
  for (const type of types) {
    const group = typesByBatch.get(type.deleteBatchId) ?? [];
    group.push(type);
    typesByBatch.set(type.deleteBatchId, group);
  }

  const batches: TrashTypeBatchItem[] = [];
  for (const [batchId, batchTypes] of typesByBatch) {
    const idsInBatch = new Set(batchTypes.map((type) => type.id));
    const root = batchTypes.find(
      (type) => type.parentId === null || !idsInBatch.has(type.parentId)
    )!;

    batches.push({
      kind: 'typeBatch',
      batchId,
      name: decodeDeletedName(root.name),
      typeCount: batchTypes.length,
      todoCount: countByBatch.get(batchId) ?? 0,
      deletedAt: Math.max(...batchTypes.map((type) => type.deletedAt)),
    });
  }

  return batches;
}

/** 垃圾箱列表：独立待办 + 类型批次，按删除时间倒序。 */
export async function listTrashItems(): Promise<TrashItem[]> {
  const [todos, batches] = await Promise.all([listTrashTodos(), listTrashTypeBatches()]);
  return [...todos, ...batches].sort((a, b) => b.deletedAt - a.deletedAt);
}

/**
 * 永久删除一批已删除的行，并为每行写一条 purge outbox。
 *
 * 注意点：
 * - 如果包含类型，先递归找出它们的全部后代类型和待办：SQLite 的 ON DELETE CASCADE
 *   会在删除父类型时级联删掉子类型，必须把级联会影响的每一行都写进 purge，否则对端
 *   会漏掉这些行的删除；
 * - 先删 todos 再删 types，满足外键约束。
 */
async function purgeRows(todos: TodoRow[], types: TypeRow[]): Promise<void> {
  if (todos.length === 0 && types.length === 0) return;

  const database = getSqlite();
  const todoById = new Map(todos.map((todo) => [todo.id, todo]));
  let allTypes = types;

  if (types.length > 0) {
    const placeholders = types.map(() => '?').join(', ');
    allTypes = await database.getAllAsync<TypeRow>(
      `WITH RECURSIVE subtree(id) AS (
         SELECT id FROM types WHERE id IN (${placeholders})
         UNION ALL
         SELECT t.id FROM types t JOIN subtree s ON t.parent_id = s.id
       )
       SELECT ${TYPE_ROW_COLUMNS} FROM types WHERE id IN (SELECT id FROM subtree);`,
      ...types.map((type) => type.id)
    );

    const typePlaceholders = allTypes.map(() => '?').join(', ');
    const todosUnderTypes = await database.getAllAsync<TodoRow>(
      `SELECT ${TODO_ROW_COLUMNS} FROM todos WHERE type_id IN (${typePlaceholders});`,
      ...allTypes.map((type) => type.id)
    );

    for (const todo of todosUnderTypes) {
      todoById.set(todo.id, todo);
    }

    // 服务端按 seq 顺序处理 purge，且 types 外键没有级联删除：
    // 类型必须按「叶子在前、父级在后」的顺序入队，否则父类型会因仍被引用而删不掉。
    const typeById = new Map(allTypes.map((type) => [type.id, type]));
    const getDepth = (type: TypeRow): number => {
      let depth = 0;
      let parentId = type.parentId;
      while (parentId != null) {
        depth += 1;
        parentId = typeById.get(parentId)?.parentId ?? null;
      }
      return depth;
    };
    allTypes = [...allTypes].sort((a, b) => getDepth(b) - getDepth(a));
  }

  const allTodos = Array.from(todoById.values());

  await database.withTransactionAsync(async () => {
    for (const todo of allTodos) {
      await enqueueOutbox({
        entity: 'todo',
        entityId: todo.id,
        op: 'purge',
        baseRevision: todo.revision,
        payload: todoPayload(todo),
        contentHlc: todo.contentHlc,
        completedHlc: todo.completedHlc,
        deletedHlc: todo.deletedHlc,
        deleteBatchId: todo.deleteBatchId,
      });
    }

    for (const type of allTypes) {
      await enqueueOutbox({
        entity: 'type',
        entityId: type.id,
        op: 'purge',
        baseRevision: type.revision,
        payload: typePayload(type),
        contentHlc: type.contentHlc,
        completedHlc: null,
        deletedHlc: type.deletedHlc,
        deleteBatchId: type.deleteBatchId,
      });
    }

    if (allTodos.length > 0) {
      const placeholders = allTodos.map(() => '?').join(', ');
      await database.runAsync(
        `DELETE FROM todos WHERE id IN (${placeholders});`,
        ...allTodos.map((todo) => todo.id)
      );
    }

    if (allTypes.length > 0) {
      const placeholders = allTypes.map(() => '?').join(', ');
      await database.runAsync(
        `DELETE FROM types WHERE id IN (${placeholders});`,
        ...allTypes.map((type) => type.id)
      );
    }
  });
}

/** 清理超过 7 天的垃圾箱内容（本地自动清理；应用启动和打开垃圾箱时调用）。 */
export async function purgeExpiredTrash(now = Date.now()): Promise<void> {
  const cutoff = now - TRASH_RETENTION_MS;
  const database = getSqlite();

  const todos = await database.getAllAsync<TodoRow>(
    `SELECT ${TODO_ROW_COLUMNS} FROM todos
     WHERE deleted_at IS NOT NULL AND deleted_at <= ?;`,
    cutoff
  );

  const types = await database.getAllAsync<TypeRow>(
    `SELECT ${TYPE_ROW_COLUMNS} FROM types
     WHERE deleted_at IS NOT NULL AND deleted_at <= ?;`,
    cutoff
  );

  await purgeRows(todos, types);
}

/** 永久删除单条垃圾箱待办。 */
export async function purgeTrashTodo(id: string): Promise<void> {
  const todo = await getSqlite().getFirstAsync<TodoRow>(
    `SELECT ${TODO_ROW_COLUMNS} FROM todos WHERE id = ? AND deleted_at IS NOT NULL;`,
    id
  );
  if (!todo) return;

  await purgeRows([todo], []);
}

/** 永久删除一个类型批次（含该批次的所有类型和待办）。 */
export async function purgeTrashTypeBatch(batchId: string): Promise<void> {
  const database = getSqlite();

  const types = await database.getAllAsync<TypeRow>(
    `SELECT ${TYPE_ROW_COLUMNS} FROM types
     WHERE delete_batch_id = ? AND deleted_at IS NOT NULL;`,
    batchId
  );
  const todos = await database.getAllAsync<TodoRow>(
    `SELECT ${TODO_ROW_COLUMNS} FROM todos
     WHERE delete_batch_id = ? AND deleted_at IS NOT NULL;`,
    batchId
  );

  await purgeRows(todos, types);
}

/** 清空垃圾箱：永久删除所有已删除的待办和类型。 */
export async function clearTrash(): Promise<void> {
  const database = getSqlite();

  const todos = await database.getAllAsync<TodoRow>(
    `SELECT ${TODO_ROW_COLUMNS} FROM todos WHERE deleted_at IS NOT NULL;`
  );
  const types = await database.getAllAsync<TypeRow>(
    `SELECT ${TYPE_ROW_COLUMNS} FROM types WHERE deleted_at IS NOT NULL;`
  );

  await purgeRows(todos, types);
}
