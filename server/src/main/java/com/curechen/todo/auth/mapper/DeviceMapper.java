package com.curechen.todo.auth.mapper;

import java.util.Map;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface DeviceMapper {

  int upsert(@Param("d") Map<String, Object> device);
}
