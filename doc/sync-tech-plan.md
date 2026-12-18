# 小陈待办 · 多设备账户同步技术方案

> 版本：v0.5（草案，待评审）  
> 日期：2026-12-18  
> 对应 App：v0.7.0  
> 范围：账户体系 + 多设备数据同步 + 实时更新；本文是设计基线

> **实施进度（2026-12-18）**：0.6.0 落地「同步 P0 本地基座」；0.7.0 落地「同步 P1」——登录 / 注册、账户库、SecureStore 会话、SyncEngine（snapshot / push / pull、冲突重排、自动同步）、游客合并导入、服务端 purge。**未做**：WebSocket 实时、并发类型重名自动改名、全量重建清理旧行、真正双设备 e2e。详见根 README 的「同步 P0 / P1」小节。

**版本变更**

- **v0.2**：后端从 Supabase 改为国内服务器自建；登录从邮箱 OTP 改为账户名 + 密码；删除改为字段级 tombstone + 7 天垃圾箱；补充「删除 vs 完成」合并语义。
- **v0.3**：后端确定为 **Java 21 + Spring Boot 3 + MySQL 8**；补齐 MySQL 方言适配、seq 提交顺序、软删除唯一约束处理。
- **v0.4**：数据访问确定为 **MyBatis（原生 Mapper + XML）**；补充 CAS 影响行数、JSON 列、批量 change log、`FOR UPDATE` 等落地要点。
- **v0.5**：游客迁移改为**合并导入**，新账户与已有账户统一处理：先拉云端 → 类型按「同父同名」映射复用 → todo 不判重直接上传 → 一次性标记防重复。

---

## 0. 结论先行

采用 **local-first + 服务端权威变更日志** 的方案：

- **后端**：国内服务器自建，**Java 21 + Spring Boot 3 + MySQL 8 + WebSocket**，不用 Supabase / Firebase。
- **账户**：自建账户体系，账户名 + 密码；密码只存 Argon2id 哈希；JWT access token（15 分钟）+ 旋转 refresh token（30 天）。
- **本地**：每个账户一个独立 SQLite 数据库，离线可用、操作即时生效；所有写操作先落本地。
- **服务端**：MySQL 8；`sync_changes` 是唯一增量源，客户端按每用户递增 `seq` 游标拉取。
- **同步**：本地 outbox 推送 + 服务端 revision 乐观并发 + HLC 最后写入胜出 + 非重叠字段三方合并。
- **删除**：字段级 tombstone（`deleted_at`），进入「垃圾箱」保留 **7 天**，可恢复；7 天后硬删除。类型子树用 `delete_batch_id` 整批进出垃圾箱。
- **删除 vs 完成**：删除只控制可见性，完成只写 `completed_at`，两者互不覆盖。删除优先展示、完成记录保留；从垃圾箱恢复后直接进入「已完成」。
- **实时**：App 前台 WebSocket 订阅；启动、回前台、网络恢复、本地写后立即补拉；后台尽力而为。
- **通知**：仍是设备本地 Notifee；同步后自动重排。**数据实时同步 ≠ 另一台离线设备的本地闹钟能被实时撤销**，强一致需要后续 FCM / 服务端通知。
- **多账户**：v1 单设备只允许一个活跃账户；切换账户时取消旧账户通知、打开对应数据库。

### 已确认决策（2026-12-09）

1. 后端部署在**国内服务器**。
2. 登录采用**账户名 + 密码**，账户数据入库。
3. 删除进**垃圾箱保留 7 天**；删除与完成互不覆盖，删除优先、完成保留。
4. 游客数据**合并导入**：新账户与已有账户统一处理（见 4.5）。

### 仍待确认

1. 是否需要邮箱/手机号用于找回密码（v1 可先不做自助重置）。
2. v1 是否接受跨设备通知的最终一致（不做 FCM）。

---

## 1. 目标与非目标

### 1.1 目标

- 数据按账户隔离保存，登录后任何设备看到同一份数据。
- 本地操作即时生效，不等待网络；联网后自动推送。
- 多设备在线时，修改在秒级内出现在其他设备（前台）。
- 离线修改可恢复同步；删除、完成、恢复、类型调整都能跨设备传播。
- **删除与完成互不覆盖**：删除优先展示、完成记录保留，结果与设备在线/离线顺序无关。
- 删除的待办进入垃圾箱，**7 天内可恢复**，恢复后状态（含完成状态）保持。
- 冲突不阻塞使用、不丢关键数据、结果确定可解释。
- 保留现有游客/本地数据，不因上线账户体系丢数据。
- 通知在同步后正确重排；权限、精确闹钟、汇总时间继续可用。
- 服务端按账户隔离，任何账户无法读写他人数据。

### 1.2 非目标（v1 不做）

- 共享清单 / 多人协作 / 成员权限。
- Web 端、iOS 端同步（协议可复用，但本期只做 Android）。
- 附件、图片、富文本。
- 端到端加密（E2EE）。
- 服务端推送通知 / FCM 唤醒（作为 Phase 2 可选项）。
- 多账户同时在线、同时收通知。
- 完整的 CRDT 富文本合并。
- 短信/邮件自助找回密码（v1 先不做）。

### 1.3 验收标准

- 设备 A 新建/编辑后，设备 B 前台 2 秒内看到（网络正常）。
- 设备 A 离线修改，恢复网络后自动同步，不需要手动点保存。
- 同一 todo 在两台设备同时改不同字段，两个字段都保留。
- 同时改同一字段，结果按 HLC 确定，不出现半条记录或 SQLite 损坏。
- A 删除、B 完成同一 todo：两端列表都不显示，垃圾箱显示「已完成」，恢复后进「已完成」。
- 删除/恢复/类型删除/类型恢复在另一端可复现。
- 垃圾箱只保留 7 天，过期自动清理；恢复后通知重新排程。
- 退出登录后，另一账户无法看到上一账户缓存数据。
- 设备 B 同步到「todo 已完成」后，本地到期通知被取消（B 在线/回前台后）。
- 已有本机数据首次登录新账户时可导入，且不重复出现预置类型。

---

## 2. 现状评估

### 2.1 当前实现（v0.5.1）

| 模块 | 现状 | 对同步的影响 |
|---|---|---|
| 数据库 | SQLite + Drizzle，schema v1，单文件 `xiaochen-todo.db` | 需要按账户切库 / 增加同步字段 |
| 主键 | `newId()`，`expo-crypto.randomUUID()` | 可直接用于多设备创建，避免 ID 冲突 |
| 预置类型 | 固定 ID：`preset-company`、`preset-self`、`preset-reading`、`preset-fitness` | 跨账户会重复；服务端必须用 `(user_id, id)` 复合主键 |
| 时间 | `created_at` / `updated_at` 为毫秒整数 | 需要新增 HLC / revision / server 时间 |
| 删除 | 硬删除；删除前取快照，撤销时 `INSERT OR REPLACE` | 多设备无法感知删除；需改软删除 + 7 天垃圾箱 |
| 类型删除 | 删除子树 + 子树下所有 todo，快照恢复 | 要改成 batch 软删除 + 批量恢复 |
| 设置 | `settings(key,value)`，无时间/版本 | 需区分账户级设置与设备级设置 |
| 通知 | Notifee 本地触发；`due:<todoId>` / `summary:<日期>` | 多账户要加账户维度；同步后要重排 |
| 数据刷新 | `useDataVersion.bump()` 驱动页面和通知 reconcile | 同步应用远端变更后统一 bump 即可 |
| 账户 | 无 | 需要新增账户体系（注册/登录/JWT）、账户态、切换、迁移 |
| 网络 | 无网络层 | 需要 HTTP/WS 客户端、NetInfo、重试 |

### 2.2 当前数据模型

```
types(id, parent_id, name, icon, sort_order, created_at, updated_at)
todos(id, name, type_id, priority, due_at, detail, completed_at, created_at, updated_at)
settings(key, value)
```

约束：

- `todos.type_id` 外键到 types，`types.parent_id` 自引用、级联删除。
- 同一父层级下类型名唯一（`COALESCE(parent_id,'') + name`）。
- 当前没有 `deleted_at`，没有版本号，没有服务端 ID。

这些在下一步都会改，但**用户可见的 UI 和数据字段基本不变**。

---

## 3. 总体架构

