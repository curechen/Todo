package com.curechen.todo.sync.mapper;

import java.util.List;
import java.util.Map;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface TypeMapper {

  Map<String, Object> findByPk(@Param("userId") String userId, @Param("id") String id);

  Map<String, Object> findLiveByName(@Param("userId") String userId,
                                     @Param("parentKey") String parentKey,
                                     @Param("name") String name,
                                     @Param("excludeId") String excludeId);

  int insert(@Param("r") Map<String, Object> row);

  int casUpdate(@Param("userId") String userId,
                @Param("r") Map<String, Object> row,
                @Param("baseRevision") long baseRevision);

  int delete(@Param("userId") String userId, @Param("id") String id);

  int countChildren(@Param("userId") String userId, @Param("id") String id);

  List<Map<String, Object>> listPage(@Param("userId") String userId,
                                     @Param("afterId") String afterId,
                                     @Param("limit") int limit);
}
