package com.curechen.todo.sync;

import com.curechen.todo.auth.mapper.DeviceMapper;
import com.curechen.todo.common.ApiException;
import com.curechen.todo.common.Hlc;
import com.curechen.todo.sync.mapper.ChangeLogMapper;
import com.curechen.todo.sync.mapper.SettingMapper;
import com.curechen.todo.sync.mapper.SyncOpsMapper;
import com.curechen.todo.sync.mapper.SyncStateMapper;
import com.curechen.todo.sync.mapper.TodoMapper;
import com.curechen.todo.sync.mapper.TypeMapper;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * 同步核心：
 * - push：user_sync_state 行锁串行化同一用户的写入，seq 顺序 == 提交顺序；
 *   revision CAS + 字段级 HLC 合并（content / completed / deleted 三组互不覆盖）；
 *   delete 只写 tombstone 字段并改写 name（MySQL 无部分唯一索引）；restore 还原。
 * - changes：按 (user_id, seq) 游标拉增量。
 * - snapshot：keyset 分页全量。
 */
@Service
public class SyncService {

  /** 垃圾箱改名分隔符：name + SEP + id，恢复时截断还原。输入禁止该字符。 */
  private static final String SEP = "\u001F";
  private static final Set<String> ENTITIES = Set.of("type", "todo", "setting");
  private static final Set<String> OPS = Set.of("upsert", "delete", "restore", "purge");
  private static final Set<String> DEVICE_ONLY_SETTINGS = Set.of("notification_prompted", "seeded");

  public record PushOp(String opId, String entity, String entityId, String op,
                       Long baseRevision, String contentHlc, String completedHlc, String deletedHlc,
                       Map<String, Object> payload, String deleteBatchId) {
  }

  public record PushRequest(String deviceId, List<PushOp> ops) {
  }

  public record OpResult(String opId, String status, Long revision,
                         Map<String, Object> current, String code) {

    static OpResult applied(String opId, long revision) {
      return new OpResult(opId, "applied", revision, null, null);
    }

    static OpResult conflict(String opId, Map<String, Object> current) {
      return new OpResult(opId, "conflict", null, current, null);
    }

    static OpResult error(String opId, String code) {
      return new OpResult(opId, "error", null, null, code);
    }
  }

  public record PushResponse(List<OpResult> results, long latestSeq) {
  }

  public record ChangeItem(long seq, String entity, String entityId, String op, long revision,
                           Map<String, Object> payload, String deviceId, long changedAt) {
  }

  public record ChangesResponse(List<ChangeItem> changes, long nextSeq,
                                boolean hasMore, boolean fullResyncRequired) {
  }

  public record SnapshotResponse(String entity, List<Map<String, Object>> rows,
                                 String nextCursor, boolean done, long snapshotSeq) {
  }

  private final TypeMapper typeMapper;
  private final TodoMapper todoMapper;
  private final SettingMapper settingMapper;
  private final SyncStateMapper syncStateMapper;
  private final SyncOpsMapper syncOpsMapper;
  private final ChangeLogMapper changeLogMapper;
  private final DeviceMapper deviceMapper;
  private final ObjectMapper objectMapper;

  public SyncService(TypeMapper typeMapper, TodoMapper todoMapper, SettingMapper settingMapper,
                     SyncStateMapper syncStateMapper, SyncOpsMapper syncOpsMapper,
                     ChangeLogMapper changeLogMapper, DeviceMapper deviceMapper,
                     ObjectMapper objectMapper) {
    this.typeMapper = typeMapper;
    this.todoMapper = todoMapper;
    this.settingMapper = settingMapper;
    this.syncStateMapper = syncStateMapper;
    this.syncOpsMapper = syncOpsMapper;
    this.changeLogMapper = changeLogMapper;
    this.deviceMapper = deviceMapper;
    this.objectMapper = objectMapper;
  }

  // ---------------------------------------------------------------- push

