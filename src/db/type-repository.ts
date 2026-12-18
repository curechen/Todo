import { decodeDeletedName, encodeDeletedName } from '@/lib/deleted-name';
import { newId } from '@/lib/ids';
import { nextHlc } from '@/sync/clock';
import { maxHlc } from '@/sync/hlc';
import { enqueueOutbox } from '@/sync/outbox';
import { todoPayload, typePayload } from '@/sync/payload';

import { getSqlite } from './client';
import type { TodoRow, TypeRow } from './schema';
import { TODO_ROW_COLUMNS, TYPE_ROW_COLUMNS } from './sync-columns';

export interface TypeInput {
  name: string;
  icon: string;
  parentId: string | null;
}

export interface TypeDeleteInfo {
  typeIds: string[];
  childCount: number;
  todoCount: number;
}

export interface TypeSubtreeDeleteResult {
  batchId: string;
  typeIds: string[];
}

export interface RestoreTypeResult {
  renamed: boolean;
}

export class TypeNameConflictError extends Error {
  /** 创建同父同名冲突错误。 */
  constructor() {
    super('同一父层级下已存在同名类型');
    this.name = 'TypeNameConflictError';
  }
}

export class TypeParentError extends Error {
  /** 创建父级非法（指向自身或子孙）错误。 */
  constructor() {
    super('不能把类型移动到自身或其子类型下');
    this.name = 'TypeParentError';
  }
}

/** 查询所有未删除的类型，按排序值、创建时间排序。 */
export async function listTypes(): Promise<TypeRow[]> {
  return getSqlite().getAllAsync<TypeRow>(
    `SELECT ${TYPE_ROW_COLUMNS} FROM types
     WHERE deleted_at IS NULL
     ORDER BY sort_order ASC, created_at ASC;`
  );
}

/** 按 id 查询未删除的类型；在垃圾箱里的类型返回 null。 */
export async function getTypeById(typeId: string): Promise<TypeRow | null> {
  return getSqlite().getFirstAsync<TypeRow>(
    `SELECT ${TYPE_ROW_COLUMNS} FROM types WHERE id = ? AND deleted_at IS NULL;`,
    typeId
  );
}

/**
 * 查询类型及其所有未删除后代的 id（含自身）。
 * 递归只沿未删除的类型走：已删除的子类型属于独立的垃圾箱批次。
 */
