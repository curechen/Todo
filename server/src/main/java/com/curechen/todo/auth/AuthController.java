package com.curechen.todo.auth;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/auth")
public class AuthController {

  public record RegisterRequest(
      @NotBlank
      @Pattern(regexp = "^[A-Za-z0-9_]{3,24}$", message = "账户名需为 3-24 位字母/数字/下划线")
      String username,
      @NotBlank
      @Size(min = 8, max = 64, message = "密码需为 8-64 位")
      String password,
      @Email(message = "邮箱格式不正确")
      String email) {
  }

  public record LoginRequest(
      @NotBlank String username,
      @NotBlank String password,
      String deviceId,
      String deviceName) {
  }

  public record RefreshRequest(@NotBlank String refreshToken) {
  }

  private final AuthService authService;

  public AuthController(AuthService authService) {
    this.authService = authService;
  }

  @PostMapping("/register")
  @ResponseStatus(HttpStatus.CREATED)
  public AuthService.AuthResult register(@Valid @RequestBody RegisterRequest req) {
    return authService.register(req.username(), req.password(), req.email());
  }

  @PostMapping("/login")
  public AuthService.AuthResult login(@Valid @RequestBody LoginRequest req) {
    return authService.login(req.username(), req.password(), req.deviceId(), req.deviceName());
  }

  @PostMapping("/refresh")
  public AuthService.AuthResult refresh(@Valid @RequestBody RefreshRequest req) {
    return authService.refresh(req.refreshToken());
  }

  @PostMapping("/logout")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  public void logout(@Valid @RequestBody RefreshRequest req) {
    authService.logout(req.refreshToken());
  }
}