```
┌──────────────────────── Android App（每个账户一个 DB） ────────────────────────┐
│  UI / Zustand / Expo Router                                                  │
│        │ 本地读写（立即生效）                                                 │
│  Repository / MutationService                                                │
│        ├── SQLite（types/todos/settings + sync_meta/outbox/shadow）          │
│        └── useDataVersion.bump() ──► 通知 reconcile                         │
│                                                                              │
│  SyncEngine（单飞、串行、可重试）                                              │
│    ├── push：outbox → POST /sync/push                                        │
│    ├── pull：GET /sync/changes?after_seq= → 本地事务                          │
│    └── WebSocket：收到「有变更」信号 → debounce pull                          │
└───────────────────────────────┬──────────────────────────────────────────────┘
                                │ HTTPS / WSS
┌───────────────────────────────▼──────────────────────────────────────────────┐
│ 自建后端（Spring Boot 3）                                                     │
│  Auth（账户名 + 密码，JWT + refresh token）                                   │
│  MySQL 8（应用层按 user_id 隔离）                                             │
│    users / devices / types / todos / settings / sync_changes / sync_ops      │
│  WebSocket（只推「有新变更」信号）                                             │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 组件职责

| 组件 | 职责 |
|---|---|
| AccountManager | 登录态、当前账户、切库、游客数据迁移、登出清理 |
| Local DB | 账户数据 + 同步元数据；所有写操作在本地事务中完成 |
| MutationService | 业务写 + 写 outbox + 生成 HLC；统一入口 |
| SyncEngine | push / pull / 冲突处理 / 游标 / 重试；同一账户单飞 |
| WsClient | 订阅变更、重连、断线补拉；只接收「有变化」信号，不直接信 payload |
| NotificationBridge | 同步/本地写后 `reconcileNotifications()`；账户切换时取消旧通知 |

### 3.2 关键原则

1. **本地永远是第一写入点**，UI 不等待服务端。
2. **服务端是冲突和顺序的最终裁判**，但不阻塞本地编辑。
3. **所有远端变化都走 change log**，不用 `updated_at` 猜增量。
4. **所有写操作可重放、幂等**；重试不会产生重复数据。
5. **账户隔离发生在数据库文件层**，不只靠查询条件。

---

## 4. 账户、设备与数据隔离

### 4.1 账户与登录方式

**注册**：账户名（3–24 字符，唯一，大小写不敏感）+ 密码（8–64 字符）+ 可选邮箱（用于后续找回）。
**登录**：账户名 + 密码，Spring Security 校验哈希。
**会话**：JWT access token（15 分钟，jjwt 签发）+ refresh token（30 天，每次刷新旋转，服务端只存 SHA-256）。
**存储**：token 存 `expo-secure-store`；密码永不落本地、永不打印。
**风控**：单账户连续失败 5 次锁定 15 分钟；按 IP + 账户双维度限流（Bucket4j）；注册限流。

服务端账户表（MySQL 8）：

```sql
create table users (
  id char(36) primary key,
  username varchar(64) not null,
  username_lower varchar(64) not null,
  password_hash varchar(255) not null,
  email varchar(255) null,
  email_lower varchar(255) null,
  status varchar(16) not null default 'active',
  created_at bigint not null,
  updated_at bigint not null,
  last_login_at bigint null,
  password_changed_at bigint null,
  unique key users_username_uq (username_lower),
  unique key users_email_uq (email_lower)
) engine=InnoDB default charset=utf8mb4;

create table refresh_tokens (
  id char(36) primary key,
  user_id char(36) not null,
  token_hash char(64) not null,
  device_id char(36) null,
  expires_at bigint not null,
  revoked_at bigint null,
  created_at bigint not null,
  key refresh_tokens_user_idx (user_id),
  key refresh_tokens_hash_idx (token_hash)
) engine=InnoDB default charset=utf8mb4;
```

说明：

- `email_lower` 可空；MySQL 唯一索引允许多个 NULL，正好满足「邮箱可选且唯一」。
- 时间统一用 `bigint` 存 epoch 毫秒，与客户端协议一致，避免时区问题。

**密码存储**

- `BCryptPasswordEncoder`（cost 12）即可；要用 Argon2id 需额外引入 BouncyCastle，收益有限。
- 只存哈希 + salt，不存明文、不做可逆加密。
- 改密码后吊销该账户全部 refresh token（当前设备可重新登录）。
- v1 不做自助找回密码；需要时由管理员重置，或后续接邮箱验证码。

**为什么本地不存密码**：只存 token；token 泄露可吊销，密码泄露不可逆。

### 4.2 每账户一个 SQLite 数据库

- 游客库：`xiaochen-todo-local.db`（沿用现有 `xiaochen-todo.db` 改名/迁移）。
- 账户库：`xiaochen-todo-<user_id>.db`。
- 当前 `getSqlite()` 单例改为 `openAccountDatabase(accountId)`；切换账户时关闭旧连接、清空 Drizzle 实例、重置 stores。
- 数据库内不重复存 `user_id`（文件即隔离），只在 `sync_meta` 记录 `account_id` 做校验。

这样：

- 不需要给所有现有查询加 `where user_id = ?`，迁移风险小。
- 登出/切换时直接关闭文件，天然隔离。
- 两个账户的同名预置类型不会互相覆盖。

### 4.3 设备

- 首次启动生成 `device_id` UUID，存 SecureStore。
- 登录后向 `devices` 表注册/更新：设备名、平台、App 版本、最后在线时间。
- outbox 每条操作带 `device_id`，用于：
  - 忽略自己产生的 WebSocket 回推；
  - 设备列表；
  - 冲突排查和审计。
- v1 不做“远程踢下线”，只做设备列表展示。

### 4.4 账户状态

```
未登录（游客库）
   │ 登录/注册
   ▼
当前账户（账户库）
   │ 切换账户
   ▼
另一个账户库（旧库保留；旧通知取消）
   │ 退出登录
   ▼
游客库 / 登录页（账户库按策略删除或保留）
```

v1 建议：

- 只允许一个活跃账户；切走时取消旧账户所有本地通知。
- 账户库保留在本机（便于快速切回），但退出登录时提供“同时删除本机缓存”选项；涉及隐私，默认删除更安全。
- 游客模式保留；用户可以先本地用，再登录。

### 4.5 游客数据合并导入

新账户和已有账户**用同一套合并逻辑**，不再区分「仅用云端」：

**触发**

- 登录成功并完成首次 pull 后，若游客库有数据（非垃圾箱待办 > 0，或存在非预置类型），且该账户尚未导入过：
  - 弹窗：「检测到本机有 N 条待办、M 个类型，是否合并到当前账户？」
  - 主按钮「合并导入」，次按钮「暂不」。
- 导入成功后在游客库 settings 写 `guest_import_done:<userId>` 和 `guest_import_at:<userId>`（按账户区分，避免切换账户后串用标记）；退出再登录不重复提示。若游客库之后又产生新数据（`updated_at > guest_import_at:<userId>`），下次登录再提示一次「检测到 N 条新的本机待办」。
- 「我的 → 设置」保留「导入本机游客数据」入口，可手动重试；游客库始终保留，不自动删除。

**顺序：先拉云端 → 再合并 → 再 push**

1. 登录 → 打开账户库 → pull（或 snapshot）云端最新数据，建立云端 id / (父, 名) 索引。
2. 读取游客库：`deleted_at IS NULL` 的类型 + 待完成/已完成 todo。**游客垃圾箱不导入**（留在游客库）。
3. **类型**按树顺序（父先子后）映射：
   - 云端存在「同父、同名」的 live 类型 → **复用**，`guestTypeId → cloudTypeId`；
   - 不存在，且 guest 的 id 在云端未占用 → 用原 id 新建；
   - id 已被占用（例如云端把 `preset-company` 改名成「工作」）→ 用新 UUID 新建；
   - 新类型的 `sortOrder` 取该父级当前最大值 + 1（追加到末尾）。
4. **todo** 逐条导入：
   - `typeId` 用第 3 步的映射替换；
   - `id` 用游客原 UUID；若云端已存在（上次导入中断）→ 跳过；
   - `name / priority / dueAt / detail / completedAt / createdAt` 原样保留；
   - `baseRevision = 0`，生成新的 `contentHlc`，已完成的生成 `completedHlc`。
5. 通过现有 outbox 批量 push（≤50 条/批）；全部成功后写导入完成标记。
6. 再 pull 一次，提示「已合并导入 X 条待办、Y 个类型」。

**「重复」怎么处理**

| 情况 | 处理 |
|---|---|
| 同父同名类型 | **不重复建**，复用云端已有（唯一索引也不允许重复） |
| 同名但父不同的类型 | 各自保留（本来就是两个类型） |
| todo 内容重复（同名/同类型/同时间） | **允许重复**：UUID 不同就是两条，不做内容判重 |
| 相同 UUID 的 todo | 视为已导入，跳过 |
| 重试 / 再次登录 | `op_id` 幂等 + 完成标记，不会重复导入 |
| 游客垃圾箱 | v1 不导入，留在游客库 |
| 游客设置 | 不导入，账户设置以云端为准（提醒开关、汇总时间、排序） |

**为什么不用新接口**

- 合并导入就是普通的「新建」：`baseRevision=0`、新 UUID、新 HLC，走现有 `/sync/push` 即可。
- 云端已有行不修改；类型先在客户端查后建；并发撞名时服务端返回 `name_conflict` → 刷新映射、复用已有类型后重试。
- 中断可恢复：outbox 持久化，重跑时按 id / 名称去重。

**边界**

- 游客类型树有、云端没有 → 整棵子树按原结构建出来；父类型复用/新建后子类型映射到它的新 id。
- 云端类型被改名（如「公司」→「工作」）→ 游客「公司」会作为新类型导入（因为 id 被占用用新 UUID），游客 todo 仍挂在「公司」下。
- 云端没有预置类型（被用户删了）→ 游客的预置类型会重新建出来；符合「合并」预期。
- 导入中途退出 → 已 push 的已生效；下次进入重新提示，按 id/名称去重后继续。

### 4.6 服务端预置类型

- 新账户由服务端在注册事务里初始化：4 个预置类型 + 默认设置。
- 新设备登录不再本地 `seedDatabase`，先拉取远端数据。
- 游客库仍由本地 `seedDatabase` 初始化。
- 预置 ID 继续使用 `preset-*`，服务端用复合主键 `(user_id, id)`，跨账户不冲突。

---

## 5. 数据模型

### 5.1 服务端表

> MySQL 8.0.36+ / 8.4 LTS，InnoDB，`utf8mb4`；业务表都带 `user_id`，主键 `(user_id, id)`；时间统一 `bigint` epoch 毫秒。

```sql
-- 账户（见 4.1）
create table users (...);

