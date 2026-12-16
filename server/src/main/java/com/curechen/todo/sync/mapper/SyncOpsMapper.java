package com.curechen.todo.sync.mapper;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface SyncOpsMapper {

  /** op_id 是否已应用过（幂等重放检查）。 */
  Integer exists(@Param("userId") String userId, @Param("opId") String opId);

  /** INSERT IGNORE：返回 0 表示 op_id 已应用过（幂等）。 */
  int insertIgnore(@Param("userId") String userId, @Param("opId") String opId, @Param("now") long now);
}
