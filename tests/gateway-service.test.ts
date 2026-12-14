import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GATEWAY_FAILED_MARKER, GATEWAY_READY_MARKER } from '../src/constants.ts';
import { ProfileError } from '../src/errors.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { gatewayBaseIsoName, readLogTail, sanitizeDiagnostics, VBoxGatewayService, type GatewayServiceDeps } from '../src/gateway-service.ts';
import type { GatewayInput } from '../src/gateway-input.ts';
import { profilePaths } from '../src/paths.ts';
import type { Profile } from '../src/profile.ts';
import { parseProxy } from '../src/proxy.ts';
import { createSeededRng } from '../src/rng.ts';

const PASSWORD = 'Sup3r-S3cret-Pass';
const ID = 'abc123';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-gws-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

function makeProfile(extra: Partial<Profile> = {}): Profile {
  return {
    id: ID,
    name: 'Тест',
    proxy: parseProxy(`socks5://user:${PASSWORD}@203.0.113.7:1080`),
    fingerprint: generateFingerprint(createSeededRng('gw-service')),
    imageId: 'workbay-template',
    memoryMb: 4096,
    cpus: 2,
    createdAt: '2026-12-13T00:00:00.000Z',
    ...extra,
  };
}

interface Harness {
  service: VBoxGatewayService;
  home: string;
  profile: Profile;
  calls: string[];
  seedInputs: GatewayInput[];
  paths: ReturnType<typeof profilePaths>;
  seedExistedAtAttach: boolean[];
  seedExistedAtStart: boolean[];
}

interface HarnessOptions {
  /** Что «шлюз» пишет в COM1 после старта. */
  log?: string;
  /** Шлюз уже работает до старта. */
  alreadyRunning?: boolean;
  /** Шлюз выключен с сохранённым состоянием (saved): VirtualBox не даёт менять его диски. */
  savedState?: boolean;
  /** После старта шлюз сразу оказывается выключенным. */
  diesAfterStart?: boolean;
  failOn?: string;
  buildSeedFails?: boolean;
  timeoutMs?: number;
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const home = await mkdtemp(path.join(root, 'h-'));
  const profile = makeProfile();
  const paths = profilePaths(home, ID);
  await mkdir(paths.dir, { recursive: true });
  const calls: string[] = [];
  const seedInputs: GatewayInput[] = [];
  const seedExistedAtAttach: boolean[] = [];
  const seedExistedAtStart: boolean[] = [];
  const fail = (name: string) => {
    if (options.failOn === name) throw new ProfileError('vbox-failed', 'VirtualBox не выполнил команду.');
  };
  let running = options.alreadyRunning === true;
  let saved = options.savedState === true;
  const deps: GatewayServiceDeps = {
    home,
    vmsFolder: path.join(home, 'vms'),
    vbox: {
      createGatewayVm: async (o) => {
        calls.push(`createGatewayVm ${o.id} ${path.basename(o.alpineIso)} ${path.basename(o.baseIso)} ${o.logFile === paths.gatewayLogFile}`);
      },
      attachGatewaySeed: async (id, seed) => {
        calls.push(`attach ${id}`);
        seedExistedAtAttach.push(existsSync(seed));
        fail('attach');
      },
      detachGatewaySeed: async (id) => {
        calls.push(`detach ${id}`);
        fail('detach');
        return 'plain';
      },
      start: async (name, mode) => {
        calls.push(`start ${name} ${mode}`);
        seedExistedAtStart.push(existsSync(paths.gatewaySeedFile));
        fail('start');
        running = options.diesAfterStart !== true;
        if (options.log !== undefined) await writeFile(paths.gatewayLogFile, options.log);
        return 'started';
      },
      stop: async (name, mode) => {
        calls.push(`stop ${name} ${mode}`);
      },
      discardSavedState: async (name) => {
        calls.push(`discard ${name}`);
        saved = false;
      },
      getVmInfo: async (name) => ({
        name,
        state: running ? 'running' : saved ? 'saved' : 'stopped',
        rawState: running ? 'running' : saved ? 'saved' : 'poweroff',
        settings: new Map(),
      }),
    },
    buildBase: async (cacheDir, baseIsoPath) => {
      calls.push('buildBase');
      await writeFile(path.join(cacheDir, 'alpine-virt-3.25.0-x86_64.iso'), 'alpine');
      await writeFile(baseIsoPath, 'base');
      return { alpineIso: path.join(cacheDir, 'alpine-virt-3.25.0-x86_64.iso'), baseIso: baseIsoPath };
    },
    buildSeed: async (input, seedPath) => {
      calls.push('buildSeed');
      seedInputs.push(input);
      if (options.buildSeedFails) throw new ProfileError('iso-failed', 'Не удалось собрать образ ISO.');
      await writeFile(seedPath, `overlay with ${PASSWORD}`);
    },
    resolveInput: async (input) => input,
    alpineSha256: createHash('sha256').update('alpine').digest('hex'),
    readyTimeoutMs: options.timeoutMs ?? 400,
    pollIntervalMs: 5,
  };
  return { service: new VBoxGatewayService(deps), home, profile, calls, seedInputs, paths, seedExistedAtAttach, seedExistedAtStart };
}