  @Transactional(rollbackFor = Exception.class)
  public PushResponse push(String userId, PushRequest req) {
    if (req == null || blank(req.deviceId()) || req.deviceId().length() > 36) {
      throw new ApiException(400, "validation_error", "deviceId 必填且不超过 36 位");
    }
    if (req.ops() == null || req.ops().isEmpty()) {
      throw new ApiException(400, "validation_error", "ops 不能为空");
    }
    if (req.ops().size() > 50) {
      throw new ApiException(400, "batch_too_large", "单批最多 50 条");
    }
    validateStructure(req.ops());

    long now = System.currentTimeMillis();
    Map<String, Object> device = new HashMap<>();
    device.put("id", req.deviceId());
    device.put("userId", userId);
    device.put("name", "Android");
    device.put("platform", "android");
    device.put("lastSeenAt", now);
    device.put("createdAt", now);
    deviceMapper.upsert(device);

    Long locked = syncStateMapper.lockLastSeq(userId);
    if (locked == null) {
      throw new ApiException(409, "account_not_initialized", "账户同步状态缺失");
    }
    long seq = locked;
    List<OpResult> results = new ArrayList<>();
    List<Map<String, Object>> changes = new ArrayList<>();
    for (PushOp op : req.ops()) {
      seq = applyOp(userId, req.deviceId(), op, now, seq, results, changes);
    }
    if (!changes.isEmpty()) {
      changeLogMapper.insertBatch(changes);
    }
    syncStateMapper.updateLastSeq(userId, seq);
    return new PushResponse(results, seq);
  }

  private void validateStructure(List<PushOp> ops) {
    for (int i = 0; i < ops.size(); i++) {
      PushOp op = ops.get(i);
      String at = "ops[" + i + "] ";
      if (op == null || blank(op.opId()) || op.opId().length() > 36
          || blank(op.entityId()) || op.entityId().length() > 64
          || !ENTITIES.contains(op.entity()) || !OPS.contains(op.op())
          || op.baseRevision() == null || op.baseRevision() < 0 || op.payload() == null) {
        throw new ApiException(400, "validation_error", at + "结构不完整");
      }
      if (tooLong(op.contentHlc()) || tooLong(op.completedHlc()) || tooLong(op.deletedHlc())) {
        throw new ApiException(400, "validation_error", at + "HLC 超长");
      }
      if ("upsert".equals(op.op()) && blank(op.contentHlc())) {
        throw new ApiException(400, "validation_error", at + "upsert 需要 contentHlc");
      }
      if (("delete".equals(op.op()) || "restore".equals(op.op()) || "purge".equals(op.op()))
          && blank(op.deletedHlc())) {
        throw new ApiException(400, "validation_error", at + "delete/restore/purge 需要 deletedHlc");
      }
      if ("setting".equals(op.entity())) {
        if (!"upsert".equals(op.op())) {
          throw new ApiException(400, "validation_error", at + "setting 只支持 upsert");
        }
        if (DEVICE_ONLY_SETTINGS.contains(op.entityId())) {
          throw new ApiException(400, "validation_error", at + "设备级设置不参与同步");
        }
      }
    }
  }