-- 设备
create table devices (
  id char(36) primary key,
  user_id char(36) not null,
  name varchar(64) not null,
  platform varchar(16) not null default 'android',
  app_version varchar(32) null,
  last_seen_at bigint null,
  created_at bigint not null,
  revoked_at bigint null,
  key devices_user_idx (user_id)
) engine=InnoDB default charset=utf8mb4;

-- 类型
create table types (
  user_id char(36) not null,
  id varchar(64) not null,
  parent_id varchar(64) null,
  parent_key varchar(64) generated always as (coalesce(parent_id, '')) stored,
  name varchar(100) not null,
  icon varchar(64) not null,
  sort_order bigint not null,
  created_at bigint not null,
  updated_at bigint not null,
  deleted_at bigint null,
  delete_batch_id char(36) null,
  revision bigint not null default 0,
  content_hlc varchar(48) not null,
  deleted_hlc varchar(48) null,
  updated_hlc varchar(48) not null,
  updated_by char(36) not null,
  primary key (user_id, id),
  unique key types_parent_name_uq (user_id, parent_key, name),
  key types_parent_sort_idx (user_id, parent_key, sort_order),
  key types_trash_idx (user_id, deleted_at),
  constraint types_parent_fk foreign key (user_id, parent_id)
    references types (user_id, id)
) engine=InnoDB default charset=utf8mb4;

-- 待办
create table todos (
  user_id char(36) not null,
  id varchar(64) not null,
  name varchar(200) not null,
  type_id varchar(64) not null,
  priority tinyint not null,
  due_at bigint null,
  detail varchar(2000) not null default '',
  completed_at bigint null,
  created_at bigint not null,
  updated_at bigint not null,
  deleted_at bigint null,
  delete_batch_id char(36) null,
  revision bigint not null default 0,
  content_hlc varchar(48) not null,      -- name/type/priority/due/detail
  completed_hlc varchar(48) null,        -- completed_at
  deleted_hlc varchar(48) null,          -- deleted_at
  updated_hlc varchar(48) not null,      -- max(三者)，排序/展示用
  updated_by char(36) not null,
  primary key (user_id, id),
  key todos_active_idx (user_id, deleted_at, completed_at, due_at),
  key todos_trash_idx (user_id, deleted_at),
  constraint todos_type_fk foreign key (user_id, type_id)
    references types (user_id, id)
) engine=InnoDB default charset=utf8mb4;

-- 账户级设置（设备级设置不同步）
create table settings (
  user_id char(36) not null,
  `key` varchar(64) not null,
  `value` varchar(1024) not null,
  updated_at bigint not null,
  revision bigint not null default 0,
  content_hlc varchar(48) not null,
  updated_hlc varchar(48) not null,
  updated_by char(36) not null,
  primary key (user_id, `key`)
) engine=InnoDB default charset=utf8mb4;

-- 每个用户的同步游标：push 事务里加行锁，保证 seq 顺序 = 提交顺序
create table user_sync_state (
  user_id char(36) primary key,
  last_seq bigint not null default 0
) engine=InnoDB default charset=utf8mb4;

-- 变更日志：客户端增量的唯一来源
create table sync_changes (
  user_id char(36) not null,
  seq bigint not null,
  entity varchar(16) not null,
  entity_id varchar(64) not null,
  op varchar(16) not null,               -- upsert | delete | restore | purge
  revision bigint not null,
  payload json not null,
  device_id char(36) null,
  changed_at bigint not null,
  primary key (user_id, seq)
) engine=InnoDB default charset=utf8mb4;

-- 幂等：同一个 op_id 只应用一次
create table sync_ops (
  user_id char(36) not null,
  op_id char(36) not null,
  applied_at bigint not null,
  primary key (user_id, op_id)
) engine=InnoDB default charset=utf8mb4;
```

说明：

- `seq` 是**每用户独立**的递增号，所以主键是 `(user_id, seq)`，不是全局自增。
- `types.parent_key` 是生成列，用来替代 PostgreSQL 的 `coalesce(parent_id,'')` 唯一索引。
- `sync_changes` 的主键 `(user_id, seq)` 就是拉取索引：`WHERE user_id=? AND seq>? ORDER BY seq LIMIT ?`。
- `payload` 用 `json` 列，MyBatis 里按 `String` 或 `JsonTypeHandler` 写入均可（MySQL 会把合法 JSON 字符串转成 `json`）。
- MySQL 没有部分索引；垃圾箱查询用 `(user_id, deleted_at)` 普通索引，活跃查询用 `(user_id, deleted_at, completed_at, due_at)`。

`payload` 存变更后的**完整行快照**；删除时也存整行（含 `completed_at`），但服务端只更新 tombstone 字段，见 7.2。

### 5.2 服务端鉴权与数据隔离

隔离由应用层保证（不依赖数据库 RLS）：

- 所有 HTTP / WebSocket 请求先过 Spring Security 的 JWT Filter，从 token 取 `user_id`，**绝不信任客户端传入的 user_id**。
- 所有 SQL 必须带 `user_id = $currentUser`；仓储层统一封装，禁止裸拼。
- WebSocket 按 `user_id` 分组，服务端校验订阅者身份。
- 数据库账号最小权限：应用账号只能 CRUD 业务表，不能 DDL。
- 越权用例进自动化测试：A 的 token 读写 B 的 id 必须 404。

### 5.3 本地数据库变更

新增列：

```sql
alter table types add column deleted_at integer;
alter table types add column delete_batch_id text;
alter table types add column revision integer not null default 0;
alter table types add column content_hlc text not null default '';
alter table types add column deleted_hlc text;
alter table types add column updated_hlc text not null default '';
alter table types add column updated_by text not null default '';

alter table todos add column deleted_at integer;
alter table todos add column delete_batch_id text;
alter table todos add column revision integer not null default 0;
alter table todos add column content_hlc text not null default '';
alter table todos add column completed_hlc text;
alter table todos add column deleted_hlc text;
alter table todos add column updated_hlc text not null default '';
alter table todos add column updated_by text not null default '';

alter table settings add column updated_at integer not null default 0;
alter table settings add column revision integer not null default 0;
alter table settings add column updated_hlc text not null default '';
alter table settings add column updated_by text not null default '';
```

新增同步表：

```sql
create table sync_meta (
  key text primary key,
  value text not null
);

create table sync_outbox (
  seq integer primary key autoincrement,   -- 入队顺序；push 按 seq 升序
  op_id text not null unique,              -- 服务端幂等键
  entity text not null,
  entity_id text not null,
  op text not null,
  base_revision integer not null,
  payload text not null,
  content_hlc text not null,
  completed_hlc text,
  deleted_hlc text,
  delete_batch_id text,
  created_at integer not null,
  attempts integer not null default 0,
  next_retry_at integer,
  last_error text
);

