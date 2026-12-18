export {
  accountDatabaseName,
  bootstrapAccountDatabase,
  bootstrapGuestDatabase,
} from './bootstrap';
export {
  closeDatabase,
  getCurrentDatabaseName,
  getDb,
  getSqlite,
  switchDatabase,
} from './client';
export { getDashboardStats, getTypeCount } from './queries';
export type { DashboardStats } from './queries';
export { getSetting, setSetting } from './settings-repository';
export {
  completeTodo,
  createTodo,
  deleteTodos,
  getTodoById,
  listCalendarTodos,
  listCompleted,
  listPending,
  listPendingWithDue,
  restoreTodos,
  uncompleteTodo,
  updateTodo,
} from './todo-repository';
export type {
  CompletedCursor,
  CompletedPage,
  TodoFilters,
  TodoInput,
  TodoListItem,
} from './todo-repository';
export {
  createType,
  deleteTypeSubtree,
  getTypeById,
  getTypeDeleteInfo,
  getTypeDescendantIds,
  listTypes,
  reorderTypes,
  restoreTypeSubtree,
  TypeNameConflictError,
  TypeParentError,
  updateType,
} from './type-repository';
export type {
  RestoreTypeResult,
  TypeDeleteInfo,
  TypeInput,
  TypeSubtreeDeleteResult,
} from './type-repository';
export {
  clearTrash,
  listTrashItems,
  purgeExpiredTrash,
  purgeTrashTodo,
  purgeTrashTypeBatch,
  TRASH_RETENTION_MS,
} from './trash-repository';
export type { TrashItem, TrashTodoItem, TrashTypeBatchItem } from './trash-repository';
export * from './schema';
