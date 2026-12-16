package com.curechen.todo.auth;

import io.jsonwebtoken.Claims;
import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.security.Keys;
import java.nio.charset.StandardCharsets;
import java.util.Date;
import javax.crypto.SecretKey;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

@Service
public class JwtService {

  private final SecretKey key;
  private final long accessTtlSeconds;

  public JwtService(@Value("${app.jwt.secret}") String secret,
                    @Value("${app.jwt.access-ttl-seconds}") long accessTtlSeconds) {
    this.key = Keys.hmacShaKeyFor(secret.getBytes(StandardCharsets.UTF_8));
    this.accessTtlSeconds = accessTtlSeconds;
  }

  public String issueAccessToken(String userId, String username) {
    long now = System.currentTimeMillis();
    return Jwts.builder()
        .subject(userId)
        .claim("username", username)
        .issuedAt(new Date(now))
        .expiration(new Date(now + accessTtlSeconds * 1000))
        .signWith(key)
        .compact();
  }

  /** 校验签名与有效期，失败抛 JwtException / IllegalArgumentException。 */
  public Claims parse(String token) {
    return Jwts.parser().verifyWith(key).build().parseSignedClaims(token).getPayload();
  }

  public long getAccessTtlSeconds() {
    return accessTtlSeconds;
  }
}
