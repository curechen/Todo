package com.curechen.todo.sync.mapper;

import java.util.List;
import java.util.Map;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface TodoMapper {

  Map<String, Object> findByPk(@Param("userId") String userId, @Param("id") String id);

  int insert(@Param("r") Map<String, Object> row);

  int casUpdate(@Param("userId") String userId,
                @Param("r") Map<String, Object> row,
                @Param("baseRevision") long baseRevision);

  int delete(@Param("userId") String userId, @Param("id") String id);

  int countByType(@Param("userId") String userId, @Param("typeId") String typeId);

  List<Map<String, Object>> listPage(@Param("userId") String userId,
                                     @Param("afterId") String afterId,
                                     @Param("limit") int limit);
}