  private long applyOp(String userId, String deviceId, PushOp op, long now, long seq,
                       List<OpResult> results, List<Map<String, Object>> changes) {
    // 幂等：op_id 已应用过直接返回 applied（重放安全）
    if (syncOpsMapper.exists(userId, op.opId()) != null) {
      Map<String, Object> cur = load(userId, op.entity(), op.entityId());
      results.add(OpResult.applied(op.opId(), cur != null ? rev(cur) : op.baseRevision()));
      return seq;
    }

    Map<String, Object> current = load(userId, op.entity(), op.entityId());

    if (current == null) {
      if (!"upsert".equals(op.op())) {
        results.add(OpResult.error(op.opId(), "not_found"));
        return seq;
      }
      if (op.baseRevision() != 0) {
        results.add(OpResult.conflict(op.opId(), null));
        return seq;
      }
      Map<String, Object> row;
      try {
        row = buildNewRow(userId, op, now);
      } catch (OpError e) {
        results.add(OpResult.error(op.opId(), e.code));
        return seq;
      }
      insert(op.entity(), row);
      syncOpsMapper.insertIgnore(userId, op.opId(), now);
      seq++;
      changes.add(changeEntry(userId, seq, op, row, deviceId, now));
      results.add(OpResult.applied(op.opId(), 1));
      return seq;
    }

    long curRev = rev(current);
    if (curRev != op.baseRevision()) {
      results.add(OpResult.conflict(op.opId(), current));
      return seq;
    }

    // purge：永久删除已经软删除的行。必须先删 todos、再按叶子优先删 types，
    // 否则 MySQL 外键（无级联）会拦住删除；调用方（客户端清理任务）按 seq 保证顺序。
    if ("purge".equals(op.op())) {
      String code = validatePurge(userId, op.entity(), op.entityId());
      if (code != null) {
        results.add(OpResult.error(op.opId(), code));
        return seq;
      }
      Map<String, Object> logged = new HashMap<>(current);
      logged.put("revision", curRev + 1);
      deleteRow(userId, op.entity(), op.entityId());
      syncOpsMapper.insertIgnore(userId, op.opId(), now);
      seq++;
      changes.add(changeEntry(userId, seq, op, logged, deviceId, now));
      results.add(OpResult.applied(op.opId(), curRev + 1));
      return seq;
    }

    Map<String, Object> merged = new HashMap<>(current);
    MergeResult mr = merge(merged, current, op, now);
    if (mr.error != null) {
      results.add(OpResult.error(op.opId(), mr.error));
      return seq;
    }
    if (!mr.changed) {
      // 字段级 HLC 全部落后：幂等 no-op
      syncOpsMapper.insertIgnore(userId, op.opId(), now);
      results.add(OpResult.applied(op.opId(), curRev));
      return seq;
    }

    String code = validateBusiness(userId, op.entity(), merged, mr);
    if (code != null) {
      results.add(OpResult.error(op.opId(), code));
      return seq;
    }

    merged.put("revision", curRev + 1);
    merged.put("updatedAt", now);
    merged.put("updatedBy", userId);
    merged.put("updatedHlc", maxHlc(merged));

    int affected = casUpdate(userId, op.entity(), merged, curRev);
    if (affected == 0) {
      results.add(OpResult.conflict(op.opId(), load(userId, op.entity(), op.entityId())));
      return seq;
    }
    syncOpsMapper.insertIgnore(userId, op.opId(), now);
    seq++;
    changes.add(changeEntry(userId, seq, op, merged, deviceId, now));
    results.add(OpResult.applied(op.opId(), curRev + 1));
    return seq;
  }

  // ---------------------------------------------------------------- merge

  private static final class MergeResult {
    String error;
    boolean changed;
    boolean contentChanged;
  }

  private MergeResult merge(Map<String, Object> merged, Map<String, Object> current, PushOp op, long now) {
    MergeResult r = new MergeResult();
    Map<String, Object> payload = op.payload();
    boolean isDelete = "delete".equals(op.op());
    String entity = op.entity();

    // content 组：upsert / restore 才合并；delete 不动内容
    if (!isDelete && Hlc.gt(op.contentHlc(), str(current.get("contentHlc")))) {
      switch (entity) {
        case "type" -> {
          String name = str(payload.get("name"));
          String icon = str(payload.get("icon"));
          if (badName(name, 100) || icon == null || icon.isBlank() || icon.length() > 64) {
            r.error = "invalid_payload";
            return r;
          }
          merged.put("name", name);
          merged.put("icon", icon);
          merged.put("parentId", str(payload.get("parentId")));
          if (payload.containsKey("sortOrder")) {
            merged.put("sortOrder", asLong(payload.get("sortOrder"), 0L));
          }
        }
        case "todo" -> {
          String name = str(payload.get("name"));
          String typeId = str(payload.get("typeId"));
          if (badName(name, 200) || typeId == null || typeId.isBlank()) {
            r.error = "invalid_payload";
            return r;
          }
          int priority = payload.containsKey("priority")
              ? asInt(payload.get("priority"), -1)
              : asInt(current.get("priority"), 3);
          if (priority < 1 || priority > 4) {
            r.error = "invalid_payload";
            return r;
          }
          String detail = payload.containsKey("detail") ? strOr(payload.get("detail"), "") : strOr(current.get("detail"), "");
          if (detail.length() > 2000) {
            r.error = "invalid_payload";
            return r;
          }
          merged.put("name", name);
          merged.put("typeId", typeId);
          merged.put("priority", priority);
          merged.put("detail", detail);
          if (payload.containsKey("dueAt")) {
            merged.put("dueAt", asLongObj(payload.get("dueAt")));
          }
        }
        case "setting" -> {
          String value = str(payload.get("value"));
          if (value == null || value.length() > 1024) {
            r.error = "invalid_payload";
            return r;
          }
          merged.put("value", value);
        }
        default -> {
          r.error = "invalid_payload";
          return r;
        }
      }
      merged.put("contentHlc", op.contentHlc());
      r.changed = true;
      r.contentChanged = true;
    }

    // completed 组：仅 todo；允许对垃圾箱中的 todo 写完成状态
    if ("todo".equals(entity) && !isDelete
        && Hlc.gt(op.completedHlc(), str(current.get("completedHlc")))) {
      merged.put("completedAt", asLongObj(payload.get("completedAt")));
      merged.put("completedHlc", op.completedHlc());
      r.changed = true;
    }

    // deleted 组：delete 只写 tombstone；restore 清空
    if (isDelete) {
      if (Hlc.gt(op.deletedHlc(), str(current.get("deletedHlc")))) {
        Object delAt = payload.get("deletedAt");
        merged.put("deletedAt", delAt != null ? asLongObj(delAt) : now);
        merged.put("deleteBatchId", op.deleteBatchId());
        merged.put("deletedHlc", op.deletedHlc());
        r.changed = true;
      }
    } else if ("restore".equals(op.op())) {
      if (Hlc.gt(op.deletedHlc(), str(current.get("deletedHlc")))) {
        merged.put("deletedAt", null);
        merged.put("deleteBatchId", null);
        merged.put("deletedHlc", op.deletedHlc());
        r.changed = true;
      }
    }

    // 垃圾箱改名 / 恢复还原（MySQL 无部分唯一索引的替代方案）
    if (!"setting".equals(entity)) {
      String name = str(merged.get("name"));
      if (name != null) {
        if (merged.get("deletedAt") != null) {
          if (!name.contains(SEP)) {
            merged.put("name", name + SEP + op.entityId());
          }
        } else if (name.contains(SEP)) {
          merged.put("name", name.substring(0, name.indexOf(SEP)));
        }
      }
    }
    return r;
  }

