import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppController, type AppState } from '../src/app-controller.ts';
import { parseResourcesInput } from '../src/app-input.ts';
import { MB_PER_GB } from '../src/constants.ts';
import { ProfileError } from '../src/errors.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { assertResourcesWithin, memoryUsage, profileLimits } from '../src/host-resources.ts';
import { ProfileService, type ServiceDeps } from '../src/profile-service.ts';
import { ProfileStore, type SecretProtector } from '../src/profile-store.ts';
import { fakeImageDeps, LEGACY_IMAGE } from './helpers/fake-images.ts';
import { ProxyCheckHistory } from '../src/proxy-checks.ts';
import { createSeededRng } from '../src/rng.ts';
import { VBoxOrchestrator } from '../src/vbox.ts';
import { setResourcesArgs } from '../src/vbox-commands.ts';
import { FakeVBoxRunner, showVmInfo } from './helpers/fake-vbox.ts';

const GB = MB_PER_GB;
const BIG = { memoryMb: 64 * GB, freeDiskGb: 300, cpus: 12 };
const isError = (code: string) => (e: unknown) => e instanceof ProfileError && e.code === code;

const protector: SecretProtector = {
  protect: async (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  unprotect: async (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
};

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-res-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ---- границы ----

test('границы: память от 4 ГБ до «память ПК − 8 ГБ» с шагом 1 ГБ, ядра от 2 до «ядра ПК − 2»', () => {
  const limits = profileLimits(BIG);
  assert.deepEqual(limits.memory, { minMb: 4 * GB, maxMb: 56 * GB, stepMb: GB });
  assert.deepEqual(limits.cpus, { min: 2, max: 10 });
  const mid = profileLimits({ memoryMb: 16 * GB + 500, freeDiskGb: 100, cpus: 8 });
  assert.equal(mid.memory.maxMb, 8 * GB);
  assert.equal(mid.cpus.max, 6);
});

test('границы: слабый ПК — максимум не меньше минимума (ползунок стоит на месте)', () => {
  const weak = profileLimits({ memoryMb: 8 * GB, freeDiskGb: 100, cpus: 4 });
  assert.equal(weak.memory.maxMb, weak.memory.minMb);
  assert.equal(weak.cpus.max, weak.cpus.min);
});

test('границы: плохие данные о железе — понятный отказ', () => {
  for (const host of [{ memoryMb: Number.NaN, freeDiskGb: 1, cpus: 4 }, { memoryMb: -1, freeDiskGb: 1, cpus: 4 }, { memoryMb: 64 * GB, freeDiskGb: 1, cpus: Number.POSITIVE_INFINITY }]) {
    assert.throws(() => profileLimits(host), isError('bad-host-info'));
  }
});

test('проверка чисел: целые, в границах, память кратна 1 ГБ; всё остальное — отказ', () => {
  const limits = profileLimits(BIG);
  assert.doesNotThrow(() => assertResourcesWithin(limits, 8 * GB, 4));
  assert.doesNotThrow(() => assertResourcesWithin(limits, 4 * GB, 2));
  assert.doesNotThrow(() => assertResourcesWithin(limits, 56 * GB, 10));
  const bad: Array<[unknown, unknown]> = [
    [0, 4], [-8192, 4], [8192, 0], [8192, -1], [8192.5, 4], [8192, 2.5], [Number.NaN, 4], [8192, Number.NaN],
    [Number.POSITIVE_INFINITY, 4], [8192, Number.POSITIVE_INFINITY], ['8192', 4], [8192, '4'], [null, 4], [undefined, 4], [8192, null],
    [4 * GB - 1024, 4], [56 * GB + 1024, 4], [8192, 1], [8192, 11], [8 * GB + 512, 4], [Number.MAX_SAFE_INTEGER, 4], [8192, Number.MAX_SAFE_INTEGER], [2 ** 53, 4],
  ];
  for (const [memory, cpus] of bad) {
    assert.throws(() => assertResourcesWithin(limits, memory as number, cpus as number), isError('bad-resources'), `${String(memory)}/${String(cpus)}`);
  }
});

test('нагрузка на память: предупреждение, когда запущенные профили подходят к пределу «память ПК − 8 ГБ»', () => {
  const host = { memoryMb: 32 * GB, freeDiskGb: 100, cpus: 8 };
  assert.deepEqual(memoryUsage(host, 0), { budgetMb: 24 * GB, runningMb: 0, warning: false });
  assert.equal(memoryUsage(host, 12 * GB).warning, false);
  assert.equal(memoryUsage(host, 21 * GB).warning, true);
  assert.equal(memoryUsage(host, 30 * GB).warning, true);
  assert.equal(memoryUsage({ memoryMb: 8 * GB, freeDiskGb: 1, cpus: 4 }, 4 * GB).warning, true);
});

// ---- команда VirtualBox ----

test('команда: только проверенные целые, массивом аргументов', () => {
  assert.deepEqual(setResourcesArgs('workbay-abc123', 8192, 4), ['modifyvm', 'workbay-abc123', '--memory', '8192', '--cpus', '4']);
  for (const [mem, cpus] of [[0, 2], [-1, 2], [8192, 0], [8192.5, 2], [Number.NaN, 2]] as const) {
    assert.throws(() => setResourcesArgs('workbay-abc123', mem, cpus), (e: unknown) => e instanceof ProfileError);
  }
  assert.throws(() => setResourcesArgs('--help', 8192, 2), (e: unknown) => e instanceof ProfileError);
});

test('оркестратор: запуск выключенной ВМ возвращает сохранённые память и ядра (откат на снимок их сбрасывает)', async () => {
  const VM = 'workbay-abc123';
  const fingerprint = generateFingerprint(createSeededRng('res'));
  const env = { vboxManagePath: 'x', version: '7.2.22', warnings: [] as string[] };
  const stopped = new FakeVBoxRunner({ [`showvminfo ${VM}`]: showVmInfo(VM, 'poweroff') });
  await new VBoxOrchestrator(stopped, env).applyProfileWindow({ id: 'abc123', name: 'A', fingerprint, memoryMb: 12 * GB, cpus: 6 });
  assert.ok(stopped.lines.includes(`modifyvm ${VM} --memory ${12 * GB} --cpus 6`));
  const saved = new FakeVBoxRunner({ [`showvminfo ${VM}`]: showVmInfo(VM, 'saved') });
  await new VBoxOrchestrator(saved, env).applyProfileWindow({ id: 'abc123', name: 'A', fingerprint, memoryMb: 12 * GB, cpus: 6 });
  assert.ok(!saved.lines.some((l) => l.includes('--memory')));
});

test('оркестратор: setProfileResources применяет только к выключенной ВМ', async () => {
  const VM = 'workbay-abc123';
  const env = { vboxManagePath: 'x', version: '7.2.22', warnings: [] as string[] };
  for (const state of ['running', 'saved', 'paused']) {
    const fake = new FakeVBoxRunner({ [`showvminfo ${VM}`]: showVmInfo(VM, state) });
    await assert.rejects(new VBoxOrchestrator(fake, env).setProfileResources('abc123', 8 * GB, 4), isError('profile-running'), state);
    assert.ok(!fake.lines.some((l) => l.startsWith('modifyvm')), state);
  }
  const off = new FakeVBoxRunner({ [`showvminfo ${VM}`]: showVmInfo(VM, 'poweroff') });
  await new VBoxOrchestrator(off, env).setProfileResources('abc123', 8 * GB, 4);
  assert.deepEqual(off.calls.at(-1), ['modifyvm', VM, '--memory', String(8 * GB), '--cpus', '4']);
});

// ---- служба ----

async function makeService(options: { state?: string; failModify?: boolean; host?: typeof BIG } = {}) {
  const calls: string[] = [];
  const store = new ProfileStore(await mkdtemp(path.join(root, 'svc-')), protector);
  const profile = await store.create({ name: 'A', proxyUrl: 'socks5://u:p@proxy.example.com:1080', memoryMb: 8 * GB, cpus: 4 });
  const deps = {
    store,
    vbox: {
      environment: { vboxManagePath: 'x', version: '7.2.22', warnings: [] },
      listVmNames: async () => ['workbay-template'],
      listRunningVmNames: async () => (options.state === 'running' ? [`workbay-${profile.id}`] : []),
      getVmInfo: async (name: string) => ({ name, state: (options.state ?? 'stopped') as 'stopped', rawState: 'x', settings: new Map<string, string>() }),
      setProfileResources: async (id: string, memoryMb: number, cpus: number) => {
        if (options.state !== undefined && options.state !== 'stopped') throw new ProfileError('profile-running', 'Выключите профиль, чтобы изменить память и ядра.');
        if (options.failModify) throw new ProfileError('vbox-failed', 'VirtualBox не выполнил команду.');
        calls.push(`${id} ${memoryMb} ${cpus}`);
      },
    },
    ...fakeImageDeps(),
    detectHost: async () => options.host ?? BIG,
  } as unknown as ServiceDeps;
  return { service: new ProfileService(deps, () => undefined), store, profile, calls };
}

test('служба: границы отдаёт сервер по железу', async () => {
  const { service } = await makeService();
  assert.deepEqual((await service.resourceLimits()).cpus, { min: 2, max: 10 });
});

test('служба: выключенному профилю числа применяются в VirtualBox, потом сохраняются в файле', async () => {
  const { service, store, profile, calls } = await makeService();
  await service.setResources(profile, 12 * GB, 6);
  assert.deepEqual(calls, [`${profile.id} ${12 * GB} 6`]);
  const saved = await store.get(profile.id);
  assert.equal(saved.memoryMb, 12 * GB);
  assert.equal(saved.cpus, 6);
});

test('служба: плохие числа — отказ до VirtualBox, файл не тронут', async () => {
  const { service, store, profile, calls } = await makeService();
  for (const [memory, cpus] of [[0, 4], [-1, 4], [8 * GB, 0], [200 * GB, 4], [8 * GB, 64], [8 * GB + 1, 4], [8 * GB, 3.5]] as const) {
    await assert.rejects(service.setResources(profile, memory, cpus), isError('bad-resources'));
  }
  assert.deepEqual(calls, []);
  assert.equal((await store.get(profile.id)).memoryMb, 8 * GB);
});

test('служба: у работающего профиля — отказ с понятным текстом, файл не тронут', async () => {
  const { service, store, profile, calls } = await makeService({ state: 'running' });
  await assert.rejects(service.setResources(profile, 12 * GB, 6), (e: unknown) => e instanceof ProfileError && /Выключите профиль/.test(e.message));
  assert.deepEqual(calls, []);
  assert.equal((await store.get(profile.id)).cpus, 4);
});

test('служба: сбой VirtualBox — в файл ничего не пишется', async () => {
  const { service, store, profile } = await makeService({ failModify: true });
  await assert.rejects(service.setResources(profile, 12 * GB, 6));
  const saved = await store.get(profile.id);
  assert.equal(saved.memoryMb, 8 * GB);
  assert.equal(saved.cpus, 4);
});

// ---- тела запросов окна ----

test('тело запроса: только id, memoryMb, cpus — целые числа; лишнее и не-числа отвергаются', () => {
  assert.deepEqual(parseResourcesInput({ id: 'abc123', memoryMb: 8192, cpus: 4 }), { id: 'abc123', memoryMb: 8192, cpus: 4 });
  const bad: unknown[] = [
    null, [], 'x', {}, { id: 'abc123', memoryMb: 8192 }, { id: 'abc123', cpus: 4 }, { id: '../x', memoryMb: 8192, cpus: 4 },
    { id: 'abc123', memoryMb: '8192', cpus: 4 }, { id: 'abc123', memoryMb: 8192, cpus: '4' }, { id: 'abc123', memoryMb: 8192.5, cpus: 4 },
    { id: 'abc123', memoryMb: 8192, cpus: 4, extra: 1 }, { id: 'abc123', memoryMb: Number.NaN, cpus: 4 }, { id: 'abc123', memoryMb: 8192, cpus: null },
    { id: 'abc123', memoryMb: 1e300, cpus: 4 },
  ];
  for (const raw of bad) assert.throws(() => parseResourcesInput(raw), (e: unknown) => e instanceof ProfileError, JSON.stringify(raw));
});

// ---- контроллер: то, что видит окно ----

async function setupController(options: { running?: boolean; host?: typeof BIG } = {}) {
  const made = await makeService(options.running ? { state: 'running', ...(options.host ? { host: options.host } : {}) } : { ...(options.host ? { host: options.host } : {}) });
  const deps = (made.service as unknown as { deps: ServiceDeps }).deps;
  const full = {
    ...deps,
    vbox: { ...deps.vbox, listVmNames: async () => ['workbay-template'], environment: { vboxManagePath: 'x', version: '7.2.22', warnings: [] } },
  } as unknown as ServiceDeps;
  const home = await mkdtemp(path.join(root, 'ctl-'));
  const controller = new AppController({ createDeps: async () => full, history: new ProxyCheckHistory(home), pickIso: async () => null, pickFolder: async () => null, pickImage: async () => null, installVirtualBox: async () => 'ok', findNearbyImages: async () => [] });
  return { controller, ...made };
}

async function settle(controller: AppController): Promise<AppState> {
  for (let i = 0; i < 400; i++) {
    const state = await controller.state();
    if (!state.job) return state;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('операция не закончилась');
}

test('окно: состояние содержит границы, память и ядра профилей; запущенный профиль учтён в предупреждении', async () => {
  const { controller, profile } = await setupController({ running: true, host: { memoryMb: 16 * GB, freeDiskGb: 100, cpus: 8 } });
  const state = await controller.state();
  assert.equal(state.profiles[0]!.memoryMb, 8 * GB);
  assert.equal(state.profiles[0]!.cpus, 4);
  assert.equal(state.profiles[0]!.id, profile.id);
  assert.deepEqual(state.resources?.limits.cpus, { min: 2, max: 6 });
  assert.equal(state.resources?.limits.memory.maxMb, 8 * GB);
  assert.equal(state.resources?.memory.warning, true);
  assert.match(state.resources?.warning ?? '', /Запущенные профили/);
});

test('окно: без запущенных профилей предупреждения нет', async () => {
  const { controller } = await setupController();
  const state = await controller.state();
  assert.equal(state.resources?.warning, null);
});

test('окно: «Применить» — задача; выключенному применяется, запущенному отказ с подсказкой', async () => {
  const off = await setupController();
  await off.controller.setResources({ id: off.profile.id, memoryMb: 12 * GB, cpus: 6 });
  const done = (await settle(off.controller)).lastJob!;
  assert.equal(done.status, 'done');
  assert.equal(off.calls.length, 1);
  assert.equal((await off.store.get(off.profile.id)).memoryMb, 12 * GB);

  const on = await setupController({ running: true });
  await on.controller.setResources({ id: on.profile.id, memoryMb: 12 * GB, cpus: 6 });
  const failed = (await settle(on.controller)).lastJob!;
  assert.equal(failed.status, 'error');
  assert.match(failed.message ?? '', /Выключите профиль/);
  assert.equal(on.calls.length, 0);
});

test('окно: плохое тело — отказ до задачи', async () => {
  const { controller, profile } = await setupController();
  assert.throws(() => controller.setResources({ id: profile.id, memoryMb: -1, cpus: 6, extra: true }), (e: unknown) => e instanceof ProfileError);
  assert.equal(controller.busy, false);
  await controller.setResources({ id: profile.id, memoryMb: 999 * GB, cpus: 6 });
  const job = (await settle(controller)).lastJob!;
  assert.equal(job.status, 'error');
});

// ---- форма «Новый профиль» ----

test('форма: память и ядра — только вместе, целыми; без них — расчёт по железу', async () => {
  const { parseCreateInput } = await import('../src/app-input.ts');
  const base = { name: 'A', scheme: 'socks5', host: 'proxy.example.com', port: 1080 };
  assert.equal(parseCreateInput(base).resources, undefined);
  assert.deepEqual(parseCreateInput({ ...base, memoryMb: 8192, cpus: 4 }).resources, { memoryMb: 8192, cpus: 4 });
  for (const extra of [{ memoryMb: 8192 }, { cpus: 4 }, { memoryMb: '8192', cpus: 4 }, { memoryMb: 8192.5, cpus: 4 }]) {
    assert.throws(() => parseCreateInput({ ...base, ...extra }), (e: unknown) => e instanceof ProfileError);
  }
});

test('создание: выбранные числа проверяются по железу, лишнее отвергается до работы', async () => {
  const { service } = await makeService();
  const deps = (service as unknown as { deps: ServiceDeps }).deps;
  Object.assign(deps.vbox, { listVmNames: async () => ['workbay-template'] });
  Object.assign(deps, { gateway: { ensureImages: async () => ({ alpineIso: 'a', baseIso: 'b' }) }, listDrives: async () => [] });
  const plan = await service.prepareCreate(undefined, { memoryMb: 12 * GB, cpus: 6 });
  assert.deepEqual(plan.resources, { memoryMb: 12 * GB, cpus: 6 });
  for (const wrong of [{ memoryMb: 200 * GB, cpus: 6 }, { memoryMb: 12 * GB, cpus: 64 }, { memoryMb: 0, cpus: 6 }, { memoryMb: 12 * GB + 1, cpus: 6 }]) {
    await assert.rejects(service.prepareCreate(undefined, wrong), isError('bad-resources'));
  }
  const auto = await service.prepareCreate();
  assert.ok(auto.resources.memoryMb >= 4 * GB);
});

test('запуск: профиль, который вместе с уже запущенными выходит за память, даёт предупреждение, но не блокируется', async () => {
  const { service, profile } = await makeService({ host: { memoryMb: 16 * GB, freeDiskGb: 100, cpus: 8 } });
  const lines: string[] = [];
  const deps = (service as unknown as { deps: ServiceDeps }).deps;
  const other = await deps.store.create({ name: 'B', proxyUrl: 'socks5://u:p@proxy.example.com:1080', memoryMb: 8 * GB, cpus: 4 });
  Object.assign(deps.vbox, {
    listRunningVmNames: async () => [`workbay-${other.id}`],
    applyProfileWindow: async () => undefined,
    verifyProfileIsolation: async () => undefined,
    start: async () => 'started',
  });
  Object.assign(deps, { gateway: { purgeSeeds: async () => undefined, start: async () => undefined } });
  const withSay = new ProfileService(deps, (line) => lines.push(line));
  assert.match(await withSay.start(profile), /запущен/);
  assert.ok(lines.some((l) => /Запущенные профили/.test(l)), lines.join('|'));
});