create table sync_shadow (
  entity text not null,
  entity_id text not null,
  revision integer not null,
  payload text not null,
  primary key (entity, entity_id)
);
```

`sync_meta` 记录：`account_id`、`device_id`、`last_seq`、`last_sync_at`、`last_error`、`full_resync_required`、`seeded`。

### 5.4 删除、完成与垃圾箱

**核心原则：删除控制可见性，完成控制状态，两者是独立字段。**

| 字段 | 语义 | 谁写 |
|---|---|---|
| `deleted_at` | 是否在垃圾箱 | 删除 / 恢复 / 过期清理 |
| `delete_batch_id` | 同一次删除的范围（类型子树） | 删除类型子树 |
| `completed_at` | 是否完成 | 完成 / 取消完成 |
| `content_hlc` | 内容字段（名称/类型/优先级/截止/详情）版本 | 编辑内容 |
| `completed_hlc` | 完成状态版本 | 完成 / 取消完成 |
| `deleted_hlc` | 删除状态版本 | 删除 / 恢复 |
| `updated_hlc` | 三者最大值，排序/展示用 | 每次写 |

**删除 todo**

1. 只写 `deleted_at = now`、新 HLC；**不整行覆盖**。
2. 写 outbox `op = delete`，payload 为整行快照（含 `completed_at`）。
3. 本地列表立即消失、垃圾箱出现；取消该 todo 的到期通知。

**完成 todo**

1. 只写 `completed_at`、`updated_at`、新 HLC。
2. 即使已在垃圾箱也允许写入，保留「删除前完成」的事实。
3. 写 outbox `op = upsert`。

**恢复 todo**

1. `deleted_at = null`，保留 `completed_at`；HLC 更新。
2. `completed_at` 非空 → 回「已完成」；否则回「待完成」。
3. 若有未来 due 且未完成 → 重新排程通知。

**过期清理**

- 每天 03:00（服务端时区）清理 7 天前的数据：先查出待删行 → 写 `op = purge`（含最后快照）→ 再删除行（先 todos 后 types，满足外键），全程在**同一事务**内。
- 客户端本地也按 7 天清理；下次同步以服务端为准。
- `sync_changes` 保留 **30 天**，比垃圾箱长，离线 8–30 天的设备仍能拉到 delete/purge。

**删除 vs 完成：两台设备的最终结果**

| A | B | 最终状态 | 用户看到 |
|---|---|---|---|
| 删除（离线） | 完成（在线） | `deleted_at` + `completed_at` | 两端列表都不显示；垃圾箱显示「已完成」；恢复后进已完成 |
| 完成（离线） | 删除（在线） | 同上 | 同上，与到达顺序无关 |
| 删除 | 编辑 | 删除优先，编辑内容保留 | 垃圾箱恢复后是编辑后的内容 |
| 删除 | 删除 | 幂等，保留最早 `deleted_at` | 垃圾箱一条 |
| 恢复 | 删除 | 按 HLC，后发生效 | — |
| 完成 | 取消完成 | 按 HLC，最后一次生效 | — |

**为什么删除优先、完成保留**

- 完成优先会复活用户明确删掉的内容，通常更难接受。
- 单状态 LWW 让结果依赖「谁先到服务器」，离线删除很容易被在线完成覆盖，不可解释。
- 字段分离后两个操作都幂等、可合并，最终状态与到达顺序无关。

**MySQL 唯一索引与软删除**

MySQL 没有「部分唯一索引」，垃圾箱里的类型仍占用 `(user_id, parent_key, name)`。处理方式：

- 删除时把 `name` 改写为 `原名 + '␟' + id`（`` 分隔符；注册/改名校验禁止控制字符）。
- 恢复时改回原名；若原名已被占用 → 加「已恢复」后缀。
- 这样同名类型删除后可立即新建，且不会出现重复。

**类型子树删除**

- 一个事务内给子树 types + 其 todos 打同一 `delete_batch_id`、`deleted_at = now`。
- 垃圾箱显示为一条「类型：自我提升（含 12 条待办）」，整批恢复。
- 恢复时父类型不存在 → 挂根；同名冲突 → 沿用「已恢复」后缀。
- 子树的 7 天从最晚 `deleted_at` 算；清理时整批一起删。

### 5.5 垃圾箱（Trash）

**入口**：「我的」页 →「垃圾箱（N）」；设置页也放一条。

**列表**

- 按 `deleted_at` 倒序；类型子树折叠成一条 batch。
- 每项显示：名称、原类型、完成状态、删除时间、「剩余 X 天」。
- 空态：「垃圾箱是空的」「删除的待办会保留 7 天」。

**操作**

- 恢复单条 / 恢复整批；恢复后回到原列表（已完成/待完成）。
- 立即永久删除（二次确认）。
- 不支持在垃圾箱内编辑；需要编辑先恢复。

**提醒**

- 到期前 1 天在垃圾箱入口显示「有 N 条将在明天清除」。
- 不做通知推送，避免打扰。

**边界**

- 类型被删后其 todo 也在同一 batch；恢复整批才一致。
- 若类型在垃圾箱期间被另一设备恢复，单条 todo 恢复时若 `type_id` 不存在 → 拒绝并提示先恢复类型。
- 垃圾箱不参与搜索、筛选、日历、通知。

### 5.6 设置的作用域

| key | 作用域 | 是否同步 |
|---|---|---|
| `reminders_enabled` | 账户 | 是 |
| `daily_summary_time` | 账户 | 是 |
| `sort_mode` | 账户 | 是 |
| `notification_prompted` | 设备 | 否 |
| `seeded` | 本地 | 否 |
| 筛选、搜索、高亮 | 内存 | 否 |

服务端不存在 `notification_prompted`、`seeded`；新设备首次登录仍会重新申请通知权限。

---

## 6. 同步协议

### 6.1 本地写路径

所有写操作统一走：

```ts
await withLocalMutation(async (tx) => {
  // 1. 业务写入（insert/update/soft delete）
  // 2. 生成 HLC、更新 updated_at/updated_by
  // 3. 写 sync_outbox（payload = 完整行）
  // 4. 更新本地 revision（仍是上次服务端 revision）
});
useDataVersion.getState().bump();
```

- 删除只写 `deleted_at` / `delete_batch_id`，不整行覆盖，避免冲掉其他设备并发写入的 `completed_at`。
- UI 成功与否只看 SQLite 事务，不等服务端。
- `useDataVersion` 继续承担页面刷新和通知重排。
- 通知重排不依赖网络；同步完成后再触发一次。

### 6.2 Push

- 同一账户一个 SyncEngine，单飞；所有入口合并为一次 `sync()`。
- 从 `sync_outbox` 按 `seq` 升序取最多 50 条（保证「先建类型后建待办」「先删待办后删类型」等顺序）。
- 客户端永久删除 / 过期清理会写 `op = purge`（含最后快照）；服务端已支持：校验 baseRevision → 先 todos 后 types、叶子类型在前删除 → 写 purge change log（仍有子类型 / 待办时返回 `has_children` / `has_todos`）。
- 调 `POST /sync/push`（body：`{ device_id, ops[] }`）；每批一个事务。
- 结果：
  - `applied`：更新本地 revision / server 时间，删除 outbox，更新 shadow。
  - `conflict`：拿到服务端当前行，做三方合并，生成新 op（新 base），再次提交；最多 3 次。
  - `name_conflict` / `invalid_parent`：按业务错误处理，给出 rename 或回退根类型。
  - 网络/5xx：指数退避（1s、2s、4s…最长 5min），保留 outbox。
- 服务端 `sync_ops` 按 `(user_id, op_id)` 去重，重试安全。

### 6.3 Pull

- 用本地 `last_seq` 调 `GET /sync/changes?after_seq=<seq>&limit=200`。
- 返回 `changes[] + next_seq + has_more`；客户端逐条在本地事务中应用：
  - 无本地 pending → 直接 upsert / delete / restore / purge。
  - 有本地 pending → 不覆盖，标记冲突，进入 merge；待 push 完成后再拉一次。
- 来自本机 `device_id` 的变更也照常应用（服务端合并后的最终行），保证 revision 与合并字段一致。
- 更新 `sync_shadow`、`last_seq`；整个批次结束后只 bump 一次、通知 reconcile 一次。
- 若服务端返回 `full_resync_required`（游标超出 30 天日志保留期）→ 全量重建。

### 6.4 WebSocket

- 登录后连接 `wss://<host>/ws?token=<access_token>`；服务端按 `user_id` 分组。
- 服务端只推「有新变更」信号（带最新 `seq`），**不推整行**；客户端 debounce 150ms 后 pull，保证顺序和游标一致。
- 连接状态：
  - `open` → 立即 pull 一次。
  - `close` / `error` → 指数退避重连；连续失败降级为前台 30s 轮询。
- 网络恢复、App 回前台、手动点击、push 成功后都触发一次 pull。
- Android 后台 WebSocket 可能被挂起；实时性只在 App 存活/前台时保证。周期后台任务仅做补同步。

### 6.5 全量重建

触发条件：

- 本地游标早于 `sync_changes` 保留期（30 天）。
- 检测到 shadow 与本地 revision 不一致且无法修复。
- 用户手动「修复同步」。

流程：

1. 先尝试推完所有 pending（冲突先合并或放弃）。
2. `GET /sync/snapshot` 分页返回所有 live + tombstone 行及快照 `seq`。
3. 本地事务替换非 pending 行；本地存在但远端不存在且非 pending 的行删除。
4. 写入快照 `seq`，再拉快照之后的增量。

### 6.6 接口草案

```http
POST /sync/push
Authorization: Bearer <access_token>
{
  "device_id": "uuid",
  "ops": [{
    "op_id": "uuid",
    "entity": "type" | "todo" | "setting",
    "entity_id": "string",
    "op": "upsert" | "delete" | "restore",
    "base_revision": 5,
    "content_hlc": "0000018f0c9e2a10-0001-ab12cd34",
    "completed_hlc": "0000018f0c9e2a11-0001-ab12cd34",   // 可空
    "deleted_hlc": "0000018f0c9e2a12-0001-ab12cd34",     // 可空
    "payload": { ...完整行... },
    "delete_batch_id": "uuid?"
  }]
}

200 OK
{
  "results": [{
    "op_id": "uuid",
    "status": "applied" | "conflict" | "error",
    "revision": 6,
    "current": { ...服务端当前行... },
    "code": "name_conflict" | "invalid_parent" | "invalid_payload"
  }],
  "latest_seq": 10231
}
```