// ---- общие образы ----

test('образы строятся один раз и кэшируются; имя «базы» несёт версии', async () => {
  const h = await harness();
  const first = await h.service.ensureImages();
  const second = await h.service.ensureImages();
  assert.deepEqual(first, second);
  assert.equal(h.calls.filter((c) => c === 'buildBase').length, 1);
  assert.equal(path.basename(first.baseIso), gatewayBaseIsoName());
  assert.match(gatewayBaseIsoName(), /^workbay-gw-base-\d+\.\d+\.\d+-\d+\.\d+\.\d+\.iso$/);
  assert.ok(existsSync(first.baseIso) && existsSync(first.alpineIso));
  assert.ok(!existsSync(`${first.baseIso}.part`));
});

test('кэш: подменённый Alpine ISO или «база» обнаруживается по хэшу при использовании', async () => {
  const h = await harness();
  const images = await h.service.ensureImages();
  const fresh = (): VBoxGatewayService => new VBoxGatewayService((h.service as unknown as { deps: GatewayServiceDeps }).deps);
  await fresh().ensureImages();
  await writeFile(images.baseIso, 'tampered');
  await assert.rejects(fresh().ensureImages(), (e: unknown) => e instanceof ProfileError && e.code === 'hash-mismatch');
  await writeFile(images.baseIso, 'base');
  await writeFile(images.alpineIso, 'tampered');
  await assert.rejects(fresh().ensureImages(), (e: unknown) => e instanceof ProfileError && e.code === 'hash-mismatch');
});

test('два одновременных запроса образов — одна сборка', async () => {
  const h = await harness();
  await Promise.all([h.service.ensureImages(), h.service.ensureImages()]);
  assert.equal(h.calls.filter((c) => c === 'buildBase').length, 1);
});

test('нет сети: понятная ошибка, недостроенный ISO не принимается за кэш, повтор собирает заново', async () => {
  const h = await harness();
  let fails = true;
  const deps = (h.service as unknown as { deps: GatewayServiceDeps }).deps;
  const original = deps.buildBase!;
  deps.buildBase = async (cacheDir, out) => {
    if (fails) {
      await writeFile(out, 'half');
      throw new TypeError('fetch failed');
    }
    return original(cacheDir, out);
  };
  const service = new VBoxGatewayService(deps);
  await assert.rejects(service.ensureImages(), (e: unknown) => e instanceof ProfileError && /интернет/.test(e.message) && !/fetch/.test(e.message));
  const cacheDir = path.join(h.home, 'gateway-cache');
  assert.deepEqual((await readdir(cacheDir)).filter((f) => f.endsWith('.part') || f.startsWith('workbay-gw-base')), []);
  fails = false;
  await service.ensureImages();
  assert.equal(h.calls.filter((c) => c === 'buildBase').length, 1);
});

test('ошибка проверки контрольной суммы не маскируется под «нет сети»', async () => {
  const h = await harness();
  const deps = (h.service as unknown as { deps: GatewayServiceDeps }).deps;
  deps.buildBase = async () => {
    throw new ProfileError('hash-mismatch', 'Контрольная сумма скачанного файла не совпала: файл не используем.');
  };
  await assert.rejects(new VBoxGatewayService(deps).ensureImages(), /Контрольная сумма/);
});

