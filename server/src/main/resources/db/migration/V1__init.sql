-- 小陈待办同步服务初始 schema（MySQL 8.0.36+ / InnoDB / utf8mb4）
-- 时间统一 BIGINT epoch 毫秒；业务表主键 (user_id, id)。

CREATE TABLE users (
  id CHAR(36) PRIMARY KEY,
  username VARCHAR(64) NOT NULL,
  username_lower VARCHAR(64) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  email VARCHAR(255) NULL,
  email_lower VARCHAR(255) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  last_login_at BIGINT NULL,
  password_changed_at BIGINT NULL,
  UNIQUE KEY users_username_uq (username_lower),
  UNIQUE KEY users_email_uq (email_lower)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE refresh_tokens (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  device_id CHAR(36) NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT NULL,
  created_at BIGINT NOT NULL,
  KEY refresh_tokens_user_idx (user_id),
  KEY refresh_tokens_hash_idx (token_hash),
  CONSTRAINT refresh_tokens_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE devices (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  name VARCHAR(64) NOT NULL,
  platform VARCHAR(16) NOT NULL DEFAULT 'android',
  app_version VARCHAR(32) NULL,
  last_seen_at BIGINT NULL,
  created_at BIGINT NOT NULL,
  revoked_at BIGINT NULL,
  KEY devices_user_idx (user_id),
  CONSTRAINT devices_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE types (
  user_id CHAR(36) NOT NULL,
  id VARCHAR(64) NOT NULL,
  parent_id VARCHAR(64) NULL,
  parent_key VARCHAR(64) GENERATED ALWAYS AS (COALESCE(parent_id, '')) STORED,
  name VARCHAR(100) NOT NULL,
  icon VARCHAR(64) NOT NULL,
  sort_order BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT NULL,
  delete_batch_id CHAR(36) NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  content_hlc VARCHAR(48) NOT NULL,
  deleted_hlc VARCHAR(48) NULL,
  updated_hlc VARCHAR(48) NOT NULL,
  updated_by CHAR(36) NOT NULL,
  PRIMARY KEY (user_id, id),
  UNIQUE KEY types_parent_name_uq (user_id, parent_key, name),
  KEY types_parent_sort_idx (user_id, parent_key, sort_order),
  KEY types_trash_idx (user_id, deleted_at),
  CONSTRAINT types_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT types_parent_fk FOREIGN KEY (user_id, parent_id) REFERENCES types (user_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE todos (
  user_id CHAR(36) NOT NULL,
  id VARCHAR(64) NOT NULL,
  name VARCHAR(200) NOT NULL,
  type_id VARCHAR(64) NOT NULL,
  priority TINYINT NOT NULL,
  due_at BIGINT NULL,
  detail VARCHAR(2000) NOT NULL DEFAULT '',
  completed_at BIGINT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT NULL,
  delete_batch_id CHAR(36) NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  content_hlc VARCHAR(48) NOT NULL,
  completed_hlc VARCHAR(48) NULL,
  deleted_hlc VARCHAR(48) NULL,
  updated_hlc VARCHAR(48) NOT NULL,
  updated_by CHAR(36) NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY todos_active_idx (user_id, deleted_at, completed_at, due_at),
  KEY todos_trash_idx (user_id, deleted_at),
  CONSTRAINT todos_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT todos_type_fk FOREIGN KEY (user_id, type_id) REFERENCES types (user_id, id),
  CONSTRAINT todos_priority_chk CHECK (priority BETWEEN 1 AND 4)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE settings (
  user_id CHAR(36) NOT NULL,
  `key` VARCHAR(64) NOT NULL,
  `value` VARCHAR(1024) NOT NULL,
  updated_at BIGINT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  content_hlc VARCHAR(48) NOT NULL,
  updated_hlc VARCHAR(48) NOT NULL,
  updated_by CHAR(36) NOT NULL,
  PRIMARY KEY (user_id, `key`),
  CONSTRAINT settings_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 每用户同步游标：push 事务内 FOR UPDATE，保证 seq 顺序 == 提交顺序
CREATE TABLE user_sync_state (
  user_id CHAR(36) PRIMARY KEY,
  last_seq BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT user_sync_state_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE sync_changes (
  user_id CHAR(36) NOT NULL,
  seq BIGINT NOT NULL,
  entity VARCHAR(16) NOT NULL,
  entity_id VARCHAR(64) NOT NULL,
  op VARCHAR(16) NOT NULL,
  revision BIGINT NOT NULL,
  payload JSON NOT NULL,
  device_id CHAR(36) NULL,
  changed_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, seq),
  CONSTRAINT sync_changes_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE sync_ops (
  user_id CHAR(36) NOT NULL,
  op_id CHAR(36) NOT NULL,
  applied_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, op_id),
  CONSTRAINT sync_ops_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
