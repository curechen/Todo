package com.curechen.todo.common;

import java.util.concurrent.atomic.AtomicInteger;

/**
 * 混合逻辑时钟（HLC）。格式固定宽度：16 位物理毫秒 - 4 位计数 - 8 位设备短 id，
 * 因此可以直接用字符串字典序比较大小。
 */
public final class Hlc {

  private static final AtomicInteger COUNTER = new AtomicInteger();
  private static long lastPhysical = 0;

  private Hlc() {
  }

  /** a 是否严格晚于 b（null 视为最早）。 */
  public static boolean gt(String a, String b) {
    return a != null && (b == null || a.compareTo(b) > 0);
  }

  /** null 安全的最大值。 */
  public static String max(String a, String b) {
    if (a == null) {
      return b;
    }
    if (b == null) {
      return a;
    }
    return a.compareTo(b) >= 0 ? a : b;
  }

  /** 服务端生成 HLC（账户初始化等场景），deviceShort 固定 8 位。 */
  public static synchronized String next(String deviceShort) {
    long now = System.currentTimeMillis();
    if (now > lastPhysical) {
      lastPhysical = now;
      COUNTER.set(0);
    }
    int c = COUNTER.incrementAndGet();
    return String.format("%016d-%04d-%s", lastPhysical, c, deviceShort);
  }
}
