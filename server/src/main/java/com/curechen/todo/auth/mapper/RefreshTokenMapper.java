package com.curechen.todo.auth.mapper;

import java.util.Map;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface RefreshTokenMapper {

  int insert(@Param("t") Map<String, Object> token);

  Map<String, Object> findByHash(@Param("tokenHash") String tokenHash);

  int revokeById(@Param("id") String id, @Param("now") long now);

  int revokeAllByUser(@Param("userId") String userId, @Param("now") long now);
}
