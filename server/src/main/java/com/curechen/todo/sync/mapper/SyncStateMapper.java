package com.curechen.todo.sync.mapper;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface SyncStateMapper {

  int insert(@Param("userId") String userId);

  /** push 事务内行锁：保证同一用户 seq 顺序 == 提交顺序。必须在事务中调用。 */
  Long lockLastSeq(@Param("userId") String userId);

  Long lastSeq(@Param("userId") String userId);

  int updateLastSeq(@Param("userId") String userId, @Param("seq") long seq);
}
