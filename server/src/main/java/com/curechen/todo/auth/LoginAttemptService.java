package com.curechen.todo.auth;

import com.curechen.todo.common.ApiException;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.stereotype.Service;

/**
 * 登录失败锁定（内存版，单实例够用）：连续失败 5 次锁定 15 分钟。
 * 多实例部署时换 Redis。
 */
@Service
public class LoginAttemptService {

  private static final int MAX_FAILURES = 5;
  private static final long LOCK_MILLIS = 15 * 60 * 1000L;

  /** usernameLower -> [失败次数, 锁定截止时间戳] */
  private final Map<String, long[]> attempts = new ConcurrentHashMap<>();

  public void check(String usernameLower) {
    long[] a = attempts.get(usernameLower);
    if (a != null && a[1] > System.currentTimeMillis()) {
      throw new ApiException(423, "account_locked", "失败次数过多，账户已临时锁定，请稍后再试");
    }
  }

  public void onFailure(String usernameLower) {
    attempts.compute(usernameLower, (k, a) -> {
      long now = System.currentTimeMillis();
      if (a == null || (a[1] > 0 && a[1] <= now)) {
        return new long[]{1, 0};
      }
      long failures = a[0] + 1;
      long lockedUntil = failures >= MAX_FAILURES ? now + LOCK_MILLIS : 0;
      return new long[]{failures, lockedUntil};
    });
  }

  public void onSuccess(String usernameLower) {
    attempts.remove(usernameLower);
  }
}