test('create: ВМ шлюза создаётся из кэшированных образов, лог — в папке профиля', async () => {
  const h = await harness();
  await h.service.create(h.profile);
  assert.ok(h.calls.includes(`createGatewayVm ${ID} alpine-virt-3.25.0-x86_64.iso ${gatewayBaseIsoName()} true`));
});

// ---- старт ----

test('start: seed собирается, подключается, шлюз стартует headless, после READY seed отсоединяется и файл удаляется', async () => {
  const h = await harness({ log: `boot...\n${GATEWAY_READY_MARKER}\n` });
  await h.service.start(h.profile);
  assert.deepEqual(h.calls, ['buildSeed', `attach ${ID}`, `start workbay-gw-${ID} headless`, `detach ${ID}`]);
  assert.deepEqual(h.seedExistedAtAttach, [true]);
  assert.deepEqual(h.seedExistedAtStart, [true]);
  assert.ok(!existsSync(h.paths.gatewaySeedFile), 'файл с паролем удалён');
});

test('start: шлюз в состоянии saved — сохранённое состояние сбрасывается до подключения seed (иначе VirtualBox отказывает)', async () => {
  const h = await harness({ savedState: true, log: `${GATEWAY_READY_MARKER}\n` });
  await h.service.start(h.profile);
  assert.deepEqual(h.calls, [`discard workbay-gw-${ID}`, 'buildSeed', `attach ${ID}`, `start workbay-gw-${ID} headless`, `detach ${ID}`]);
});

test('start: UDP профиля передаётся в seed; без UDP — нет', async () => {
  const udp = await harness({ log: `${GATEWAY_READY_MARKER}\n` });
  await udp.service.start({ ...udp.profile, proxyUdp: true });
  assert.equal(udp.seedInputs[0]?.proxyUdp, true);
  assert.equal(udp.seedInputs[0]?.proxy.password, PASSWORD);
  const tcp = await harness({ log: `${GATEWAY_READY_MARKER}\n` });
  await tcp.service.start(tcp.profile);
  assert.ok(!tcp.seedInputs[0]?.proxyUdp);
});

test('start: шлюз уже работает — seed не собирается и ничего не перезапускается', async () => {
  const h = await harness({ alreadyRunning: true });
  await h.service.start(h.profile);
  assert.deepEqual(h.calls, []);
});

test('start: старый лог с READY от прошлого запуска не засчитывается', async () => {
  const h = await harness({ timeoutMs: 80 });
  await writeFile(h.paths.gatewayLogFile, `${GATEWAY_READY_MARKER}\n`);
  await assert.rejects(h.service.start(h.profile), (e: unknown) => e instanceof ProfileError && e.code === 'gateway-not-ready');
  assert.ok(!existsSync(h.paths.gatewaySeedFile));
});

test('start: старый seed от прерванного запуска удаляется до нового', async () => {
  const h = await harness({ log: `${GATEWAY_READY_MARKER}\n` });
  await writeFile(h.paths.gatewaySeedFile, 'stale with password');
  await h.service.start(h.profile);
  assert.ok(!existsSync(h.paths.gatewaySeedFile));
});

test('start: WORKBAY-GW-FAILED — ошибка с диагностикой без пароля, шлюз выключен, seed удалён, профиль не стартовать', async () => {
  const log = `workbay-firewall apk: ERROR using ${PASSWORD}\n${GATEWAY_FAILED_MARKER}\nsing-box: not found\n`;
  const h = await harness({ log });
  await assert.rejects(h.service.start(h.profile), (e: unknown) => {
    assert.ok(e instanceof ProfileError && e.code === 'gateway-not-ready');
    assert.match(e.message, /не запустился/);
    assert.match(e.message, /sing-box: not found/);
    assert.match(e.message, /workbay-firewall apk/);
    assert.ok(!e.message.includes(PASSWORD), 'пароль из лога закрыт');
    assert.ok(!e.message.includes(GATEWAY_FAILED_MARKER));
    return true;
  });
  assert.ok(h.calls.includes(`stop workbay-gw-${ID} poweroff`));
  assert.ok(h.calls.includes(`detach ${ID}`));
  assert.ok(!existsSync(h.paths.gatewaySeedFile));
});

test('start: тишина до таймаута — понятная ошибка, шлюз выключен, seed удалён', async () => {
  const h = await harness({ timeoutMs: 60, log: 'booting\n' });
  await assert.rejects(h.service.start(h.profile), (e: unknown) => e instanceof ProfileError && /не ответил/.test(e.message));
  assert.ok(h.calls.includes(`stop workbay-gw-${ID} poweroff`));
  assert.ok(!existsSync(h.paths.gatewaySeedFile));
});

