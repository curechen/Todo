package com.curechen.todo.sync.mapper;

import java.util.List;
import java.util.Map;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface ChangeLogMapper {

  int insertBatch(@Param("list") List<Map<String, Object>> changes);

  List<Map<String, Object>> listAfter(@Param("userId") String userId,
                                      @Param("afterSeq") long afterSeq,
                                      @Param("limit") int limit);
}
