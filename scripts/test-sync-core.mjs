import assert from 'node:assert/strict';
import test from 'node:test';

import { decodeDeletedName, encodeDeletedName } from '../src/lib/deleted-name.ts';
import { advanceHlcState, formatHlc, maxHlc } from '../src/sync/hlc.ts';

test('formatHlc 固定宽度，字典序即时间顺序', () => {
  const earlier = formatHlc(1797585193980, 0, 'fd8c41fc');
  const later = formatHlc(1797585193980, 1, 'fd8c41fc');

  assert.equal(earlier.length, 30);
  assert.ok(earlier < later);
  assert.equal(formatHlc(1, 2, 'abcdefgh'), '0000000000000001-0002-abcdefgh');
});

test('advanceHlcState 同一毫秒内递增计数，时间前进时归零', () => {
  assert.deepEqual(advanceHlcState({ physical: 1000, counter: 0 }, 1000), {
    physical: 1000,
    counter: 1,
  });
  assert.deepEqual(advanceHlcState({ physical: 1000, counter: 5 }, 999), {
    physical: 1000,
    counter: 6,
  });
  assert.deepEqual(advanceHlcState({ physical: 1000, counter: 5 }, 2000), {
    physical: 2000,
    counter: 0,
  });
});

test('advanceHlcState 计数溢出时借用下一毫秒', () => {
  assert.deepEqual(advanceHlcState({ physical: 1000, counter: 9999 }, 1000), {
    physical: 1001,
    counter: 0,
  });
});

test('maxHlc 忽略 null/undefined 并返回最大值', () => {
  const first = formatHlc(1000, 0, 'aaaaaaaa');
  const second = formatHlc(1000, 1, 'aaaaaaaa');

  assert.equal(maxHlc(null, first, undefined, second, ''), second);
  assert.equal(maxHlc(null, undefined), '');
});

test('软删除名称编码后可还原，且不会重复追加', () => {
  const encoded = encodeDeletedName('公司', 'preset-company');

  assert.equal(encoded.includes('\u001F'), true);
  assert.equal(decodeDeletedName(encoded), '公司');
  assert.equal(encodeDeletedName(encoded, 'preset-company'), encoded);
  assert.equal(decodeDeletedName('普通名称'), '普通名称');
});