```http
GET /sync/changes?after_seq=10200&limit=200
=> { "changes": [...], "next_seq": 10231, "has_more": false, "full_resync_required": false }

GET /sync/snapshot?cursor=0&limit=500
=> { "rows": [...], "next_cursor": 500, "done": false, "snapshot_seq": 10231 }
```

服务端 `POST /sync/push` 内部：

1. 从 JWT 取 `user_id`；校验 `device_id` 属于该用户。
2. `SELECT last_seq FROM user_sync_state WHERE user_id = ? FOR UPDATE`：行锁持有到事务提交，保证**同一用户的 seq 顺序 == 提交顺序**，避免「小 seq 晚提交」导致客户端漏拉。
3. 对每条 op：
   - `sync_ops` 插入 `(user_id, op_id)`；主键冲突说明重复，直接返回已应用结果。
   - 查当前行；若 `current.revision != base_revision` → 返回 `conflict` + current。
   - 校验 parent 不自环、type 属于同一用户、name 不冲突（软删除的类型名已改写，不参与冲突）。
   - 逐字段比较：若某字段的 HLC <= 服务端对应字段 HLC → 该字段忽略，避免旧写入覆盖新写入；内容、完成、删除三者互不干扰。
   - `delete` 只写 `deleted_at` / `delete_batch_id`，并把 `name` 改写为「原名 + 分隔符 + id」；`upsert` 不主动清空 `deleted_at`；只有 `restore` 清空并还原 `name`。
   - 更新行：`revision = current.revision + 1`、`updated_hlc`、`updated_by`。
   - 用 `user_sync_state` 分配的 seq 写 `sync_changes` 完整快照。
4. `UPDATE user_sync_state SET last_seq = ? WHERE user_id = ?`；提交。
5. 返回结果和最新 seq。

所有操作在一个 MySQL 事务（InnoDB）中；要么整批成功，要么整批回滚，避免部分应用。

---

## 7. 冲突处理

### 7.1 时钟

新增 **HLC（Hybrid Logical Clock）**，格式固定、可直接字符串排序：

```
0000018f0c9e2a10-0001-<device_id前8位>
（physical_ms 16位十进制 - counter 4位 - device 短 id）
```

- 每次写：`max(now_ms, last_physical) + counter`；同毫秒递增 counter。
- 跨设备比较按字符串；相同 HLC 用 device_id 兜底。
- `updated_at` 仍保留真实墙钟，用于展示和通知；合并只看 HLC。
- 为什么不只用设备时间：手机时钟可能被手动调整；HLC 至少保证因果顺序和稳定 tie-break。

### 7.2 三方合并

每个实体在本地 `sync_shadow` 保存「最后一次看到的服务端版本」。冲突时：

```
base   = shadow.payload
local  = 当前本地行
remote = push/sync 返回的服务端当前行
```

字段规则：

| 场景 | 处理 |
|---|---|
| 只有 local 改了字段 | 保留 local |
| 只有 remote 改了字段 | 采用 remote |
| 两边都改成相同值 | 采用该值 |
| 两边改成不同值 | 比较该字段 HLC，较大者胜出 |
| **local 删除、remote 完成** | 两者都保留：`deleted_at` 与 `completed_at` 同时落库；列表隐藏，垃圾箱显示「已完成」 |
| **local 完成、remote 删除** | 同上，与到达顺序无关 |
| local 删除、remote 编辑 | 删除优先；编辑内容保留在 tombstone，恢复后可见 |
| local 编辑、remote 删除 | 删除优先；提示「该待办已在其他设备删除」，编辑内容保留 |
| local 删除、remote 恢复 | 比较 HLC：恢复更晚则恢复，删除更晚则仍删除 |
| local 恢复、remote 删除 | 同上 |
| 类型 parent 冲突 | HLC 胜出后校验不成环；成环则回退到根类型并提示 |
| 排序冲突 | 整个 siblings 排序作为一次操作，HLC 胜出；不做逐项合并 |
| 类型重名 | 服务端返回 `name_conflict`；客户端加后缀或提示用户改名 |

**关键实现**：删除 op 的 payload 是整行快照，但服务端**只更新** `deleted_at` / `delete_batch_id` / `revision` / `updated_hlc`，其余字段保持服务端当前值。这样另一台设备并发写入的 `completed_at`、`name`、`detail` 不会被旧快照冲掉。

**字段级 HLC**：`todos` 用 `content_hlc`（name/detail/priority/due/type）、`completed_hlc`（completed_at）、`deleted_hlc`（deleted_at）三个独立时间戳。合并时只比较对应字段的 HLC：删除与完成各用各的，永远不会互相判负；`updated_hlc` 只是三者最大值，用于排序和展示。

### 7.3 为什么不用纯 CRDT

- 当前业务是个人 todo：LWW + 三方合并已经足够，复杂度远低于 CRDT。
- 类型树/排序用 CRDT 收益有限，反而增加实现和调试成本。
- 如果后续做共享清单/多人协作，再评估 Yjs/Automerge 或字段级 CRDT。

### 7.4 冲突 UX

- 默认不弹窗、不阻塞；同步完成后如发生覆盖，Snackbar 提示“已合并其他设备的修改”。
- 同一字段被覆盖不生成副本；如果后续需要“绝不丢内容”，可对 `detail/name` 生成一条“冲突副本”待办。
- `sync_conflicts` 可选记录最近冲突，用于排查；v1 只写日志。

---

## 8. 实时、后台与网络

### 8.1 触发时机

- App 启动、登录、切换账户。
- 回到前台（AppState active）。
- 网络从离线变在线（NetInfo）。
- WebSocket 收到变更信号（debounce 150ms）。
- 本地写成功后 100ms（合并批量）。
- push 成功后。
- 手动“立即同步”。
- 后台周期任务（可选，15 分钟级）。

### 8.2 客户端状态机

```
idle → syncing → idle
         │
         ├── offline（保留 outbox，等待网络）
         ├── error（指数退避，展示“同步失败”）
         └── conflict（合并后重试，最多 3 次）
```

状态对外暴露：

- `lastSyncedAt`
- `pendingCount`
- `syncing`
- `offline`
- `errorMessage`

UI 建议在「我的」页显示“已同步 / 同步中 / 离线 / N 条待上传”，不打扰主流程。

### 8.3 后台限制

- Android 后台 WebSocket 不可靠；自建 WebSocket 也只能保证 App 活跃/前台时实时。
- 如需“另一台设备完成 todo，本机立刻取消闹钟”，必须：
  - FCM 数据推送唤醒 App，或
  - 改由服务端统一发通知。
- v1 接受“回前台补同步”的最终一致性；后台周期任务只作为兜底。

---

## 9. 通知与多设备

### 9.1 现状

- Notifee 本地触发；到期提醒 `due:<todoId>`，汇总 `summary:<yyyy-MM-dd>`。
- 无服务端推送；通知完全依赖本机数据库和排程。

### 9.2 同步后的行为

- 每次 pull/本地写后 bump 数据版本，现有 `NotificationBootstrap` 会 `reconcileNotifications()`。
- 完成/删除/改 due 后，下一轮 reconcile 取消或重排。
- 账户级设置 `reminders_enabled` / `daily_summary_time` 同步后重排。
- 从垃圾箱恢复后：未完成且有未来 due → 重新排程；已完成 → 不排。
- 设备级通知权限/精确闹钟状态不同步；换设备需重新授权。

### 9.3 多账户

- v1 只有活跃账户排通知。
- 切换账户：先 `cancelAllReminders()`，再打开新账户库、同步、重排。
- 通知 ID/data 增加账户维度：
  - ID：`acct:<userId>:due:<todoId>`
  - data：`{ kind:'due', accountId, todoId }` / `{ kind:'summary', accountId }`
- 点击旧账户通知时，如果当前不是该账户：
  - 先切换账户，再进入详情；或提示“该通知属于另一个账户”。
  - 推荐自动切换，体验更顺。

### 9.4 已知一致性缺口

| 场景 | v1 行为 |
|---|---|
| A 完成 todo，B 离线且 App 未运行 | B 的本地闹钟仍可能触发，直到 B 下次同步 |
| A 删除 todo，B 有已排程通知 | 同上 |
| B 的时区/系统时间变化 | 本地重排；HLC 不受影响 |
| 多账户 | 旧账户通知已取消，但通知栏残留点击走账户校验 |

**强一致方案（Phase 2）**：服务端保存设备 FCM token，数据变更后推送 data-only 消息唤醒 App 补同步；或服务端统一发提醒，本地只做展示。后者改动更大，需重新设计 P4 通知链路。

### 9.5 每日汇总

- 账户级时间，按设备本地时区排 14 天。
- 同步后重排；设备 A 修改时间，设备 B 下次同步后生效。
- 汇总内容仍泛化，不依赖服务端实时统计。