  private String validateBusiness(String userId, String entity, Map<String, Object> merged, MergeResult mr) {
    if ("type".equals(entity)) {
      boolean live = merged.get("deletedAt") == null;
      String parentId = str(merged.get("parentId"));
      if (mr.contentChanged) {
        String code = validateTypeParent(userId, str(merged.get("id")), parentId);
        if (code != null) {
          return code;
        }
      }
      if (live) {
        String parentKey = parentId == null ? "" : parentId;
        if (typeMapper.findLiveByName(userId, parentKey, str(merged.get("name")), str(merged.get("id"))) != null) {
          return "name_conflict";
        }
      }
    } else if ("todo".equals(entity) && mr.contentChanged) {
      String typeId = str(merged.get("typeId"));
      if (typeMapper.findByPk(userId, typeId) == null) {
        return "invalid_payload";
      }
    }
    return null;
  }

  /** purge 前的依赖检查：类型还有子类型或待办时不允许删除，避免外键报错。 */
  private String validatePurge(String userId, String entity, String entityId) {
    if ("type".equals(entity)) {
      if (typeMapper.countChildren(userId, entityId) > 0) {
        return "has_children";
      }
      if (todoMapper.countByType(userId, entityId) > 0) {
        return "has_todos";
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- new row

  private Map<String, Object> buildNewRow(String userId, PushOp op, long now) {
    Map<String, Object> payload = op.payload();
    Map<String, Object> row = new HashMap<>();
    row.put("userId", userId);
    row.put("createdAt", asLong(payload.get("createdAt"), now));
    row.put("updatedAt", now);
    row.put("updatedBy", userId);
    row.put("revision", 1L);
    row.put("contentHlc", op.contentHlc());
    row.put("completedHlc", null);
    row.put("deletedHlc", null);
    row.put("deleteBatchId", null);
    row.put("deletedAt", null);

    boolean createDeleted = !"setting".equals(op.entity())
        && payload.get("deletedAt") != null && op.deletedHlc() != null;

    switch (op.entity()) {
      case "type" -> {
        row.put("id", op.entityId());
        String name = str(payload.get("name"));
        String icon = str(payload.get("icon"));
        if (badName(name, 100) || icon == null || icon.isBlank() || icon.length() > 64) {
          throw new OpError("invalid_payload");
        }
        String parentId = str(payload.get("parentId"));
        row.put("name", name);
        row.put("icon", icon);
        row.put("parentId", parentId);
        row.put("sortOrder", asLong(payload.get("sortOrder"), 0L));
        String code = validateTypeParent(userId, op.entityId(), parentId);
        if (code != null) {
          throw new OpError(code);
        }
        if (!createDeleted) {
          String parentKey = parentId == null ? "" : parentId;
          if (typeMapper.findLiveByName(userId, parentKey, name, op.entityId()) != null) {
            throw new OpError("name_conflict");
          }
        }
      }
      case "todo" -> {
        row.put("id", op.entityId());
        String name = str(payload.get("name"));
        String typeId = str(payload.get("typeId"));
        if (badName(name, 200) || typeId == null || typeId.isBlank()) {
          throw new OpError("invalid_payload");
        }
        if (typeMapper.findByPk(userId, typeId) == null) {
          throw new OpError("invalid_payload");
        }
        int priority = asInt(payload.get("priority"), -1);
        if (priority < 1 || priority > 4) {
          throw new OpError("invalid_payload");
        }
        String detail = strOr(payload.get("detail"), "");
        if (detail.length() > 2000) {
          throw new OpError("invalid_payload");
        }
        row.put("name", name);
        row.put("typeId", typeId);
        row.put("priority", priority);
        row.put("dueAt", asLongObj(payload.get("dueAt")));
        row.put("detail", detail);
        if (op.completedHlc() != null) {
          row.put("completedAt", asLongObj(payload.get("completedAt")));
          row.put("completedHlc", op.completedHlc());
        } else {
          row.put("completedAt", null);
        }
      }
      case "setting" -> {
        row.put("key", op.entityId());
        String value = str(payload.get("value"));
        if (value == null || value.length() > 1024) {
          throw new OpError("invalid_payload");
        }
        row.put("value", value);
      }
      default -> throw new OpError("invalid_payload");
    }

    if (createDeleted) {
      row.put("deletedAt", asLongObj(payload.get("deletedAt")));
      row.put("deletedHlc", op.deletedHlc());
      row.put("deleteBatchId", op.deleteBatchId());
      String name = str(row.get("name"));
      if (name != null && !name.contains(SEP)) {
        row.put("name", name + SEP + op.entityId());
      }
    }
    row.put("updatedHlc", maxHlc(row));
    return row;
  }

  private String validateTypeParent(String userId, String typeId, String parentId) {
    if (parentId == null) {
      return null;
    }
    if (parentId.equals(typeId)) {
      return "invalid_parent";
    }
    String cur = parentId;
    int depth = 0;
    while (cur != null && depth++ < 100) {
      if (cur.equals(typeId)) {
        return "invalid_parent";
      }
      Map<String, Object> parent = typeMapper.findByPk(userId, cur);
      if (parent == null) {
        return "invalid_parent";
      }
      cur = str(parent.get("parentId"));
    }
    return null;
  }

  // ---------------------------------------------------------------- pull / snapshot

  public ChangesResponse changes(String userId, long afterSeq, int limit) {
    int lim = Math.max(1, Math.min(limit, 200));
    Long last = syncStateMapper.lastSeq(userId);
    long lastSeq = last == null ? 0 : last;
    if (afterSeq > lastSeq) {
      return new ChangesResponse(List.of(), afterSeq, false, true);
    }
    long after = Math.max(afterSeq, 0);
    List<Map<String, Object>> rows = changeLogMapper.listAfter(userId, after, lim);
    List<ChangeItem> items = new ArrayList<>();
    for (Map<String, Object> r : rows) {
      items.add(new ChangeItem(
          ((Number) r.get("seq")).longValue(),
          str(r.get("entity")),
          str(r.get("entityId")),
          str(r.get("op")),
          ((Number) r.get("revision")).longValue(),
          fromJson(str(r.get("payload"))),
          str(r.get("deviceId")),
          ((Number) r.get("changedAt")).longValue()));
    }
    long nextSeq = items.isEmpty() ? after : items.get(items.size() - 1).seq();
    return new ChangesResponse(items, nextSeq, rows.size() == lim, false);
  }

  public SnapshotResponse snapshot(String userId, String entity, String afterId, int limit) {
    if (!ENTITIES.contains(entity)) {
      throw new ApiException(400, "validation_error", "entity 必须是 type/todo/setting");
    }
    int lim = Math.max(1, Math.min(limit, 500));
    List<Map<String, Object>> rows = switch (entity) {
      case "type" -> typeMapper.listPage(userId, afterId, lim);
      case "todo" -> todoMapper.listPage(userId, afterId, lim);
      case "setting" -> settingMapper.listPage(userId, afterId, lim);
      default -> List.of();
    };
    rows.forEach(r -> r.remove("userId"));
    Long last = syncStateMapper.lastSeq(userId);
    long snapshotSeq = last == null ? 0 : last;
    String cursorField = "setting".equals(entity) ? "key" : "id";
    String nextCursor = rows.size() == lim ? str(rows.get(rows.size() - 1).get(cursorField)) : null;
    return new SnapshotResponse(entity, rows, nextCursor, rows.size() < lim, snapshotSeq);
  }

  // ---------------------------------------------------------------- helpers

  private Map<String, Object> load(String userId, String entity, String entityId) {
    return switch (entity) {
      case "type" -> typeMapper.findByPk(userId, entityId);
      case "todo" -> todoMapper.findByPk(userId, entityId);
      case "setting" -> settingMapper.findByPk(userId, entityId);
      default -> null;
    };
  }

  private void insert(String entity, Map<String, Object> row) {
    switch (entity) {
      case "setting" -> settingMapper.insert(row);
      case "todo" -> todoMapper.insert(row);
      default -> typeMapper.insert(row);
    }
  }

  private int casUpdate(String userId, String entity, Map<String, Object> row, long baseRevision) {
    return switch (entity) {
      case "type" -> typeMapper.casUpdate(userId, row, baseRevision);
      case "todo" -> todoMapper.casUpdate(userId, row, baseRevision);
      case "setting" -> settingMapper.casUpdate(userId, row, baseRevision);
      default -> 0;
    };
  }

  /** 按实体删除一行（purge 专用；setting 不支持 purge）。 */
  private void deleteRow(String userId, String entity, String entityId) {
    switch (entity) {
      case "type" -> typeMapper.delete(userId, entityId);
      case "todo" -> todoMapper.delete(userId, entityId);
      default -> throw new IllegalStateException("unsupported purge entity: " + entity);
    }
  }

  private Map<String, Object> changeEntry(String userId, long seq, PushOp op,
                                          Map<String, Object> row, String deviceId, long now) {
    Map<String, Object> payload = new HashMap<>(row);
    payload.remove("userId");
    Map<String, Object> c = new HashMap<>();
    c.put("userId", userId);
    c.put("seq", seq);
    c.put("entity", op.entity());
    c.put("entityId", op.entityId());
    c.put("op", op.op());
    c.put("revision", row.get("revision"));
    c.put("payload", toJson(payload));
    c.put("deviceId", deviceId);
    c.put("changedAt", now);
    return c;
  }

  private static String maxHlc(Map<String, Object> row) {
    return Hlc.max(Hlc.max(str(row.get("contentHlc")), str(row.get("completedHlc"))),
        str(row.get("deletedHlc")));
  }

  private static long rev(Map<String, Object> row) {
    return ((Number) row.get("revision")).longValue();
  }

  private static boolean badName(String name, int maxLen) {
    return name == null || name.isBlank() || name.length() > maxLen || name.contains(SEP);
  }

  private static boolean blank(String s) {
    return s == null || s.isBlank();
  }

  private static boolean tooLong(String s) {
    return s != null && s.length() > 48;
  }

  private static String str(Object v) {
    return v == null ? null : v.toString();
  }

  private static String strOr(Object v, String fallback) {
    return v == null ? fallback : v.toString();
  }

  private static long asLong(Object v, long fallback) {
    return v instanceof Number n ? n.longValue() : fallback;
  }

  private static Long asLongObj(Object v) {
    return v instanceof Number n ? n.longValue() : null;
  }

  private static int asInt(Object v, int fallback) {
    return v instanceof Number n ? n.intValue() : fallback;
  }

  private String toJson(Map<String, Object> payload) {
    try {
      return objectMapper.writeValueAsString(payload);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException("payload 序列化失败", e);
    }
  }

  private Map<String, Object> fromJson(String json) {
    try {
      return objectMapper.readValue(json, new TypeReference<Map<String, Object>>() {
      });
    } catch (JsonProcessingException e) {
      throw new IllegalStateException("payload 反序列化失败", e);
    }
  }

  /** 单条 op 的业务错误（不中断整批）。 */
  private static final class OpError extends RuntimeException {
    final String code;

    OpError(String code) {
      super(code);
      this.code = code;
    }
  }
}
