/** HLC 时钟状态：物理毫秒 + 同一毫秒内的计数。 */
export interface HlcState {
  physical: number;
  counter: number;
}

/**
 * 格式化 HLC 字符串。
 * 固定宽度保证可以直接用字符串字典序比较大小，格式与 Java 端一致：
 * 16 位物理毫秒 - 4 位计数 - 8 位设备短 id。
 */
export function formatHlc(physical: number, count: number, shortDeviceId: string): string {
  const physicalPart = String(physical).padStart(16, '0');
  const counterPart = String(count).padStart(4, '0');
  return `${physicalPart}-${counterPart}-${shortDeviceId}`;
}

/**
 * 根据当前时间推进 HLC 状态。
 * 时间前进则计数归零；时间相同或回拨则递增计数；计数溢出时借用下一毫秒，
 * 保证新生成的 HLC 在字典序上一定大于上一次的值。
 */
export function advanceHlcState(state: HlcState, now: number): HlcState {
  if (now > state.physical) {
    return { physical: now, counter: 0 };
  }

  const counter = state.counter + 1;
  if (counter > 9999) {
    return { physical: state.physical + 1, counter: 0 };
  }

  return { physical: state.physical, counter };
}

/** 返回多个 HLC 中最大的一个，null / undefined 视为不存在。 */
export function maxHlc(...values: Array<string | null | undefined>): string {
  let result = '';
  for (const value of values) {
    if (value != null && value > result) {
      result = value;
    }
  }
  return result;
}
