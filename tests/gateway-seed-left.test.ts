import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VBoxGatewayService } from '../src/gateway-service.ts';
import { profilePaths } from '../src/paths.ts';
import type { Profile } from '../src/profile.ts';

// Аудит безопасности: seed с паролем не должен переживать прерванный запуск.

function fixture(state: 'running' | 'stopped') {
  const home = mkdtempSync(join(tmpdir(), 'workbay-left-'));
  const id = 'abcdefghij';
  const paths = profilePaths(home, id);
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.gatewaySeedFile, 'SEED-WITH-PASSWORD'); // остаток прерванного запуска
  const calls: string[] = [];
  const vbox = {
    getVmInfo: async () => ({ name: '', state, rawState: state, settings: new Map() }),
    createGatewayVm: async () => {},
    attachGatewaySeed: async () => { calls.push('attach'); },
    detachGatewaySeed: async () => { calls.push('detach'); return 'plain' as const; },
    start: async () => { calls.push('start'); return 'started' as const; },
    stop: async () => { calls.push('stop'); },
  };
  const service = new VBoxGatewayService({ vbox: vbox as never, home, vmsFolder: home });
  const profile = { id, proxy: { scheme: 'socks5', host: '203.0.113.1', port: 1080, username: 'u', password: 'p' } } as unknown as Profile;
  return { service, profile, paths, calls, home };
}

test('start при работающем шлюзе: остаток seed отсоединяется и удаляется до раннего выхода', async () => {
  const f = fixture('running');
  await f.service.start(f.profile);
  assert.equal(existsSync(f.paths.gatewaySeedFile), false);
  assert.ok(f.calls.includes('detach'));
  assert.ok(!f.calls.includes('start'));
});

test('purgeSeeds: убирает остатки seed у ВСЕХ профилей', async () => {
  const f = fixture('stopped');
  const other = profilePaths(f.home, 'zzzzzzzzzz');
  mkdirSync(other.dir, { recursive: true });
  writeFileSync(other.gatewaySeedFile, 'SEED-2');
  await f.service.purgeSeeds();
  assert.equal(existsSync(f.paths.gatewaySeedFile), false);
  assert.equal(existsSync(other.gatewaySeedFile), false);
});

test('SIGINT во время start: seed отсоединяется и удаляется, процесс завершается кодом 130', async () => {
  const f = fixture('stopped');
  let exitCode: number | undefined;
  const exited = new Promise<void>((resolve) => {
    (f.service as unknown as { deps: { exit: (c: number) => void } }).deps.exit = (c) => { exitCode = c; resolve(); };
  });
  // Шлюз «никогда не готов»: ждём, пока придёт сигнал.
  (f.service as unknown as { deps: { readyTimeoutMs: number; pollIntervalMs: number } }).deps.readyTimeoutMs = 10_000;
  (f.service as unknown as { deps: { pollIntervalMs: number } }).deps.pollIntervalMs = 5;
  const running = f.service.start(f.profile).catch(() => undefined);
  // Ждём, пока start дойдёт до ожидания (сборка seed занимает время) — признак: seed подключён.
  for (let i = 0; i < 500 && !f.calls.includes('start'); i++) await new Promise((r) => setTimeout(r, 10));
  process.emit('SIGINT');
  await exited;
  await running;
  assert.equal(exitCode, 130);
  assert.equal(existsSync(f.paths.gatewaySeedFile), false);
  assert.ok(f.calls.includes('detach'));
});
