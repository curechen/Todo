package com.curechen.todo.auth.mapper;

import java.util.Map;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface UserMapper {

  int insert(@Param("u") Map<String, Object> user);

  Map<String, Object> findByUsernameLower(@Param("usernameLower") String usernameLower);

  Map<String, Object> findById(@Param("id") String id);

  int updateLastLogin(@Param("id") String id, @Param("now") long now);
}
