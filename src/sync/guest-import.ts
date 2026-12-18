import { openDatabaseSync } from 'expo-sqlite';

import { getSqlite } from '@/db/client';
import type { TodoRow, TypeRow } from '@/db/schema';
import { DATABASE_NAME } from '@/lib/app';
import { newId } from '@/lib/ids';

import { nextHlc } from './clock';
import { enqueueOutbox } from './outbox';
import { todoPayload, typePayload } from './payload';

const PRESET_TYPE_IDS = new Set([
  'preset-company',
  'preset-self',
  'preset-reading',
  'preset-fitness',
]);

/** 游客库里待合并的数据概况。 */
export interface GuestImportSummary {
  hasData: boolean;
  todoCount: number;
  typeCount: number;
  importedAt: number | null;
  needsPrompt: boolean;
}

/** 一次合并实际新建的条数（复用已有类型 / 跳过已存在 todo 的不算）。 */
export interface GuestImportResult {
  todoCount: number;
  typeCount: number;
}

interface GuestType {
  id: string;
  parentId: string | null;
  name: string;
  icon: string;
  sortOrder: number;
  createdAt: number;
}

interface GuestTodo {
  id: string;
  name: string;
  typeId: string;
  priority: number;
  dueAt: number | null;
  detail: string;
  completedAt: number | null;
  createdAt: number;
}

interface CloudType {
  id: string;
  parentId: string | null;
  name: string;
  sortOrder: number;
  deletedAt: number | null;
}

/** 打开游客库连接（默认 SQLite 目录下的 DATABASE_NAME），读完/写完由调用方关闭。 */
function openGuestDatabase() {
  return openDatabaseSync(DATABASE_NAME);
}

/** 读取游客库里的 live 类型 / 待办和某个账户的导入标记。 */
async function readGuestData(userId: string): Promise<{
  types: GuestType[];
  todos: GuestTodo[];
  importedAt: number | null;
}> {
  const guestDb = openGuestDatabase();
  try {
    const types = await guestDb.getAllAsync<GuestType>(
      `SELECT id, parent_id AS parentId, name, icon, sort_order AS sortOrder,
              created_at AS createdAt
       FROM types WHERE deleted_at IS NULL;`
    );
    const todos = await guestDb.getAllAsync<GuestTodo>(
      `SELECT id, name, type_id AS typeId, priority, due_at AS dueAt, detail,
              completed_at AS completedAt, created_at AS createdAt
       FROM todos WHERE deleted_at IS NULL;`
    );
    const marker = await guestDb.getFirstAsync<{ value: string }>(
      'SELECT value FROM settings WHERE key = ?;',
      `guest_import_at:${userId}`
    );
    const importedAt = marker ? Number(marker.value) : null;
    return { types, todos, importedAt: Number.isFinite(importedAt) ? importedAt : null };
  } finally {
    guestDb.closeSync();
  }
}

/**
 * 汇总游客数据，判断是否需要弹出「合并导入」提示。
 * 有 live 待办或非预置类型才算有数据；上次导入之后游客库又有更新才再次提示。
 */
export async function getGuestImportSummary(userId: string): Promise<GuestImportSummary> {
  const { types, todos, importedAt } = await readGuestData(userId);

  const nonPresetTypes = types.filter((type) => !PRESET_TYPE_IDS.has(type.id));
  const hasData = todos.length > 0 || nonPresetTypes.length > 0;

  const guestDb = openGuestDatabase();
  let latestUpdatedAt = 0;
  try {
    const row = await guestDb.getFirstAsync<{ latest: number | null }>(
      `SELECT MAX(updated_at) AS latest FROM (
         SELECT updated_at FROM todos WHERE deleted_at IS NULL
         UNION ALL
         SELECT updated_at FROM types WHERE deleted_at IS NULL
       );`
    );
    latestUpdatedAt = row?.latest ?? 0;
  } finally {
    guestDb.closeSync();
  }

  return {
    hasData,
    todoCount: todos.length,
    typeCount: nonPresetTypes.length,
    importedAt,
    needsPrompt: hasData && (importedAt == null || latestUpdatedAt > importedAt),
  };
}

/** 按树深度排序游客类型（父先子后），保证 outbox 的 seq 顺序里父类型先创建。 */
function sortGuestTypesParentFirst(types: GuestType[]): GuestType[] {
  const parentById = new Map(types.map((type) => [type.id, type.parentId]));

  const depthOf = (id: string): number => {
    let depth = 0;
    let parentId = parentById.get(id) ?? null;
    while (parentId != null && depth < 100) {
      depth += 1;
      parentId = parentById.get(parentId) ?? null;
    }
    return depth;
  };

  return [...types].sort((a, b) => depthOf(a.id) - depthOf(b.id));
}

/**
 * 把游客库的 live 类型与待办合并导入当前账户库（不做去重的内容重复）。
 *
 * 步骤：
 * 1. 读游客 live 数据与当前账户的类型 / todo 索引；
 * 2. 类型按树顺序：云端有「同父同名」live 类型就复用；否则 id 未被占用用原 id，否则新 UUID；
 *    新类型追加到该父级末尾；
 * 3. todo：typeId 用映射替换；云端已存在同 id 则跳过（上次导入中断时可恢复）；
 * 4. 全部写入 + outbox（baseRevision=0）在同一个事务里，之后由 syncNow 推送。
 *
 * 游客垃圾箱与游客设置不导入；游客库本身保留。
 */