test('start: ВМ шлюза неожиданно выключилась — ошибка раньше таймаута', async () => {
  const h = await harness({ timeoutMs: 5000, log: 'booting\n', diesAfterStart: true });
  const startedAt = Date.now();
  await assert.rejects(h.service.start(h.profile), /неожиданно выключился/);
  assert.ok(Date.now() - startedAt < 4000);
  assert.ok(!existsSync(h.paths.gatewaySeedFile));
});

test('start: не удалось собрать seed — шлюз не запускается, файла нет', async () => {
  const h = await harness({ buildSeedFails: true });
  await assert.rejects(h.service.start(h.profile), ProfileError);
  assert.ok(!h.calls.some((c) => c.startsWith('start ')));
  assert.ok(!existsSync(h.paths.gatewaySeedFile));
});

test('start: seed не подключился / шлюз не стартовал / не отсоединился — файл с паролем всё равно удалён', async () => {
  for (const failOn of ['attach', 'start', 'detach']) {
    const h = await harness({ log: `${GATEWAY_READY_MARKER}\n`, failOn });
    await assert.rejects(h.service.start(h.profile), ProfileError, failOn);
    assert.ok(!existsSync(h.paths.gatewaySeedFile), failOn);
    assert.ok(h.calls.includes(`stop workbay-gw-${ID} poweroff`), failOn);
  }
});

test('start: seed, который удалить нельзя, — отдельная ошибка и шлюз выключается (пароль на диске недопустим)', async () => {
  const h = await harness({ log: `${GATEWAY_READY_MARKER}\n` });
  // Папка вместо файла: rm без recursive отказывает на любой платформе.
  await mkdir(h.paths.gatewaySeedFile);
  await writeFile(path.join(h.paths.gatewaySeedFile, 'x'), 'x');
  await assert.rejects(h.service.start(h.profile), (e: unknown) => e instanceof ProfileError && e.code === 'seed-not-removed');
  assert.ok(!h.calls.includes('buildSeed'));
});

test('пароль не попадает ни в одну строку вызовов VirtualBox и ни в одно сообщение об ошибке', async () => {
  const h = await harness({ log: `${GATEWAY_FAILED_MARKER}\nsomething ${PASSWORD}\n` });
  let message = '';
  await h.service.start(h.profile).catch((e: Error) => {
    message = e.message;
  });
  assert.ok(message.length > 0);
  assert.ok(!message.includes(PASSWORD));
  assert.ok(!h.calls.join('\n').includes(PASSWORD));
});

// ---- лог ----

test('sanitizeDiagnostics: секреты закрыты, управляющие символы убраны, строки и длина ограничены, маркеры скрыты', () => {
  const long = 'x'.repeat(500);
  const text = ['a\u0007b', `token ${PASSWORD} end`, GATEWAY_FAILED_MARKER, GATEWAY_READY_MARKER, long, ...Array.from({ length: 40 }, (_, i) => `line ${i}`)].join('\r\n');
  const lines = sanitizeDiagnostics(text, [PASSWORD, '', 'user']);
  assert.ok(lines.length <= 15);
  assert.ok(lines.every((l) => l.length <= 201 && !l.includes(PASSWORD) && !/[\u0000-\u001f]/.test(l)));
  assert.deepEqual(sanitizeDiagnostics(`x ${PASSWORD} y\nuser1`, [PASSWORD, 'user']), ['x *** y', '***1']);
  assert.ok(!lines.some((l) => l === GATEWAY_FAILED_MARKER || l === GATEWAY_READY_MARKER));
});

test('readLogTail: нет файла — пусто; огромный лог читается только хвостом', async () => {
  const dir = await mkdtemp(path.join(root, 'log-'));
  assert.equal(await readLogTail(path.join(dir, 'нет.log')), '');
  const file = path.join(dir, 'big.log');
  await writeFile(file, `${'A'.repeat(300_000)}\nконец ${GATEWAY_READY_MARKER}\n`);
  const tail = await readLogTail(file, 1000);
  assert.ok(tail.length <= 1100);
  assert.ok(tail.includes(GATEWAY_READY_MARKER));
});