---

## 10. 后端与部署（Java / Spring / MySQL / MyBatis）

### 10.1 结论：可行

Spring Boot + MyBatis + MySQL + WebSocket 完全能承载这套同步协议。真正需要改的是**数据库方言**和**并发/索引细节**，同步协议本身不变。

### 10.2 技术选型

| 层 | 选择 | 说明 |
|---|---|---|
| JDK | Java 21 LTS | Spring Boot 3.3+ 要求 17+ |
| 框架 | Spring Boot 3.3.x | Web MVC + Security + WebSocket |
| 数据访问 | **MyBatis 3.5 + mybatis-spring-boot-starter 3.0.x** | Mapper 接口 + XML，SQL 完全可控 |
| 数据库 | MySQL 8.0.36+ / 8.4 LTS | 需要生成列、CTE、`utf8mb4` |
| 迁移 | Flyway | `V1__init.sql` 起 |
| 认证 | Spring Security + jjwt 0.12 | 无状态 JWT Filter |
| 密码 | `BCryptPasswordEncoder`（cost 12） | Argon2 需 BouncyCastle |
| 实时 | Spring WebSocket（原生 Handler） | 只推信号，不用 STOMP |
| 限流 | Bucket4j + Caffeine | 单机够用，后续换 Redis |
| 连接池 | HikariCP | Spring Boot 默认 |
| 可观测 | Actuator + Micrometer | 健康检查、指标 |
| 部署 | Docker Compose（app + mysql + caddy） | 单机足够 |

**为什么用 MyBatis 而不是 JPA**

- 同步核心是「按 revision 做 CAS、逐字段比较 HLC、同一事务写 change log」，本质是手写 SQL；MyBatis 让 SQL 和结果映射都在明面上。
- JPA 的实体缓存、脏检查、自动 flush 在「先查再改再写日志」的流程里容易产生意外更新。
- MyBatis 的 `UPDATE ... WHERE revision = ?` 直接返回影响行数，CAS 判断不需要额外查询。

**要不要 MyBatis-Plus**

- 推荐先用**原生 MyBatis**：本项目只有 6 张表、Mapper 方法不到 30 个，手写更清楚。
- MyBatis-Plus 的 `BaseMapper` / `QueryWrapper` 能省简单 CRUD，但 `push` 的 CAS、批量 change log、`FOR UPDATE` 仍要手写 XML；混用两套风格反而乱。
- 后续表变多，再引入 MyBatis-Plus 只做简单 CRUD。

### 10.3 MyBatis 落地要点

**1. 基础配置**

```yaml
mybatis:
  mapper-locations: classpath:mapper/*.xml
  type-handlers-package: com.curechen.todo.common.mybatis
  configuration:
    map-underscore-to-camel-case: true
    default-fetch-size: 100
    default-statement-timeout: 30
```

- `@MapperScan("com.curechen.todo.**.mapper")`
- 所有参数用 `#{}`，禁止 `${}` 拼用户输入；动态表名/排序字段只能走白名单。

**2. CAS 更新（push 的核心）**

```xml
<update id="updateTodoWithRevision">
  update todos
     set name = #{name},
         type_id = #{typeId},
         priority = #{priority},
         due_at = #{dueAt},
         detail = #{detail},
         completed_at = #{completedAt},
         deleted_at = #{deletedAt},
         delete_batch_id = #{deleteBatchId},
         revision = revision + 1,
         content_hlc = #{contentHlc},
         completed_hlc = #{completedHlc},
         deleted_hlc = #{deletedHlc},
         updated_hlc = #{updatedHlc},
         updated_by = #{updatedBy},
         updated_at = #{updatedAt}
   where user_id = #{userId}
     and id = #{id}
     and revision = #{baseRevision}
</update>
```

```java
int updated = todoMapper.updateTodoWithRevision(row);
if (updated == 0) {
    // revision 不匹配或行不存在 → 查当前行，返回 conflict
}
```

**3. 影响行数必须看「匹配行」而不是「变更行」**

MySQL Connector/J 默认 `useAffectedRows=false`，返回的是**匹配行数**（相当于带了 `CLIENT_FOUND_ROWS`），这正是 CAS 需要的。

如果把连接参数改成 `useAffectedRows=true`，一次更新写入的值与原值完全相同时会返回 0，被误判成冲突。**不要改这个参数**，或在 JDBC URL 显式写 `useAffectedRows=false`。

**4. JSON 列**

`payload` 是 `json` 列，两种写法：

- 简单（推荐 v1）：Java 侧用 `String`，写入前 Jackson 序列化；读取时 `rs.getString()` 拿 JSON 文本，需要时再反序列化。
- 类型安全：自定义 `JsonTypeHandler extends BaseTypeHandler<Map<String,Object>>`，在 `resultMap` 和 `#{}` 上指定 `typeHandler`。

**5. 批量写入 change log**

```xml
<insert id="insertChanges">
  insert into sync_changes
    (user_id, seq, entity, entity_id, op, revision, payload, device_id, changed_at)
  values
  <foreach collection="list" item="c" separator=",">
    (#{c.userId}, #{c.seq}, #{c.entity}, #{c.entityId}, #{c.op},
     #{c.revision}, #{c.payload}, #{c.deviceId}, #{c.changedAt})
  </foreach>
</insert>
```

单批 ≤ 50 条，不需要 `allowMultiQueries`，也不会顶到 `max_allowed_packet`。

**6. 行锁与 seq 分配**

```xml
<select id="lockSyncState" resultType="long" flushCache="true" useCache="false">
  select last_seq
    from user_sync_state
   where user_id = #{userId}
     for update
</select>
```

- 必须在 `@Transactional` 方法内调用，否则方法返回锁就释放。
- 注册时就插入 `user_sync_state(user_id, 0)`，避免 push 时行不存在。
- 一级缓存会缓存查询结果，`flushCache="true"` + `useCache="false"` 避免拿到旧值。

**7. 快照分页用 keyset，不用 OFFSET**

```xml
<select id="pageTodos" resultMap="TodoMap">
  select * from todos
   where user_id = #{userId}
     and id &gt; #{afterId}
   order by id
   limit #{limit}
</select>
```

- `OFFSET` 在几千条以后明显变慢；keyset 稳定在毫秒级。
- types / todos 各自独立游标，客户端按实体合并。

**8. 事务边界**

- `SyncService.push()` 标 `@Transactional(rollbackFor = Exception.class)`。
- 同类内部方法互相调用不走 Spring 代理，`@Transactional` 会失效；事务方法拆到独立 Bean，或注入自身代理。
- 只读查询加 `@Transactional(readOnly = true)`。

**9. 动态 SQL 的边界**

- `push` 是整行写入，**不要**用 `<if test="name != null">` 拼「只更新非空字段」：同步语义要求整行落库，动态拼条件会造成「没传就保留旧值」的歧义。
- 真正需要动态 SQL 的筛选/搜索在本项目里由客户端完成，服务端不需要。

**10. 常见坑**

| 问题 | 现象 | 处理 |
|---|---|---|
| `${}` 拼接 | SQL 注入 | 一律 `#{}` |
| 驼峰映射未开 | 字段全 null | `map-underscore-to-camel-case: true` |
| `@Transactional` 自调用 | 回滚不生效 | 拆 Bean / 注入代理 |
| `useAffectedRows=true` | CAS 误判冲突 | 保持默认 false |
| `<foreach>` 过大 | 慢 SQL / 包过大 | 单批 ≤ 50 |
| `FOR UPDATE` 不在事务里 | 锁无效 | 放在 `@Transactional` 内 |
| 一级缓存 | 读到旧数据 | `flushCache` / 缩短 SqlSession 生命周期 |

### 10.4 MySQL 适配要点

| 原设计（PostgreSQL） | MySQL 方案 | 注意 |
|---|---|---|
| `jsonb` | `json` | 本项目不做 JSON 索引，够用 |
| `timestamptz` | `bigint` epoch 毫秒 | 与客户端一致，无时区问题 |
| 部分索引 `where deleted_at is null` | 普通复合索引，`deleted_at` 放前面 | 索引略大，功能不受影响 |
| 部分唯一索引 | **删除时改名** + 应用层校验 | MySQL 没有部分唯一索引，必须处理 |
| `generated always as identity` | 自建 `user_sync_state.last_seq` | 保证提交顺序，见 6.6 |
| `coalesce(parent_id,'')` 唯一索引 | 生成列 `parent_key`（stored） | MySQL 8.0 支持 |
| `RETURNING` | 客户端生成 ID | ID 本来就在客户端生成 |
| `interval '7 days'` | `DATE_SUB(NOW(3), INTERVAL 7 DAY)` 或毫秒比较 | 无影响 |

### 10.5 目录结构

