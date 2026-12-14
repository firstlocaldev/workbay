import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { START_LOCK_FILE_NAME, START_LOCK_STALE_MS } from '../src/constants.ts';
import { profilePaths } from '../src/paths.ts';
import { ProfileService, type ServiceDeps } from '../src/profile-service.ts';
import { StartLock } from '../src/start-lock.ts';
import type { Profile } from '../src/profile.ts';

const ID = 'abc123';

test('замок: второй захват того же профиля отказывает, после освобождения — снова можно', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workbay-lock-'));
  try {
    const lock = new StartLock(home);
    const first = await lock.acquire(ID);
    assert.ok(first);
    assert.equal(await lock.acquire(ID), null);
    assert.ok(await lock.acquire('other1'), 'другой профиль не мешает');
    await first();
    assert.ok(await lock.acquire(ID));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('замок: старый замок (запуск завис или процесс убит) не мешает', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workbay-lock-'));
  try {
    const lock = new StartLock(home);
    await lock.acquire(ID);
    const file = path.join(profilePaths(home, ID).dir, START_LOCK_FILE_NAME);
    const old = new Date(Date.now() - START_LOCK_STALE_MS - 1000);
    await utimes(file, old, old);
    assert.ok(await lock.acquire(ID));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('замок: плохой id профиля — отказ, файл вне папок профилей не создаётся', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workbay-lock-'));
  try {
    await assert.rejects(new StartLock(home).acquire('../x'));
    assert.ok(!existsSync(path.join(home, 'x')));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

function serviceWith(running: string[], lock: ServiceDeps['startLock'], calls: string[]): ProfileService {
  const deps = {
    vbox: {
      environment: { warnings: [] },
      listRunningVmNames: async () => running,
      listVmNames: async () => [],
      getVmInfo: async (name: string) => ({ name, state: 'stopped', rawState: 'poweroff', settings: new Map() }),
      applyProfileWindow: async () => { calls.push('window'); },
      verifyProfileIsolation: async () => { calls.push('isolation'); },
      start: async () => { calls.push('vm-start'); return 'started'; },
    },
    gateway: { purgeSeeds: async () => undefined, start: async () => { calls.push('gateway-start'); } },
    images: { list: async () => [] },
    store: { list: async () => [] },
    detectHost: async () => ({ totalMemoryMb: 32768, freeMemoryMb: 16384, cpus: 8, freeDiskGb: 500 }),
    startLock: lock,
  } as unknown as ServiceDeps;
  return new ProfileService(deps, () => undefined);
}

const profile = { id: ID, name: 'Тест', memoryMb: 4096, cpus: 2 } as unknown as Profile;

test('start: профиль уже работает — ничего не перезапускается', async () => {
  const calls: string[] = [];
  const message = await serviceWith([`workbay-${ID}`], undefined, calls).start(profile);
  assert.match(message, /уже запущен/);
  assert.deepEqual(calls, []);
});

test('start: запуск уже идёт (замок занят) — второй не стартует шлюз и ВМ', async () => {
  const calls: string[] = [];
  const message = await serviceWith([], { acquire: async () => null }, calls).start(profile);
  assert.match(message, /уже запускается/);
  assert.deepEqual(calls, []);
});

test('start: замок освобождается и после успешного, и после неудачного запуска', async () => {
  let released = 0;
  const lock = { acquire: async () => async () => { released++; } };
  await serviceWith([], lock, []).start(profile);
  const failing = serviceWith([], lock, []);
  (failing as unknown as { deps: ServiceDeps }).deps.vbox.start = async () => { throw new Error('boom'); };
  await assert.rejects(failing.start(profile));
  assert.equal(released, 2);
});
