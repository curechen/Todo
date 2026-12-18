import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const types = sqliteTable('types', {
  id: text('id').primaryKey(),
  parentId: text('parent_id'),
  name: text('name').notNull(),
  icon: text('icon').notNull(),
  sortOrder: integer('sort_order').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
  deleteBatchId: text('delete_batch_id'),
  revision: integer('revision').notNull().default(0),
  contentHlc: text('content_hlc').notNull().default(''),
  deletedHlc: text('deleted_hlc'),
  updatedHlc: text('updated_hlc').notNull().default(''),
  updatedBy: text('updated_by').notNull().default(''),
});

export const todos = sqliteTable('todos', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  typeId: text('type_id').notNull(),
  priority: integer('priority').notNull(),
  dueAt: integer('due_at'),
  detail: text('detail').notNull().default(''),
  completedAt: integer('completed_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
  deleteBatchId: text('delete_batch_id'),
  revision: integer('revision').notNull().default(0),
  contentHlc: text('content_hlc').notNull().default(''),
  completedHlc: text('completed_hlc'),
  deletedHlc: text('deleted_hlc'),
  updatedHlc: text('updated_hlc').notNull().default(''),
  updatedBy: text('updated_by').notNull().default(''),
});

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at').notNull().default(0),
  revision: integer('revision').notNull().default(0),
  contentHlc: text('content_hlc').notNull().default(''),
  updatedHlc: text('updated_hlc').notNull().default(''),
  updatedBy: text('updated_by').notNull().default(''),
});

export type TypeRow = typeof types.$inferSelect;
export type NewTypeRow = typeof types.$inferInsert;
export type TodoRow = typeof todos.$inferSelect;
export type NewTodoRow = typeof todos.$inferInsert;
export type SettingRow = typeof settings.$inferSelect;
