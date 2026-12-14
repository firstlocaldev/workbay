import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickProfileResources } from '../src/host-resources.ts';
import { ProfileError } from '../src/errors.ts';

const GB = 1024;

test('64 ГБ хоста: 25% = 16 ГБ профилю', () => {
  const r = pickProfileResources({ memoryMb: 64 * GB, freeDiskGb: 300, cpus: 16 });
  assert.equal(r.memoryMb, 16 * GB);
  assert.equal(r.cpus, 4);
});

test('16 ГБ хоста: 25% = 4 ГБ (минимум)', () => {
  assert.equal(pickProfileResources({ memoryMb: 16 * GB, freeDiskGb: 300, cpus: 8 }).memoryMb, 4 * GB);
});

test('8 ГБ хоста: минимум 4 ГБ важнее 25%', () => {
  assert.equal(pickProfileResources({ memoryMb: 8 * GB, freeDiskGb: 300, cpus: 4 }).memoryMb, 4 * GB);
});

test('память не превышает 25% хоста (если не минимум) и кратна шагу', () => {
  for (const hostGb of [20, 24, 32, 48, 96, 128]) {
    const r = pickProfileResources({ memoryMb: hostGb * GB, freeDiskGb: 300, cpus: 8 });
    assert.ok(r.memoryMb <= hostGb * GB * 0.25);
    assert.ok(r.memoryMb >= 4 * GB);
    assert.equal(r.memoryMb % 256, 0);
  }
});

test('ядер минимум 2', () => {
  assert.equal(pickProfileResources({ memoryMb: 16 * GB, freeDiskGb: 300, cpus: 2 }).cpus, 2);
});

test('мало памяти хоста — понятная ошибка', () => {
  assert.throws(() => pickProfileResources({ memoryMb: 4 * GB, freeDiskGb: 300, cpus: 4 }), (e: unknown) => e instanceof ProfileError && /памят/i.test(e.message));
});

test('мало места на диске — понятная ошибка', () => {
  assert.throws(() => pickProfileResources({ memoryMb: 32 * GB, freeDiskGb: 10, cpus: 8 }), (e: unknown) => e instanceof ProfileError && /мест|диск/i.test(e.message));
});

test('мусорные данные хоста отвергаются', () => {
  assert.throws(() => pickProfileResources({ memoryMb: NaN, freeDiskGb: 300, cpus: 8 }), ProfileError);
  assert.throws(() => pickProfileResources({ memoryMb: 32 * GB, freeDiskGb: -1, cpus: 8 }), ProfileError);
});