export async function getTypeDescendantIds(typeId: string): Promise<string[]> {
  const rows = await getSqlite().getAllAsync<{ id: string }>(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM types WHERE id = ? AND deleted_at IS NULL
       UNION ALL
       SELECT t.id FROM types t
       JOIN subtree s ON t.parent_id = s.id
       WHERE t.deleted_at IS NULL
     )
     SELECT id FROM subtree;`,
    typeId
  );

  return rows.map((row) => row.id);
}

/** 判断同一父层级下是否已有同名（且未删除）的类型。 */
async function isTypeNameTaken(
  parentId: string | null,
  name: string,
  excludeId?: string
): Promise<boolean> {
  const row = await getSqlite().getFirstAsync<{ found: number }>(
    `SELECT 1 AS found FROM types
     WHERE COALESCE(parent_id, '') = COALESCE(?, '')
       AND name = ?
       AND deleted_at IS NULL
       AND id != ?
     LIMIT 1;`,
    parentId,
    name,
    excludeId ?? ''
  );

  return row != null;
}

/** 计算某个父级下追加新类型时应使用的 sortOrder（当前最大值 + 1）。 */
async function getNextSortOrder(parentId: string | null): Promise<number> {
  const row = await getSqlite().getFirstAsync<{ nextSortOrder: number }>(
    `SELECT COALESCE(MAX(sort_order), -1) + 1 AS nextSortOrder
     FROM types
     WHERE COALESCE(parent_id, '') = COALESCE(?, '')
       AND deleted_at IS NULL;`,
    parentId
  );

  return row?.nextSortOrder ?? 0;
}

/** 新建类型：校验重名、分配 sortOrder，写本地行并写 upsert outbox。 */
export async function createType(input: TypeInput): Promise<string> {
  const name = input.name.trim();

  if (await isTypeNameTaken(input.parentId, name)) {
    throw new TypeNameConflictError();
  }

  const sortOrder = await getNextSortOrder(input.parentId);
  const id = newId();
  const now = Date.now();
  const hlc = await nextHlc();

  const row: TypeRow = {
    id,
    parentId: input.parentId,
    name,
    icon: input.icon,
    sortOrder,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    deleteBatchId: null,
    revision: 0,
    contentHlc: hlc,
    deletedHlc: null,
    updatedHlc: hlc,
    updatedBy: '',
  };

  await getSqlite().withTransactionAsync(async () => {
    await getSqlite().runAsync(
      `INSERT INTO types
         (id, parent_id, name, icon, sort_order, created_at, updated_at,
          deleted_at, delete_batch_id, revision, content_hlc, deleted_hlc, updated_hlc, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, NULL, ?, '');`,
      row.id,
      row.parentId,
      row.name,
      row.icon,
      row.sortOrder,
      row.createdAt,
      row.updatedAt,
      row.contentHlc,
      row.updatedHlc
    );

    await enqueueOutbox({
      entity: 'type',
      entityId: id,
      op: 'upsert',
      baseRevision: 0,
      payload: typePayload(row),
      contentHlc: hlc,
      completedHlc: null,
      deletedHlc: null,
      deleteBatchId: null,
    });
  });

  return id;
}

/** 编辑类型名称 / 图标 / 父级；父级变化时重新分配 sortOrder 并写 outbox。 */
export async function updateType(typeId: string, input: TypeInput): Promise<void> {
  const current = await getTypeById(typeId);
  if (!current) throw new Error('类型不存在');

  const name = input.name.trim();

  if (input.parentId !== null) {
    if (input.parentId === typeId) throw new TypeParentError();

    const descendants = await getTypeDescendantIds(typeId);
    if (descendants.includes(input.parentId)) throw new TypeParentError();
  }

  if (await isTypeNameTaken(input.parentId, name, typeId)) {
    throw new TypeNameConflictError();
  }

  const sortOrder =
    input.parentId === current.parentId
      ? current.sortOrder
      : await getNextSortOrder(input.parentId);

  const now = Date.now();
  const hlc = await nextHlc();
  const updated: TypeRow = {
    ...current,
    parentId: input.parentId,
    name,
    icon: input.icon,
    sortOrder,
    updatedAt: now,
    contentHlc: hlc,
    updatedHlc: maxHlc(hlc, current.deletedHlc),
  };

  await getSqlite().withTransactionAsync(async () => {
    await getSqlite().runAsync(
      `UPDATE types
       SET parent_id = ?, name = ?, icon = ?, sort_order = ?,
           updated_at = ?, content_hlc = ?, updated_hlc = ?
       WHERE id = ?;`,
      updated.parentId,
      updated.name,
      updated.icon,
      updated.sortOrder,
      updated.updatedAt,
      updated.contentHlc,
      updated.updatedHlc,
      typeId
    );

    await enqueueOutbox({
      entity: 'type',
      entityId: typeId,
      op: 'upsert',
      baseRevision: current.revision,
      payload: typePayload(updated),
      contentHlc: hlc,
      completedHlc: null,
      deletedHlc: current.deletedHlc,
      deleteBatchId: null,
    });
  });
}

/**
 * 重排同一父级下的类型顺序。
 * 只更新 sortOrder 真正变化的行；每行都写一条 upsert outbox（contentHlc 用同一个新 HLC）。
 */
export async function reorderTypes(
  parentId: string | null,
  orderedIds: string[]
): Promise<void> {
  const rows = await getSqlite().getAllAsync<TypeRow>(
    `SELECT ${TYPE_ROW_COLUMNS} FROM types
     WHERE COALESCE(parent_id, '') = COALESCE(?, '')
       AND deleted_at IS NULL;`,
    parentId
  );

  const rowById = new Map(rows.map((row) => [row.id, row]));
  if (
    orderedIds.length !== rows.length ||
    orderedIds.some((id) => !rowById.has(id))
  ) {
    throw new Error('排序数据不是同一层级的完整列表');
  }

  const now = Date.now();
  const hlc = await nextHlc();

  await getSqlite().withTransactionAsync(async () => {
    for (let index = 0; index < orderedIds.length; index += 1) {
      const current = rowById.get(orderedIds[index]);
      if (!current || current.sortOrder === index) continue;

      const updated: TypeRow = {
        ...current,
        sortOrder: index,
        updatedAt: now,
        contentHlc: hlc,
        updatedHlc: maxHlc(hlc, current.deletedHlc),
      };

      await getSqlite().runAsync(
        `UPDATE types
         SET sort_order = ?, updated_at = ?, content_hlc = ?, updated_hlc = ?
         WHERE id = ?;`,
        index,
        now,
        hlc,
        updated.updatedHlc,
        updated.id
      );

      await enqueueOutbox({
        entity: 'type',
        entityId: updated.id,
        op: 'upsert',
        baseRevision: current.revision,
        payload: typePayload(updated),
        contentHlc: hlc,
        completedHlc: null,
        deletedHlc: current.deletedHlc,
        deleteBatchId: null,
      });
    }
  });
}

/** 查询删除某类型前需要展示的提示信息：子树 id、子类型数、未删除的待办数。 */
export async function getTypeDeleteInfo(typeId: string): Promise<TypeDeleteInfo> {
  const typeIds = await getTypeDescendantIds(typeId);

  if (typeIds.length === 0) {
    return { typeIds: [], childCount: 0, todoCount: 0 };
  }

  const placeholders = typeIds.map(() => '?').join(', ');
  const row = await getSqlite().getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) AS count FROM todos
     WHERE type_id IN (${placeholders}) AND deleted_at IS NULL;`,
    ...typeIds
  );

  return {
    typeIds,
    childCount: Math.max(0, typeIds.length - 1),
    todoCount: row?.count ?? 0,
  };
}

