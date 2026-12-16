package com.curechen.todo.auth;

import com.curechen.todo.auth.mapper.DeviceMapper;
import com.curechen.todo.auth.mapper.RefreshTokenMapper;
import com.curechen.todo.auth.mapper.UserMapper;
import com.curechen.todo.common.ApiException;
import com.curechen.todo.common.Ids;
import com.curechen.todo.sync.AccountInitService;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Locale;
import java.util.Map;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class AuthService {

  public record AuthResult(String userId, String username, String accessToken,
                           String refreshToken, long expiresIn) {
  }

  private final UserMapper userMapper;
  private final RefreshTokenMapper refreshTokenMapper;
  private final DeviceMapper deviceMapper;
  private final PasswordEncoder passwordEncoder;
  private final JwtService jwtService;
  private final LoginAttemptService loginAttempts;
  private final AccountInitService accountInit;
  private final long refreshTtlSeconds;
  private final SecureRandom random = new SecureRandom();

  public AuthService(UserMapper userMapper, RefreshTokenMapper refreshTokenMapper,
                     DeviceMapper deviceMapper, PasswordEncoder passwordEncoder,
                     JwtService jwtService, LoginAttemptService loginAttempts,
                     AccountInitService accountInit,
                     @Value("${app.jwt.refresh-ttl-seconds}") long refreshTtlSeconds) {
    this.userMapper = userMapper;
    this.refreshTokenMapper = refreshTokenMapper;
    this.deviceMapper = deviceMapper;
    this.passwordEncoder = passwordEncoder;
    this.jwtService = jwtService;
    this.loginAttempts = loginAttempts;
    this.accountInit = accountInit;
    this.refreshTtlSeconds = refreshTtlSeconds;
  }

  @Transactional(rollbackFor = Exception.class)
  public AuthResult register(String username, String password, String email) {
    String usernameLower = username.toLowerCase(Locale.ROOT);
    String normalizedEmail = (email == null || email.isBlank()) ? null : email.trim();
    long now = System.currentTimeMillis();
    String userId = Ids.uuid();

    Map<String, Object> user = new HashMap<>();
    user.put("id", userId);
    user.put("username", username);
    user.put("usernameLower", usernameLower);
    user.put("passwordHash", passwordEncoder.encode(password));
    user.put("email", normalizedEmail);
    user.put("emailLower", normalizedEmail == null ? null : normalizedEmail.toLowerCase(Locale.ROOT));
    user.put("status", "active");
    user.put("createdAt", now);
    user.put("updatedAt", now);
    try {
      userMapper.insert(user);
    } catch (DuplicateKeyException e) {
      throw new ApiException(409, "username_taken", "账户名或邮箱已被占用");
    }

    accountInit.initialize(userId, now);
    return issueTokens(userId, username, null, now);
  }

  @Transactional(rollbackFor = Exception.class)
  public AuthResult login(String username, String password, String deviceId, String deviceName) {
    String usernameLower = username.toLowerCase(Locale.ROOT);
    loginAttempts.check(usernameLower);

    Map<String, Object> user = userMapper.findByUsernameLower(usernameLower);
    if (user == null || !passwordEncoder.matches(password, (String) user.get("passwordHash"))) {
      loginAttempts.onFailure(usernameLower);
      throw new ApiException(401, "invalid_credentials", "账户名或密码错误");
    }
    if (!"active".equals(user.get("status"))) {
      throw new ApiException(403, "account_disabled", "账户已停用");
    }
    loginAttempts.onSuccess(usernameLower);

    String userId = (String) user.get("id");
    long now = System.currentTimeMillis();
    userMapper.updateLastLogin(userId, now);
    if (deviceId != null && !deviceId.isBlank()) {
      upsertDevice(deviceId, userId, deviceName, now);
    }
    return issueTokens(userId, (String) user.get("username"), deviceId, now);
  }

  // noRollbackFor：重用检测时的「吊销全部会话」必须提交，
  // 不能随随后抛出的 401 ApiException 一起回滚。
  // refresh 中其余 ApiException 抛出点之前都没有写操作，安全。
  @Transactional(rollbackFor = Exception.class, noRollbackFor = ApiException.class)
  public AuthResult refresh(String refreshToken) {
    long now = System.currentTimeMillis();
    Map<String, Object> token = refreshTokenMapper.findByHash(sha256(refreshToken));
    if (token == null) {
      throw new ApiException(401, "invalid_refresh", "refresh token 无效");
    }
    if (token.get("revokedAt") != null) {
      // 已吊销的 token 被再次使用：视为泄露，吊销该用户全部会话
      refreshTokenMapper.revokeAllByUser((String) token.get("userId"), now);
      throw new ApiException(401, "refresh_reuse", "refresh token 已失效，请重新登录");
    }
    if (((Number) token.get("expiresAt")).longValue() < now) {
      throw new ApiException(401, "refresh_expired", "登录已过期，请重新登录");
    }
    String userId = (String) token.get("userId");
    Map<String, Object> user = userMapper.findById(userId);
    if (user == null || !"active".equals(user.get("status"))) {
      throw new ApiException(401, "account_disabled", "账户已停用");
    }
    refreshTokenMapper.revokeById((String) token.get("id"), now);
    return issueTokens(userId, (String) user.get("username"), (String) token.get("deviceId"), now);
  }

  @Transactional(rollbackFor = Exception.class)
  public void logout(String refreshToken) {
    Map<String, Object> token = refreshTokenMapper.findByHash(sha256(refreshToken));
    if (token != null) {
      refreshTokenMapper.revokeById((String) token.get("id"), System.currentTimeMillis());
    }
  }

  private void upsertDevice(String deviceId, String userId, String deviceName, long now) {
    Map<String, Object> device = new HashMap<>();
    device.put("id", deviceId);
    device.put("userId", userId);
    device.put("name", deviceName == null || deviceName.isBlank() ? "Android" : deviceName);
    device.put("platform", "android");
    device.put("lastSeenAt", now);
    device.put("createdAt", now);
    deviceMapper.upsert(device);
  }

  private AuthResult issueTokens(String userId, String username, String deviceId, long now) {
    String access = jwtService.issueAccessToken(userId, username);
    byte[] raw = new byte[32];
    random.nextBytes(raw);
    String refresh = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);

    Map<String, Object> token = new HashMap<>();
    token.put("id", Ids.uuid());
    token.put("userId", userId);
    token.put("tokenHash", sha256(refresh));
    token.put("deviceId", deviceId);
    token.put("expiresAt", now + refreshTtlSeconds * 1000);
    token.put("createdAt", now);
    refreshTokenMapper.insert(token);

    return new AuthResult(userId, username, access, refresh, jwtService.getAccessTtlSeconds());
  }

  private static String sha256(String value) {
    try {
      MessageDigest digest = MessageDigest.getInstance("SHA-256");
      return HexFormat.of().formatHex(digest.digest(value.getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }
}
