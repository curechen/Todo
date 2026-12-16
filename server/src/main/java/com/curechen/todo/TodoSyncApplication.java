package com.curechen.todo;

import org.mybatis.spring.annotation.MapperScan;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
@MapperScan({"com.curechen.todo.auth.mapper", "com.curechen.todo.sync.mapper"})
public class TodoSyncApplication {

  public static void main(String[] args) {
    SpringApplication.run(TodoSyncApplication.class, args);
  }
}