/**
 * 删除类型子树（软删除）。
 * 同一个 delete_batch_id 打在整个子树（类型 + 子树下的未删除待办）上；
 * 所有名称按服务端约定追加「分隔符 + id」，避免垃圾箱里的类型占用同名唯一索引。
 * 返回 batchId 与 typeIds，供撤销/恢复使用。
 */
export async function deleteTypeSubtree(typeId: string): Promise<TypeSubtreeDeleteResult> {
  const typeIds = await getTypeDescendantIds(typeId);

  if (typeIds.length === 0) {
    throw new Error('类型不存在');
  }

  const database = getSqlite();
  const batchId = newId();
  const now = Date.now();
  const hlc = await nextHlc();
  const placeholders = typeIds.map(() => '?').join(', ');

  await database.withTransactionAsync(async () => {
    const types = await database.getAllAsync<TypeRow>(
      `SELECT ${TYPE_ROW_COLUMNS} FROM types WHERE id IN (${placeholders});`,
      ...typeIds
    );

    for (const type of types) {
      const updated: TypeRow = {
        ...type,
        name: encodeDeletedName(type.name, type.id),
        deletedAt: now,
        deleteBatchId: batchId,
        deletedHlc: hlc,
        updatedAt: now,
        updatedHlc: maxHlc(type.contentHlc, type.deletedHlc, hlc),
      };

      await database.runAsync(
        `UPDATE types
         SET name = ?, deleted_at = ?, delete_batch_id = ?, deleted_hlc = ?,
             updated_at = ?, updated_hlc = ?
         WHERE id = ?;`,
        updated.name,
        now,
        batchId,
        hlc,
        now,
        updated.updatedHlc,
        type.id
      );

      await enqueueOutbox({
        entity: 'type',
        entityId: type.id,
        op: 'delete',
        baseRevision: type.revision,
        payload: typePayload(updated),
        contentHlc: type.contentHlc,
        completedHlc: null,
        deletedHlc: hlc,
        deleteBatchId: batchId,
      });
    }

    const todos = await database.getAllAsync<TodoRow>(
      `SELECT ${TODO_ROW_COLUMNS} FROM todos
       WHERE type_id IN (${placeholders}) AND deleted_at IS NULL;`,
      ...typeIds
    );

    for (const todo of todos) {
      const updated: TodoRow = {
        ...todo,
        name: encodeDeletedName(todo.name, todo.id),
        deletedAt: now,
        deleteBatchId: batchId,
        deletedHlc: hlc,
        updatedAt: now,
        updatedHlc: maxHlc(todo.contentHlc, todo.completedHlc, todo.deletedHlc, hlc),
      };

      await database.runAsync(
        `UPDATE todos
         SET name = ?, deleted_at = ?, delete_batch_id = ?, deleted_hlc = ?,
             updated_at = ?, updated_hlc = ?
         WHERE id = ?;`,
        updated.name,
        now,
        batchId,
        hlc,
        now,
        updated.updatedHlc,
        todo.id
      );

      await enqueueOutbox({
        entity: 'todo',
        entityId: todo.id,
        op: 'delete',
        baseRevision: todo.revision,
        payload: todoPayload(updated),
        contentHlc: todo.contentHlc,
        completedHlc: todo.completedHlc,
        deletedHlc: hlc,
        deleteBatchId: batchId,
      });
    }
  });

  return { batchId, typeIds };
}