```
server/
  pom.xml
  src/main/java/com/curechen/todo/
    TodoSyncApplication.java
    config/    SecurityConfig, WebSocketConfig, MyBatisConfig
    auth/      AuthController, AuthService, JwtService, PasswordService
               mapper/UserMapper.java, RefreshTokenMapper.java
    sync/      SyncController, SyncService, SeqAllocator
               mapper/TypeMapper.java, TodoMapper.java,
                      ChangeLogMapper.java, SyncStateMapper.java
    ws/        SyncWebSocketHandler, WsSessionRegistry
    trash/     TrashService, TrashCleanupJob
    common/    ApiException, GlobalExceptionHandler, Hlc, Ids
  src/main/resources/
    application.yml
    mapper/    UserMapper.xml, TypeMapper.xml, TodoMapper.xml,
               ChangeLogMapper.xml, SyncStateMapper.xml
    db/migration/V1__init.sql
```

### 10.6 部署拓扑

```
Internet
   │ HTTPS / WSS (443)
   ▼
Caddy / Nginx ──► Spring Boot (app :8080) ──► MySQL 8
```

- 大陆服务器需 ICP 备案，未备案可用香港节点。
- MySQL 不对公网开放；应用账号最小权限。
- 每日 `mysqldump --single-transaction` 到对象存储，保留 14 天。
- 密钥走环境变量：`JWT_SECRET`、`MYSQL_PASSWORD`。

### 10.7 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/auth/register` | 注册 |
| POST | `/auth/login` | 登录，返回 access + refresh |
| POST | `/auth/refresh` | 刷新，旋转 refresh |
| POST | `/auth/logout` | 吊销当前 refresh |
| GET | `/sync/changes?after_seq=&limit=` | 拉增量 |
| POST | `/sync/push` | 推 outbox |
| GET | `/sync/snapshot` | 全量重建 |
| GET | `/devices` | 设备列表 |
| WS | `/ws?token=` | 变更信号 |

### 10.8 成本与学习曲线

- 2C4G 单机可支撑早期用户；MySQL 同机部署。
- 对前端工程师：MyBatis XML、Spring Security、事务边界是主要学习点；建议先跑通「注册/登录 + push/pull」，再加 WebSocket。
- 相比 JdbcTemplate，MyBatis 多一层 XML 与结果映射，P1 大约多 1 天；换来的是 SQL 可读性和后续维护性。

---

## 11. 客户端改造

### 11.1 目录建议

```
src/sync/
  types.ts           # Change/Op/SyncStatus
  clock.ts           # HLC
  account-db.ts      # 账户库选择、关闭、迁移
  outbox.ts          # 本地 outbox 读写
  shadow.ts          # shadow 读写
  engine.ts          # push/pull/状态机/重试
  realtime.ts        # WebSocket 订阅与重连
  merge.ts           # 三方合并
  api.ts             # HTTP / WS 客户端
src/stores/account.ts
src/stores/sync.ts
src/app/account/     # 登录、注册、账户、设备、同步状态
src/app/trash.tsx    # 垃圾箱

server/              # Spring Boot，结构见 10.5
```

### 11.2 需要改的现有模块

| 模块 | 改动 |
|---|---|
| `db/client.ts` | 单例 → 账户库工厂；关闭/切换 |
| `db/bootstrap.ts` | 按账户迁移；游客/账户不同 seed 策略 |
| `db/todo-repository.ts` | 软删除、batch、outbox、revision/HLC |
| `db/type-repository.ts` | 软删除子树、batch 恢复、outbox、排序 |
| `db/settings-repository.ts` | 账户/设备作用域；outbox |
| `db/index.ts` | 导出同步 API |
| `_layout.tsx` | 启动时恢复会话、打开账户库、启动 SyncEngine |
| `NotificationBootstrap` | 账户切换取消旧通知；同步后 reconcile |
| `settings.tsx` | 账户设置 + 设备权限分组；同步状态入口 |
| `stores/settings.ts` | 账户切换后重新 load |
| 所有 repository 调用方 | 基本不变（写路径封装在 repository/Service 内） |
| 通知 scheduler | 账户维度 ID/data；仅活跃账户 |
| `useTypeDeletion` / undo | 软删除 batch + restore；同步 |
| 新增 `app/trash.tsx` | 垃圾箱列表、剩余天数、恢复、永久删除 |
| 新增 `src/sync/guest-import.ts` | 游客数据合并导入：类型映射、todo 上传、一次性标记 |
| 迁移 | schema v2：软删除/垃圾箱、同步列、同步表 |

### 11.3 关键实现约束

- **不要让 UI 直接调 HTTP/WS**；只通过 SyncEngine。
- **不要在 SQLite trigger 里写 outbox**（事务/顺序难控）；在 repository 层显式写。
- **同步应用远端变更必须在一个 SQLite 事务中**；避免 UI 看到半条数据。
- **每个账户的 SyncEngine 单飞**；切换账户时取消旧任务。
- **失败不能阻塞本地使用**；outbox 持久化。
- **登录前不启动同步**；游客库不同步。
- **同步表本身不进 remote**。

---

## 12. 安全与隐私

- 密码用 Spring Security `BCryptPasswordEncoder`（cost 12）；Argon2id 需额外引入 BouncyCastle。
- 登录限流（Bucket4j）+ 失败锁定；不记录明文密码。
- JWT 用 jjwt 签发（HMAC-SHA256）；access 15 分钟；refresh 旋转、服务端只存 SHA-256。
- Spring Security 无状态 Filter：`/auth/**` 放行，其余全部要求 Bearer token。
- SQL 一律带 `user_id`；越权用例进测试。
- 全站 HTTPS / WSS；启用 HSTS。
- MySQL 不对公网暴露；应用账号只授予业务表 CRUD。
- 本地 SQLite 不加密；依赖系统沙箱；后续可评估 SQLCipher。
- 账户注销：`status='disabled'`，30 天后硬删并级联。
- 日志脱敏：不打印待办正文、密码、token、邮箱。
- 防滥用：注册/登录限流；push 单批 50 条 / 1 MB；change log 30 天。

---

## 13. 迁移与兼容

### 13.1 本地迁移

1. schema v2：新增同步列/表；现有数据 `revision=0`、`updated_hlc` 由 `updated_at` 生成。
2. 硬删除改为软删除（进垃圾箱）；历史已删数据没有 tombstone，无法恢复，符合预期。
3. `xiaochen-todo.db` 迁移为游客库 `xiaochen-todo-local.db`；账户库按需创建。
4. 预置类型：账户新库由服务端初始化；游客库本地 seed；不再对已有账户库无条件 seed。
5. 通知 ID 兼容：升级时取消旧 `due:`/`summary:` 触发，按新账户格式重排。
6. 新增垃圾箱页面与入口；旧数据 `deleted_at` 为空，不会误显示。

### 13.2 服务端迁移

- Flyway `V1__init.sql` 起，按版本递增；禁止修改已执行的历史脚本。
- 新账户注册事务内初始化：4 个预置类型 + 默认设置 + `user_sync_state` 行。
- 客户端版本兼容：旧版 0.5.1 不登录不受影响。

### 13.3 发布顺序

1. 0.6.0：本地软删除 + 垃圾箱 + 同步表 + 账户入口隐藏，验证无回归。
2. Spring Boot 服务上线（注册/登录/同步接口），内部账户测试。
3. 0.7.0：开启同步 beta：新账户 + 已有账户的游客数据合并导入。
4. 0.8.0：WebSocket 实时、垃圾箱跨设备。

---

## 14. 分阶段与工作量

| 阶段 | 内容 | 估算（单人） |
|---|---|---|
| P0 本地基座（0.6.0 已完成） | schema v2、软删除/垃圾箱、batch、outbox、shadow、HLC、通知兼容 | 5–6 天 |
| P1 后端与账户（0.7.0 已完成） | Spring Boot 工程、MySQL/Flyway、注册登录/JWT、push/changes/snapshot、账户库、登录 UI | 8–11 天 |
| P2 同步核心 | 游标、幂等、重试、三方合并、删除/完成合并、冲突提示、全量重建 | 6–8 天 |
| P3 实时与通知 | WebSocket、网络/前后台、多账户通知、设备列表 | 4–6 天 |
| P4 垃圾箱与硬化 | 垃圾箱 UI、7 天清理任务、安全与越权测试、双设备 e2e、监控 | 5–6 天 |
| 合计 | | **28–37 个工作日** |

建议先做垂直切片：**注册登录 + todos push/pull + 删除/完成合并 + 手工同步 + 双设备跑通**（约 8–10 天），再扩展 types/settings/实时/垃圾箱 UI。

> 若边学 Spring 边做，P1 实际可能再加 1–2 周。

---

## 15. 测试计划

### 15.1 必测矩阵

