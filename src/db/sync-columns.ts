/**
 * 各表「完整行」的 SELECT 字段片段（含同步列）。
 * 仓库内部读取完整行、构造 outbox payload 时使用，避免字段列表重复书写。
 */

export const TODO_ROW_COLUMNS = `
  id,
  name,
  type_id AS typeId,
  priority,
  due_at AS dueAt,
  detail,
  completed_at AS completedAt,
  created_at AS createdAt,
  updated_at AS updatedAt,
  deleted_at AS deletedAt,
  delete_batch_id AS deleteBatchId,
  revision,
  content_hlc AS contentHlc,
  completed_hlc AS completedHlc,
  deleted_hlc AS deletedHlc,
  updated_hlc AS updatedHlc,
  updated_by AS updatedBy
`;

export const TYPE_ROW_COLUMNS = `
  id,
  parent_id AS parentId,
  name,
  icon,
  sort_order AS sortOrder,
  created_at AS createdAt,
  updated_at AS updatedAt,
  deleted_at AS deletedAt,
  delete_batch_id AS deleteBatchId,
  revision,
  content_hlc AS contentHlc,
  deleted_hlc AS deletedHlc,
  updated_hlc AS updatedHlc,
  updated_by AS updatedBy
`;

export const SETTING_ROW_COLUMNS = `
  key,
  value,
  updated_at AS updatedAt,
  revision,
  content_hlc AS contentHlc,
  updated_hlc AS updatedHlc,
  updated_by AS updatedBy
`;
