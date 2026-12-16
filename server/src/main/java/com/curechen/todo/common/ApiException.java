package com.curechen.todo.common;

/** 带 HTTP 状态码与业务错误码的异常，由 GlobalExceptionHandler 统一转 JSON。 */
public class ApiException extends RuntimeException {

  private final int status;
  private final String code;

  public ApiException(int status, String code, String message) {
    super(message);
    this.status = status;
    this.code = code;
  }

  public int getStatus() {
    return status;
  }

  public String getCode() {
    return code;
  }
}