export async function importGuestData(userId: string): Promise<GuestImportResult> {
  const { types: guestTypes, todos: guestTodos } = await readGuestData(userId);
  if (guestTypes.length === 0 && guestTodos.length === 0) {
    return { todoCount: 0, typeCount: 0 };
  }

  const accountDb = getSqlite();
  const cloudTypes = await accountDb.getAllAsync<CloudType>(
    `SELECT id, parent_id AS parentId, name, sort_order AS sortOrder, deleted_at AS deletedAt
     FROM types;`
  );
  const cloudTodoRows = await accountDb.getAllAsync<{ id: string }>('SELECT id FROM todos;');

  const cloudTypeIds = new Set(cloudTypes.map((type) => type.id));
  const cloudTodoIds = new Set(cloudTodoRows.map((row) => row.id));

  const liveTypeByKey = new Map<string, string>();
  const nextSortByParent = new Map<string, number>();

  for (const type of cloudTypes) {
    if (type.deletedAt != null) continue;
    liveTypeByKey.set(`${type.parentId ?? ''}\u0000${type.name}`, type.id);
    const parentKey = type.parentId ?? '';
    nextSortByParent.set(parentKey, Math.max(nextSortByParent.get(parentKey) ?? -1, type.sortOrder));
  }

  const typeMap = new Map<string, string>();
  let importedTypeCount = 0;
  let importedTodoCount = 0;
  const now = Date.now();
  const hlc = await nextHlc();

  await accountDb.withTransactionAsync(async () => {
    for (const guestType of sortGuestTypesParentFirst(guestTypes)) {
      const parentCloudId = guestType.parentId ? typeMap.get(guestType.parentId) ?? null : null;
      const key = `${parentCloudId ?? ''}\u0000${guestType.name}`;
      const existingId = liveTypeByKey.get(key);

      if (existingId) {
        typeMap.set(guestType.id, existingId);
        continue;
      }

      const newTypeId = cloudTypeIds.has(guestType.id) ? newId() : guestType.id;
      const parentKey = parentCloudId ?? '';
      const sortOrder = (nextSortByParent.get(parentKey) ?? -1) + 1;
      nextSortByParent.set(parentKey, sortOrder);

      const row: TypeRow = {
        id: newTypeId,
        parentId: parentCloudId,
        name: guestType.name,
        icon: guestType.icon,
        sortOrder,
        createdAt: guestType.createdAt,
        updatedAt: now,
        deletedAt: null,
        deleteBatchId: null,
        revision: 0,
        contentHlc: hlc,
        deletedHlc: null,
        updatedHlc: hlc,
        updatedBy: '',
      };

      await accountDb.runAsync(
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
        entityId: newTypeId,
        op: 'upsert',
        baseRevision: 0,
        payload: typePayload(row),
        contentHlc: hlc,
        completedHlc: null,
        deletedHlc: null,
        deleteBatchId: null,
      });

      typeMap.set(guestType.id, newTypeId);
      liveTypeByKey.set(key, newTypeId);
      cloudTypeIds.add(newTypeId);
      importedTypeCount += 1;
    }

    for (const guestTodo of guestTodos) {
      if (cloudTodoIds.has(guestTodo.id)) continue;

      const typeId = typeMap.get(guestTodo.typeId);
      if (!typeId) continue;

      const row: TodoRow = {
        id: guestTodo.id,
        name: guestTodo.name,
        typeId,
        priority: guestTodo.priority,
        dueAt: guestTodo.dueAt,
        detail: guestTodo.detail,
        completedAt: guestTodo.completedAt,
        createdAt: guestTodo.createdAt,
        updatedAt: now,
        deletedAt: null,
        deleteBatchId: null,
        revision: 0,
        contentHlc: hlc,
        completedHlc: guestTodo.completedAt != null ? hlc : null,
        deletedHlc: null,
        updatedHlc: hlc,
        updatedBy: '',
      };

      await accountDb.runAsync(
        `INSERT INTO todos
           (id, name, type_id, priority, due_at, detail, completed_at, created_at, updated_at,
            deleted_at, delete_batch_id, revision, content_hlc, completed_hlc, deleted_hlc,
            updated_hlc, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, NULL, ?, '');`,
        row.id,
        row.name,
        row.typeId,
        row.priority,
        row.dueAt,
        row.detail,
        row.completedAt,
        row.createdAt,
        row.updatedAt,
        row.contentHlc,
        row.completedHlc,
        row.updatedHlc
      );

      await enqueueOutbox({
        entity: 'todo',
        entityId: row.id,
        op: 'upsert',
        baseRevision: 0,
        payload: todoPayload(row),
        contentHlc: hlc,
        completedHlc: row.completedHlc,
        deletedHlc: null,
        deleteBatchId: null,
      });

      cloudTodoIds.add(row.id);
      importedTodoCount += 1;
    }
  });

  return { todoCount: importedTodoCount, typeCount: importedTypeCount };
}

/** 写入游客库的「该账户已导入」标记（在 push 成功之后调用，保证中断可重试）。 */
export async function markGuestImported(userId: string): Promise<void> {
  const guestDb = openGuestDatabase();
  try {
    const now = Date.now();
    await guestDb.runAsync(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
      `guest_import_done:${userId}`,
      'true'
    );
    await guestDb.runAsync(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
      `guest_import_at:${userId}`,
      String(now)
    );
  } finally {
    guestDb.closeSync();
  }
}
