import { getSqlite } from './client';

export interface DashboardStats {
  total: number;
  pending: number;
  completed: number;
}

/** 统计未删除待办的总数、待完成数、已完成数（不含垃圾箱）。 */
export async function getDashboardStats(): Promise<DashboardStats> {
  const database = getSqlite();
  const row = await database.getFirstAsync<DashboardStats>(`
    SELECT
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN completed_at IS NULL THEN 1 ELSE 0 END), 0) AS pending,
      COALESCE(SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS completed
    FROM todos
    WHERE deleted_at IS NULL;
  `);

  return row ?? { total: 0, pending: 0, completed: 0 };
}

/** 统计未删除的类型数量（不含垃圾箱）。 */
export async function getTypeCount(): Promise<number> {
  const database = getSqlite();
  const row = await database.getFirstAsync<{ count: number }>(
    'SELECT COUNT(*) AS count FROM types WHERE deleted_at IS NULL;'
  );
  return row?.count ?? 0;
}
