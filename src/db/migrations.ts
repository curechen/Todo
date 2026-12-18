import type { SQLiteDatabase } from 'expo-sqlite';

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const migrations: Migration[] = [
  {
    version: 1,
    name: 'initial',
    sql: `
      CREATE TABLE IF NOT EXISTS types (
        id TEXT PRIMARY KEY NOT NULL,
        parent_id TEXT REFERENCES types(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        icon TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS types_parent_name_uq
        ON types(COALESCE(parent_id, ''), name);

      CREATE INDEX IF NOT EXISTS types_parent_sort_idx
        ON types(parent_id, sort_order);

      CREATE TABLE IF NOT EXISTS todos (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        type_id TEXT NOT NULL REFERENCES types(id) ON DELETE CASCADE,
        priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 4),
        due_at INTEGER,
        detail TEXT NOT NULL DEFAULT '',
        completed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS todos_pending_sort_idx
        ON todos(priority, updated_at DESC) WHERE completed_at IS NULL;

      CREATE INDEX IF NOT EXISTS todos_completed_idx
        ON todos(completed_at DESC) WHERE completed_at IS NOT NULL;

      CREATE INDEX IF NOT EXISTS todos_type_idx ON todos(type_id);

      CREATE INDEX IF NOT EXISTS todos_due_idx
        ON todos(due_at) WHERE completed_at IS NULL;

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'sync_base_and_trash',
    sql: `
      ALTER TABLE types ADD COLUMN deleted_at INTEGER;
      ALTER TABLE types ADD COLUMN delete_batch_id TEXT;
      ALTER TABLE types ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE types ADD COLUMN content_hlc TEXT NOT NULL DEFAULT '';
      ALTER TABLE types ADD COLUMN deleted_hlc TEXT;
      ALTER TABLE types ADD COLUMN updated_hlc TEXT NOT NULL DEFAULT '';
      ALTER TABLE types ADD COLUMN updated_by TEXT NOT NULL DEFAULT '';

      ALTER TABLE todos ADD COLUMN deleted_at INTEGER;
      ALTER TABLE todos ADD COLUMN delete_batch_id TEXT;
      ALTER TABLE todos ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE todos ADD COLUMN content_hlc TEXT NOT NULL DEFAULT '';
      ALTER TABLE todos ADD COLUMN completed_hlc TEXT;
      ALTER TABLE todos ADD COLUMN deleted_hlc TEXT;
      ALTER TABLE todos ADD COLUMN updated_hlc TEXT NOT NULL DEFAULT '';
      ALTER TABLE todos ADD COLUMN updated_by TEXT NOT NULL DEFAULT '';

      ALTER TABLE settings ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE settings ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE settings ADD COLUMN content_hlc TEXT NOT NULL DEFAULT '';
      ALTER TABLE settings ADD COLUMN updated_hlc TEXT NOT NULL DEFAULT '';
      ALTER TABLE settings ADD COLUMN updated_by TEXT NOT NULL DEFAULT '';

      CREATE TABLE sync_meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );

      CREATE TABLE sync_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id TEXT NOT NULL UNIQUE,
        entity TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        op TEXT NOT NULL,
        base_revision INTEGER NOT NULL,
        payload TEXT NOT NULL,
        content_hlc TEXT NOT NULL,
        completed_hlc TEXT,
        deleted_hlc TEXT,
        delete_batch_id TEXT,
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER,
        last_error TEXT
      );

      CREATE INDEX sync_outbox_created_idx ON sync_outbox(created_at);

      CREATE TABLE sync_shadow (
        entity TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (entity, entity_id)
      );

      CREATE INDEX types_deleted_idx ON types(deleted_at) WHERE deleted_at IS NOT NULL;
      CREATE INDEX todos_deleted_idx ON todos(deleted_at) WHERE deleted_at IS NOT NULL;
      CREATE INDEX types_delete_batch_idx ON types(delete_batch_id) WHERE delete_batch_id IS NOT NULL;
      CREATE INDEX todos_delete_batch_idx ON todos(delete_batch_id) WHERE delete_batch_id IS NOT NULL;

      -- 旧数据补 HLC：用 updated_at 作为物理时间，设备位用固定的 local000 占位。
      -- 之后新写入的 HLC 物理时间更大，字符串比较仍然成立。
      UPDATE types
      SET content_hlc = printf('%016d-0000-local000', updated_at),
          updated_hlc = printf('%016d-0000-local000', updated_at)
      WHERE content_hlc = '';

      UPDATE todos
      SET content_hlc = printf('%016d-0000-local000', updated_at),
          completed_hlc = CASE
            WHEN completed_at IS NOT NULL
            THEN printf('%016d-0000-local000', completed_at)
          END,
          updated_hlc = printf('%016d-0000-local000', updated_at)
      WHERE content_hlc = '';

      UPDATE settings
      SET content_hlc = printf('%016d-0000-local000', 0),
          updated_hlc = printf('%016d-0000-local000', 0)
      WHERE content_hlc = '';
    `,
  },
];

/**
 * 按版本顺序执行本地数据库迁移。
 * 每个迁移在独立事务里执行，并写入 PRAGMA user_version。
 */
export async function runMigrations(database: SQLiteDatabase): Promise<void> {
  const row = await database.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
  const currentVersion = row?.user_version ?? 0;

  for (const migration of migrations) {
    if (migration.version <= currentVersion) continue;

    await database.withTransactionAsync(async () => {
      await database.execAsync(migration.sql);
      await database.execAsync(`PRAGMA user_version = ${migration.version};`);
    });
  }
}
