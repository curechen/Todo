import type { SettingRow, TodoRow, TypeRow } from '@/db/schema';

/**
 * 生成 todo 的完整快照（camelCase）。
 * 字段名与 Java 端 push 接口的 payload 保持一致，供后续三方合并使用。
 */
export function todoPayload(row: TodoRow): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    typeId: row.typeId,
    priority: row.priority,
    dueAt: row.dueAt,
    detail: row.detail,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    deleteBatchId: row.deleteBatchId,
    revision: row.revision,
    contentHlc: row.contentHlc,
    completedHlc: row.completedHlc,
    deletedHlc: row.deletedHlc,
    updatedHlc: row.updatedHlc,
    updatedBy: row.updatedBy,
  };
}

/** 生成 type 的完整快照（camelCase），字段与 Java 端 push payload 对齐。 */
export function typePayload(row: TypeRow): Record<string, unknown> {
  return {
    id: row.id,
    parentId: row.parentId,
    name: row.name,
    icon: row.icon,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    deleteBatchId: row.deleteBatchId,
    revision: row.revision,
    contentHlc: row.contentHlc,
    deletedHlc: row.deletedHlc,
    updatedHlc: row.updatedHlc,
    updatedBy: row.updatedBy,
  };
}

/** 生成 setting 的完整快照（camelCase），字段与 Java 端 push payload 对齐。 */
export function settingPayload(row: SettingRow): Record<string, unknown> {
  return {
    key: row.key,
    value: row.value,
    updatedAt: row.updatedAt,
    revision: row.revision,
    contentHlc: row.contentHlc,
    updatedHlc: row.updatedHlc,
    updatedBy: row.updatedBy,
  };
}