/** 恢复类型时遇到重名，生成带「已恢复」后缀的可用名称。 */
async function makeRestoredName(parentId: string | null, baseName: string): Promise<string> {
  let candidate = `${baseName}（已恢复）`;
  let counter = 2;

  while (await isTypeNameTaken(parentId, candidate)) {
    candidate = `${baseName}（已恢复 ${counter}）`;
    counter += 1;
  }

  return candidate;
}

/**
 * 按 delete_batch_id 恢复整个类型子树（含同批次待办）。
 *
 * 注意点：
 * - 名称去掉分隔符还原；如果原名称已被别的类型占用，自动加「已恢复」后缀；
 * - 父类型还在另一个垃圾箱批次里时，把恢复出来的类型挂到根（parentId = null）；
 * - 若改名或换了父级，需要同时更新 contentHlc，服务端才会合并这些内容字段。
 */
export async function restoreTypeSubtree(batchId: string): Promise<RestoreTypeResult> {
  const database = getSqlite();
  const hlc = await nextHlc();
  const now = Date.now();

  const types = await database.getAllAsync<TypeRow>(
    `SELECT ${TYPE_ROW_COLUMNS} FROM types
     WHERE delete_batch_id = ? AND deleted_at IS NOT NULL
     ORDER BY sort_order ASC, created_at ASC;`,
    batchId
  );

  if (types.length === 0) return { renamed: false };

  const todos = await database.getAllAsync<TodoRow>(
    `SELECT ${TODO_ROW_COLUMNS} FROM todos
     WHERE delete_batch_id = ? AND deleted_at IS NOT NULL;`,
    batchId
  );

  const batchTypeIds = new Set(types.map((type) => type.id));
  let renamed = false;

  await database.withTransactionAsync(async () => {
    for (const type of types) {
      let parentId = type.parentId;

      if (parentId !== null && !batchTypeIds.has(parentId)) {
        const parent = await database.getFirstAsync<{ id: string }>(
          'SELECT id FROM types WHERE id = ? AND deleted_at IS NULL;',
          parentId
        );
        if (!parent) parentId = null;
      }

      const originalName = decodeDeletedName(type.name);
      let name = originalName;
      if (await isTypeNameTaken(parentId, name, type.id)) {
        name = await makeRestoredName(parentId, name);
        renamed = true;
      }

      const contentChanged = name !== originalName || parentId !== type.parentId;
      const contentHlc = contentChanged ? hlc : type.contentHlc;

      const restored: TypeRow = {
        ...type,
        parentId,
        name,
        contentHlc,
        deletedAt: null,
        deleteBatchId: null,
        deletedHlc: hlc,
        updatedAt: now,
        updatedHlc: maxHlc(contentHlc, type.deletedHlc, hlc),
      };

      await database.runAsync(
        `UPDATE types
         SET parent_id = ?, name = ?, content_hlc = ?, deleted_at = NULL, delete_batch_id = NULL,
             deleted_hlc = ?, updated_at = ?, updated_hlc = ?
         WHERE id = ?;`,
        restored.parentId,
        restored.name,
        restored.contentHlc,
        hlc,
        now,
        restored.updatedHlc,
        type.id
      );

      await enqueueOutbox({
        entity: 'type',
        entityId: type.id,
        op: 'restore',
        baseRevision: type.revision,
        payload: typePayload(restored),
        contentHlc: restored.contentHlc,
        completedHlc: null,
        deletedHlc: hlc,
        deleteBatchId: null,
      });
    }

    for (const todo of todos) {
      const restored: TodoRow = {
        ...todo,
        name: decodeDeletedName(todo.name),
        deletedAt: null,
        deleteBatchId: null,
        deletedHlc: hlc,
        updatedAt: now,
        updatedHlc: maxHlc(todo.contentHlc, todo.completedHlc, todo.deletedHlc, hlc),
      };

      await database.runAsync(
        `UPDATE todos
         SET name = ?, deleted_at = NULL, delete_batch_id = NULL,
             deleted_hlc = ?, updated_at = ?, updated_hlc = ?
         WHERE id = ?;`,
        restored.name,
        hlc,
        now,
        restored.updatedHlc,
        todo.id
      );

      await enqueueOutbox({
        entity: 'todo',
        entityId: todo.id,
        op: 'restore',
        baseRevision: todo.revision,
        payload: todoPayload(restored),
        contentHlc: todo.contentHlc,
        completedHlc: todo.completedHlc,
        deletedHlc: hlc,
        deleteBatchId: null,
      });
    }
  });

  return { renamed };
}
