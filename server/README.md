# todo-sync-server

小陈待办多设备同步服务端（P1 垂直切片）。

- Java 17 + Spring Boot 3.3 + MyBatis（Mapper 接口 + XML）+ MySQL 8 + Flyway
- 认证：账户名 + 密码（BCrypt cost 12）、JWT access（15 分钟）+ refresh 旋转（30 天，存 SHA-256）、失败 5 次锁定 15 分钟
- 同步：`POST /sync/push`（revision CAS + 字段级 HLC 合并 + op_id 幂等 + 每用户 seq 行锁）、`GET /sync/changes`（游标增量）、`GET /sync/snapshot`（keyset 全量）
- 删除语义：字段级 tombstone；delete 只写 `deleted_at` 并改名（`name + \u001F + id`，绕开 MySQL 无部分唯一索引），restore 还原；**删除与完成互不覆盖**；purge 永久删除并写 change log
- 设计文档：[../doc/sync-tech-plan.md](../doc/sync-tech-plan.md)

## 已实现 / 未实现

已实现（本切片）：注册/登录/刷新/登出、账户初始化（4 预置类型 + 3 账户设置）、push/changes/snapshot、冲突返回、**purge 永久删除**、登录锁定、refresh 重用检测、账户隔离。

未实现（后续阶段）：WebSocket 实时推送（P3）、垃圾箱 7 天清理任务与 UI（P4）、Bucket4j 限流、设备管理接口、找回密码。

## 本地运行

### 1. 启动工作区 MySQL（端口 3307）

3306 被系统 MySQL 占用，本项目的开发实例跑在 **3307**，数据在 `.mysql/`（已 gitignore）：

```bash
./scripts/mysql-dev.sh start    # 首次会自动使用已初始化的 .mysql/data
./scripts/mysql-dev.sh status
./scripts/mysql-dev.sh cli      # 进入 todo_sync 库
./scripts/mysql-dev.sh stop
```

如果 `.mysql/` 不存在（全新克隆），先下载并初始化：

```bash
mkdir -p .mysql && cd .mysql
curl -L -o mysql.tar.gz "https://downloads.mysql.com/archives/get/p/23/file/mysql-8.0.40-macos14-arm64.tar.gz"
tar -xzf mysql.tar.gz
BASE="$PWD/mysql-8.0.40-macos14-arm64"
mkdir -p data run log
"$BASE/bin/mysqld" --no-defaults --initialize-insecure --basedir="$BASE" --datadir="$PWD/data"
cd .. && ./scripts/mysql-dev.sh start
.mysql/mysql-8.0.40-macos14-arm64/bin/mysql --no-defaults -uroot --socket=.mysql/run/mysql.sock -e "
CREATE DATABASE todo_sync DEFAULT CHARACTER SET utf8mb4;
CREATE USER 'todo'@'127.0.0.1' IDENTIFIED BY 'todo_dev_pass';
CREATE USER 'todo'@'localhost' IDENTIFIED BY 'todo_dev_pass';
GRANT ALL PRIVILEGES ON todo_sync.* TO 'todo'@'127.0.0.1';
GRANT ALL PRIVILEGES ON todo_sync.* TO 'todo'@'localhost';"
```

### 2. 构建并启动服务（端口 8080）

```bash
export JAVA_HOME=$(/usr/libexec/java_home -v 17)
mvn -f server/pom.xml package -DskipTests -Dmaven.repo.local="$PWD/.m2/repository"
"$JAVA_HOME/bin/java" -jar server/target/todo-sync-server-0.1.0.jar
```

Flyway 首次启动自动建表（`V1__init.sql`）。健康检查：`curl http://127.0.0.1:8080/actuator/health`。

> 沙箱/受限环境下 `~/.m2` 不可写时，用 `-Dmaven.repo.local` 指到工作区内（上面命令已带）。

### 3. 冒烟测试

```bash
python3 server/smoke_test.py            # 默认 http://127.0.0.1:8080
```

49 项断言：注册/登录/锁定、refresh 旋转与重用检测、账户初始化、push/pull/snapshot、幂等重放、revision 冲突、**删除 vs 完成合并**、垃圾箱改名/恢复、类型重名/成环、设置同步、**purge 永久删除（含 has_children 校验）**、账户隔离、keyset 分页。

## 接口速览

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/auth/register` | `{username, password, email?}` → 201 + tokens（自动初始化账户） |
| POST | `/auth/login` | `{username, password, deviceId?, deviceName?}` → tokens |
| POST | `/auth/refresh` | `{refreshToken}` → 新 tokens（旧 token 吊销；重用触发全会话吊销） |
| POST | `/auth/logout` | `{refreshToken}` → 204 |
| POST | `/sync/push` | `{deviceId, ops[]}` → `{results[], latestSeq}` |
| GET | `/sync/changes?after_seq=&limit=` | 增量（≤200/批） |
| GET | `/sync/snapshot?entity=&after_id=&limit=` | 全量 keyset 分页（≤500/批） |

push op 结构：

```json
{
  "opId": "uuid", "entity": "todo", "entityId": "uuid",
  "op": "upsert|delete|restore|purge", "baseRevision": 0,
  "contentHlc": "0001797413315133-0001-deviceA0",
  "completedHlc": null, "deletedHlc": null,
  "payload": { "...完整行（camelCase）..." },
  "deleteBatchId": null
}
```

结果状态：`applied` / `conflict`（附服务端当前行，客户端三方合并后重试）/ `error`（`name_conflict`、`invalid_parent`、`invalid_payload`、`not_found`、`has_children`、`has_todos`）。

## 关键实现说明

- **seq 提交顺序**：push 事务内 `SELECT last_seq FROM user_sync_state ... FOR UPDATE`，行锁持有到提交，同一用户 seq 顺序 == 提交顺序，客户端游标不会漏拉。
- **CAS**：`UPDATE ... WHERE revision = #{baseRevision}`，影响行数 0 → conflict。依赖 Connector/J 默认 `useAffectedRows=false`（返回匹配行数），JDBC URL 已显式固定。
- **字段级 HLC**：`content_hlc` / `completed_hlc` / `deleted_hlc` 三组独立比较；delete 只写 tombstone 字段，不会用旧快照冲掉并发写入的 `completed_at`。
- **purge**：校验 baseRevision → 类型先查是否还有子类型 / 待办（`has_children` / `has_todos`）→ 删除行 → 写 `op=purge` change log；客户端按 seq 先 todos 后叶子优先 types，满足无级联外键。
- **MyBatis NULL 映射**：`call-setters-on-nulls: true`，否则 NULL 列不进 Map，客户端拿不到显式 null。
- **事务与异常**：refresh 的重用检测用 `noRollbackFor = ApiException.class`，保证「吊销全部会话」不被 401 异常回滚。
- **账户隔离**：所有 SQL 强制 `user_id = JWT principal`，不信任客户端传入的 user_id。

## 配置

`application.yml` 可用环境变量覆盖：

- `JWT_SECRET`：生产必须替换（≥32 字符）
- 数据库连接：默认 `127.0.0.1:3307/todo_sync`，用户 `todo` / `todo_dev_pass`（仅本地开发）
