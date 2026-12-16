package com.curechen.todo.sync;

import com.curechen.todo.common.Hlc;
import com.curechen.todo.sync.mapper.ChangeLogMapper;
import com.curechen.todo.sync.mapper.SettingMapper;
import com.curechen.todo.sync.mapper.SyncStateMapper;
import com.curechen.todo.sync.mapper.TypeMapper;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * 新账户初始化：4 个预置类型 + 3 个账户级设置 + 同步游标，
 * 全部写入 change log，让首台设备通过 pull 拿到。
 * 在注册事务内调用（加入外层事务）。
 */
@Service
public class AccountInitService {

  private static final String SERVER_DEVICE = "server00";

  private final TypeMapper typeMapper;
  private final SettingMapper settingMapper;
  private final SyncStateMapper syncStateMapper;
  private final ChangeLogMapper changeLogMapper;
  private final ObjectMapper objectMapper;

  public AccountInitService(TypeMapper typeMapper, SettingMapper settingMapper,
                            SyncStateMapper syncStateMapper, ChangeLogMapper changeLogMapper,
                            ObjectMapper objectMapper) {
    this.typeMapper = typeMapper;
    this.settingMapper = settingMapper;
    this.syncStateMapper = syncStateMapper;
    this.changeLogMapper = changeLogMapper;
    this.objectMapper = objectMapper;
  }

  @Transactional(rollbackFor = Exception.class)
  public void initialize(String userId, long now) {
    syncStateMapper.insert(userId);
    long seq = syncStateMapper.lockLastSeq(userId);
    List<Map<String, Object>> changes = new ArrayList<>();

    // 与 App src/db/seed.ts 的预置类型保持一致；父类型先插入（外键）
    String[][] presets = {
        {"preset-company", null, "公司", "briefcase", "0"},
        {"preset-self", null, "自我提升", "sparkles", "1"},
        {"preset-reading", "preset-self", "阅读", "book-open", "0"},
        {"preset-fitness", "preset-self", "健身", "dumbbell", "1"},
    };
    for (String[] p : presets) {
      String hlc = Hlc.next(SERVER_DEVICE);
      Map<String, Object> row = new HashMap<>();
      row.put("userId", userId);
      row.put("id", p[0]);
      row.put("parentId", p[1]);
      row.put("name", p[2]);
      row.put("icon", p[3]);
      row.put("sortOrder", Long.parseLong(p[4]));
      row.put("createdAt", now);
      row.put("updatedAt", now);
      row.put("deletedAt", null);
      row.put("deleteBatchId", null);
      row.put("revision", 1L);
      row.put("contentHlc", hlc);
      row.put("deletedHlc", null);
      row.put("updatedHlc", hlc);
      row.put("updatedBy", userId);
      typeMapper.insert(row);
      changes.add(change(userId, ++seq, "type", p[0], row, now));
    }

    String[][] defaults = {
        {"reminders_enabled", "true"},
        {"daily_summary_time", "10:00"},
        {"sort_mode", "priority_desc"},
    };
    for (String[] s : defaults) {
      String hlc = Hlc.next(SERVER_DEVICE);
      Map<String, Object> row = new HashMap<>();
      row.put("userId", userId);
      row.put("key", s[0]);
      row.put("value", s[1]);
      row.put("updatedAt", now);
      row.put("revision", 1L);
      row.put("contentHlc", hlc);
      row.put("updatedHlc", hlc);
      row.put("updatedBy", userId);
      settingMapper.insert(row);
      changes.add(change(userId, ++seq, "setting", s[0], row, now));
    }

    changeLogMapper.insertBatch(changes);
    syncStateMapper.updateLastSeq(userId, seq);
  }

  private Map<String, Object> change(String userId, long seq, String entity, String entityId,
                                     Map<String, Object> row, long now) {
    Map<String, Object> payload = new HashMap<>(row);
    payload.remove("userId");
    Map<String, Object> c = new HashMap<>();
    c.put("userId", userId);
    c.put("seq", seq);
    c.put("entity", entity);
    c.put("entityId", entityId);
    c.put("op", "upsert");
    c.put("revision", row.get("revision"));
    c.put("payload", toJson(payload));
    c.put("deviceId", null);
    c.put("changedAt", now);
    return c;
  }

  private String toJson(Map<String, Object> payload) {
    try {
      return objectMapper.writeValueAsString(payload);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException("payload 序列化失败", e);
    }
  }
}