- 双设备：A 新建 → B 出现；B 修改 → A 出现。
- 离线：A 离线改 10 条 → 恢复 → 全部上传且顺序正确。
- 冲突：两边改不同字段 → 合并；两边改同一字段 → HLC 稳定。
- **删除 vs 完成**：A 离线删除、B 在线完成 → 两端隐藏、垃圾箱「已完成」、恢复进已完成；反向顺序结果相同。
- **删除 vs 编辑**：删除优先，恢复后内容为编辑后的版本。
- 删除/恢复：A 删除 → B 消失；A 恢复 → B 回来（含完成状态）。
- 垃圾箱：7 天内可恢复；第 8 天自动消失；倒计时正确；类型子树整批恢复。
- 类型：A 删除子树 → B 级联消失；恢复 → B 恢复；同名冲突。
- 账户：A 账户 1 → 切账户 2 → 通知取消、数据不串；越权测试。
- 认证：错误密码锁定、token 过期刷新、refresh 旋转、退出重登、并发登录。
- 实时：WebSocket 断线重连、重复事件、乱序事件、游标跳变。
- 全量重建：清空本地游标、超过 30 天、强制修复。
- 通知：完成/删除/改 due 后取消；垃圾箱恢复后重排；汇总时间变更；账户切换。
- 迁移：0.5.1 → 0.6.0；游客数据导入；预置类型不重复。
- 性能：1000/5000 条 todos 的 pull 与页面刷新；同步不卡 UI。
- 时钟：手动改设备时间、跨时区。

### 15.2 服务端测试

- 越权：A 的 token 读写 B 的数据必须 404；伪造 `user_id` 无效。
- 认证：密码哈希强度、限流、锁定、refresh 重用检测。
- 同步：重复 op_id、非法 parent/priority/entity、超大 payload、并发 push 同一 todo。
- change log：seq 单调、事务原子、删除快照。
- 清理任务：7 天边界、批量删除、purge 记录。

---

## 16. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 冲突覆盖用户输入 | 数据丢失 | 三方合并 + 字段级 HLC；删除只写 tombstone，不整行覆盖 |
| 删除与完成互相覆盖 | 结果不可解释 | 字段分离 + 删除优先 + 完成保留 + 专项测试 |
| 垃圾箱过期误删 | 用户找不回 | 7 天倒计时 + 到期前提示 + 永久删除二次确认 |
| MySQL 无部分唯一索引 | 垃圾箱类型挡住新建 | 删除时改写 name + 恢复时还原 |
| MySQL seq 乱序提交 | 客户端漏拉 | `user_sync_state` 行锁，提交顺序 = seq 顺序 |
| Spring Security 配置错误 | 接口裸奔或全部 401 | 集成测试覆盖「无 token / 过期 / 越权」 |
| MyBatis `${}` 拼接 | SQL 注入 | 一律 `#{}`，动态字段白名单 |
| `useAffectedRows=true` | CAS 误判冲突 | 保持 Connector/J 默认 false |
| `@Transactional` 自调用 | 回滚失效 | 事务方法拆独立 Bean / 注入代理 |
| 自建认证被撞库 | 账户被盗 | BCrypt + 限流 + 失败锁定 + 强密码规则 |
| 本地闹钟无法实时撤销 | 过期提醒 | v1 说明最终一致；Phase 2 FCM |
| 多账户/游客迁移复杂 | 数据串/丢失 | 单活跃账户；合并导入：类型按名称映射、todo 允许重复、一次性标记、不删游客库 |
| 类型树成环/重名 | 数据异常 | 服务端校验 + 客户端回退 + 唯一索引 |
| 硬删除改软删除回归 | 列表/统计/索引错 | schema 测试 + 全查询审查 + 垃圾箱独立用例 |
| outbox 重复/乱序 | 重复数据 | op_id 幂等 + 单飞 + 服务端事务 |
| 后台不同步 | 实时性不达预期 | 明确「前台实时、后台最终一致」；可选 FCM |
| 边学 Spring 边做 | 工期拉长 | 先垂直切片；JPA/Redis 等非必需组件后置 |

---

## 17. 决策记录与待确认

### 17.1 已确认

| 项 | 决策 | 日期 |
|---|---|---|
| 部署 | 国内服务器 | 2026-12-09 |
| 登录 | 账户名 + 密码，账户入库，密码只存哈希 | 2026-12-09 |
| 删除 | 字段级 tombstone，进垃圾箱保留 7 天，可恢复 | 2026-12-09 |
| 删除 vs 完成 | 删除优先展示、完成记录保留，两者不互相覆盖 | 2026-12-09 |
| 后端技术栈 | Java 21 + Spring Boot 3 + MySQL 8 + WebSocket | 2026-12-09 |
| 游客迁移 | 新账户与已有账户统一「合并导入」：先拉云端、类型按同父同名复用、todo 不判重、一次性标记 | 2026-12-18 |
| 类型合并匹配 | 按「父级 + 名称」匹配复用；id 只用于新建，被占用则新 UUID（不按 id 强行合并，不静默改名） | 2026-12-18 |

### 17.2 待确认

1. **找回密码**：v1 是否先不做自助重置？是否要预留邮箱/手机号字段？
2. **通知**：是否接受 v1 跨设备通知最终一致？是否排期 FCM？
3. **多账户**：单设备单活跃账户是否够用？
4. **设置**：`sort_mode` 账户级同步是否可以？
5. **垃圾箱**：7 天是否合适？是否需要「清空垃圾箱」入口？

### 17.3 建议默认

国内自建 + Java/Spring/MySQL + 账户密码 + 7 天垃圾箱 + 删除优先/完成保留 + 游客数据统一合并导入 + v1 不做 FCM + 单活跃账户 + sort_mode 同步。

---

## 18. 附：关键流程

### 18.1 首次登录（新账户）

```mermaid
sequenceDiagram
  participant U as User
  participant A as App
  participant S as Auth API
  participant B as MySQL
  U->>A: 输入账户名 + 密码
  A->>S: POST /auth/register 或 /auth/login
  S->>B: 校验 Argon2id / 写入 users
  S-->>A: access + refresh token
  A->>B: GET /sync/snapshot（新账户只含预置类型/设置）
  B-->>A: 快照
  A->>A: 打开 account DB，写入本地
  A->>B: POST /sync/push（游客导入数据，可选）
  A->>A: reconcile 通知
```

### 18.2 实时修改

```mermaid
sequenceDiagram
  participant A as Device A
  participant L as A Local DB
  participant B as MySQL
  participant R as WebSocket
  participant C as Device B
  A->>L: 写 todo + outbox
  A->>B: POST /sync/push
  B->>B: revision+1, insert sync_changes
  B-->>A: applied + revision
  R-->>C: 变更信号 + seq
  C->>C: debounce 150ms
  C->>B: GET /sync/changes?after_seq=
  B-->>C: 变更快照
  C->>C: 本地事务应用 + bump + 通知重排
```

### 18.3 冲突重试

```mermaid
sequenceDiagram
  participant A as Device A
  participant B as MySQL
  A->>B: push(op, base=5)
  B-->>A: conflict, current(revision=6)
  A->>A: shadow/base 5 + local + remote 6 三方合并
  A->>B: push(merged op, base=6)
  B-->>A: applied(revision=7)
```

---

## 19. 代码层改造清单（供排期）

- [ ] `server/pom.xml` + Spring Boot 骨架 + Docker Compose + Flyway
- [ ] `server/auth`：注册/登录/刷新/登出、BCrypt、JWT Filter、限流
- [ ] `server/mapper`：User / RefreshToken / Type / Todo / ChangeLog / SyncState 的接口 + XML
- [ ] `server/sync`：push / changes / snapshot、CAS、批量 change log、seq 分配
- [ ] `server/config`：MyBatis 驼峰映射、TypeHandler、`@MapperScan`
- [ ] `server/ws`：Spring WebSocket Handler、鉴权、断线
- [ ] `server/jobs`：7 天垃圾箱清理、purge 记录
- [x] `src/sync/clock.ts` HLC + 单元测试
- [ ] `src/sync/merge.ts` 三方合并（含删除 vs 完成）+ 测试 —— 当前依赖服务端字段级 HLC 合并，客户端只做冲突重排
- [x] `src/sync/guest-import.ts` 游客合并导入（类型映射 + todo 上传 + 一次性标记）
- [x] `src/db/migrations.ts` v2：同步列/表、垃圾箱索引
- [x] `src/db/client.ts` 账户库工厂 + 关闭/切换
- [x] `src/db/bootstrap.ts` 游客/账户启动策略 + 会话恢复
- [x] `src/db/*repository.ts` 软删除、batch、outbox、revision
- [x] `src/sync/engine.ts` push/pull/状态机/重试/全量（全量重建暂不清理旧行）
- [ ] `src/sync/realtime.ts` WebSocket 订阅/重连
- [x] `src/stores/account.ts` + 登录/注册 UI
- [x] `src/stores/sync.ts` + 同步状态 UI
- [x] `src/app/trash.tsx` 垃圾箱列表/恢复/剩余天数
- [x] `server/sync`：push 接受 `purge`（客户端永久删除 / 过期清理已入 outbox）
- [ ] `NotificationBootstrap` 账户切换 + 重排
- [x] 设置页账户/设备分组（账户入口 + 垃圾箱）
- [ ] 双设备 e2e 脚本/测试
- [ ] README / 运维文档

---

> 本文为方案草案。确认第 17.2 节待确认项后，再拆成可执行的实现任务和数据库迁移。
