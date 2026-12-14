import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppController, type AppState } from '../src/app-controller.ts';
import { JobRunner, type JobView } from '../src/app-jobs.ts';
import { CREATE_PLAN, CREATE_STEPS, CREATE_TYPICAL_MINUTES } from '../src/create-steps.ts';
import { ProfileError } from '../src/errors.ts';
import { ProfileService, type ServiceDeps } from '../src/profile-service.ts';
import { ProfileStore, type SecretProtector } from '../src/profile-store.ts';
import { ProxyCheckHistory } from '../src/proxy-checks.ts';
import { fakeImageDeps, LEGACY_IMAGE } from './helpers/fake-images.ts';

const PASSWORD = 'Pa$$w0rd-Secret-777';
const LOGIN = 'seller-login-42';
const PROBE = { ok: true as const, ip: '203.0.113.7', country: 'DE', timezone: 'Europe/Berlin' };
const VALID = { name: 'Магазин 1', scheme: 'socks5', host: 'proxy.example.com', port: 1080, username: LOGIN, password: PASSWORD, udp: false };
const KEYS = ['proxy', 'clone', 'gateway', 'firstBoot', 'shortcut'];

const protector: SecretProtector = {
  protect: async (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  unprotect: async (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
};

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-prog-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const states = (job: JobView | null) => (job?.progress?.steps ?? []).map((s) => `${s.key}:${s.state}`);
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

// ---- описание шагов ----

test('шаги: порядок и ключи как в спецификации; у каждого заголовок и «что делать»', () => {
  assert.deepEqual(CREATE_STEPS.map((s) => s.key), KEYS);
  for (const step of CREATE_STEPS) assert.ok(step.title.length > 3 && step.hint.length > 10, step.key);
  assert.equal(new Set(CREATE_STEPS.map((s) => s.title)).size, CREATE_STEPS.length);
});

test('типичное время — константы: целые минуты 4–6', () => {
  assert.deepEqual(CREATE_TYPICAL_MINUTES, { min: 4, max: 6 });
});

// ---- JobRunner ----

test('задача без шагов не имеет progress (старт, остановка, шаблон выглядят как раньше)', async () => {
  const runner = new JobRunner();
  const job = runner.start('stop', 'Стоп', 'abc123', async (ctx) => {
    ctx.step('proxy');
    return 'ok';
  });
  assert.equal(job.progress, undefined);
  await tick();
  assert.equal(runner.last?.progress, undefined);
});

test('шаги идут по ключам: пройденные — done, текущий — current, остальные — pending', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const runner = new JobRunner(() => undefined, () => 1_700_000_000_000);
  const job = runner.start('create', 'Создаю', null, async (ctx) => {
    ctx.step('proxy');
    ctx.step('clone');
    await gate;
    return 'ok';
  }, CREATE_PLAN);
  await tick();
  assert.deepEqual(states(job), ['proxy:done', 'clone:current', 'gateway:pending', 'firstBoot:pending', 'shortcut:pending']);
  assert.equal(job.progress?.startedAt, 1_700_000_000_000);
  assert.deepEqual(job.progress?.typicalMinutes, { min: 4, max: 6 });
  release();
  await tick();
  assert.deepEqual(states(runner.last), KEYS.map((k) => `${k}:done`));
  assert.equal(runner.last?.status, 'done');
});

test('неизвестный ключ шага игнорируется; шаг назад не отменяет сделанное', async () => {
  const runner = new JobRunner();
  runner.start('create', 'Создаю', null, async (ctx) => {
    ctx.step('clone');
    ctx.step('bogus');
    ctx.step('proxy');
    throw new ProfileError('x', 'Сбой.');
  }, CREATE_PLAN);
  await tick();
  assert.deepEqual(states(runner.last), ['proxy:done', 'clone:failed', 'gateway:pending', 'firstBoot:pending', 'shortcut:pending']);
});

test('ошибка: текущий шаг помечается failed, остальные не трогаются', async () => {
  const runner = new JobRunner();
  runner.start('create', 'Создаю', null, async (ctx) => {
    ctx.step('proxy');
    ctx.step('clone');
    ctx.step('gateway');
    throw new ProfileError('boom', 'Не вышло.');
  }, CREATE_PLAN);
  await tick();
  assert.deepEqual(states(runner.last), ['proxy:done', 'clone:done', 'gateway:failed', 'firstBoot:pending', 'shortcut:pending']);
  assert.equal(runner.last?.status, 'error');
});

test('progress не содержит ни пароля, ни логина, ни путей', async () => {
  const runner = new JobRunner();
  runner.start('create', 'Создаю', null, async (ctx) => { ctx.step('proxy'); return 'ok'; }, CREATE_PLAN);
  await tick();
  assert.ok(!/[A-Z]:\\|password|username/i.test(JSON.stringify(runner.last?.progress)));
});

// ---- служба: шаги сообщает настоящий код ----

async function makeService(options: { failOn?: string } = {}) {
  const reported: string[] = [];
  const order: string[] = [];
  const counters = { ensured: 0 };
  const hit = async (name: string) => {
    order.push(name);
    if (options.failOn === name) throw new ProfileError('vbox-failed', 'VirtualBox не выполнил команду.');
  };
  const store = new ProfileStore(await mkdtemp(path.join(root, 'svc-')), protector);
  const deps: ServiceDeps = {
    store,
    vbox: {
      environment: { vboxManagePath: 'x', version: '7.1.4', warnings: [] },
      listVmNames: async () => ['workbay-template'],
      listRunningVmNames: async () => [],
      getVmInfo: async (name: string) => ({ name, state: 'stopped' as const, rawState: 'poweroff', settings: new Map() }),
      start: async () => 'started' as const,
      stop: async () => undefined,
      createProfileVm: async () => hit('clone'),
      takeCleanSnapshot: async () => undefined,
      resetProfile: async () => undefined,
      deleteProfileVms: async () => undefined,
      applyProfileWindow: async () => undefined,
      setProfileResources: async () => undefined,
      verifyProfileIsolation: async () => undefined,
    },
    shortcuts: { create: async () => { await hit('shortcut'); return 'x.lnk'; }, remove: async () => true },
    probeProxy: async () => PROBE,
    gateway: {
      ensureImages: async () => { counters.ensured++; return { alpineIso: 'a', baseIso: 'b' }; },
      create: async () => hit('gateway'),
      start: async () => undefined,
      purgeSeeds: async () => undefined,
    },
    firstBoot: { run: async () => hit('firstBoot') },
    sharedFiles: { send: async () => 'ok', remove: async () => 'ok' },
    ...fakeImageDeps(),
    template: { build: async () => undefined },
    templateImport: { import: async () => undefined },
    detectHost: async () => ({ memoryMb: 65536, freeDiskGb: 300, cpus: 12 }),
    vmsFolder: 'C:\\vms',
    listDrives: async () => [],
    ensureFolder: async () => undefined,
  };
  const service = new ProfileService(deps, () => undefined, (key) => reported.push(key));
  return { service, deps, reported, order, counters };
}

const NEW = { name: 'A', proxyUrl: 'socks5://u:p@proxy.example.com:1080', proxyUdp: false };

test('служба: create сообщает шаги по ключам в порядке работы', async () => {
  const { service, reported, order } = await makeService();
  await service.create(NEW, PROBE, await service.prepareCreate());
  assert.deepEqual(reported, ['clone', 'gateway', 'firstBoot', 'shortcut']);
  assert.deepEqual(order, ['clone', 'gateway', 'firstBoot', 'shortcut']);
});

test('служба: сбой на первом запуске — дальше шаги не сообщаются', async () => {
  const { service, reported } = await makeService({ failOn: 'firstBoot' });
  await assert.rejects(service.create(NEW, PROBE, await service.prepareCreate()));
  assert.deepEqual(reported, ['clone', 'gateway', 'firstBoot']);
});

test('служба: prepareCreate не качает образы шлюза (они — шаг «Готовлю шлюз»)', async () => {
  const { service, counters } = await makeService();
  await service.prepareCreate();
  assert.equal(counters.ensured, 0);
  await service.ensureGatewayImages();
  assert.equal(counters.ensured, 1);
});

// ---- контроллер: то, что видит окно ----

async function setupController(failOn?: string) {
  const home = await mkdtemp(path.join(root, 'ctl-'));
  const { deps } = await makeService(failOn ? { failOn } : {});
  const store = new ProfileStore(home, protector);
  const controller = new AppController({ createDeps: async () => ({ ...deps, store }), history: new ProxyCheckHistory(home), pickIso: async () => null, pickFolder: async () => null, pickImage: async () => null, installVirtualBox: async () => 'ok', findNearbyImages: async () => [] });
  return { controller, store };
}

async function settle(controller: AppController): Promise<AppState> {
  for (let i = 0; i < 400; i++) {
    const state = await controller.state();
    if (!state.job) return state;
    await tick();
  }
  throw new Error('операция не закончилась');
}

test('окно: создание отдаёт progress, в конце «Готово» с именем профиля и номером для кнопки «Запустить»', async () => {
  const { controller } = await setupController();
  const started = await controller.create(VALID);
  assert.deepEqual(started.progress?.steps.map((s) => s.key), KEYS);
  const state = await settle(controller);
  const job = state.lastJob!;
  assert.equal(job.status, 'done');
  assert.deepEqual(states(job), KEYS.map((k) => `${k}:done`));
  assert.equal(job.message, 'Готово: профиль «Магазин 1» создан, ярлык на рабочем столе.');
  assert.match(job.profileId ?? '', /^[a-z0-9]+$/);
  const text = JSON.stringify(state);
  assert.ok(!text.includes(PASSWORD) && !text.includes(LOGIN));
});

test('окно: ошибка на первом запуске — шаг помечен failed, у шага есть подсказка «что делать»', async () => {
  const { controller, store } = await setupController('firstBoot');
  await controller.create(VALID);
  const job = (await settle(controller)).lastJob!;
  assert.equal(job.status, 'error');
  assert.deepEqual(states(job), ['proxy:done', 'clone:done', 'gateway:done', 'firstBoot:failed', 'shortcut:pending']);
  assert.ok(job.progress?.steps.find((s) => s.state === 'failed')?.hint);
  assert.deepEqual(await store.list(), []);
});

test('окно: ключи шагов от клиента не принимаются (лишнее поле — отказ)', async () => {
  const { controller } = await setupController();
  await assert.rejects(async () => controller.create({ ...VALID, step: 'shortcut' }), (e: unknown) => e instanceof ProfileError);
});

// ---- словарь и страница ----

test('словарь: тексты шагов и подсказки переведены, пустых переводов нет', async () => {
  const dict = JSON.parse(await readFile(new URL('../ui/dict.json', import.meta.url), 'utf8')) as Record<string, string>;
  for (const step of CREATE_STEPS) {
    assert.ok(dict[step.title], step.title);
    assert.ok(dict[step.hint], step.hint);
  }
  assert.deepEqual(Object.entries(dict).filter(([, value]) => !value), [], 'есть непереведённые строки');
});

test('страница: блок хода создания — шаги, таймер, полоска, «Подробнее», кнопка «Запустить», без inline-стилей', async () => {
  const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
  for (const id of ['job-steps', 'job-timer', 'job-bar', 'job-details', 'job-start', 'job-hint']) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(html, /<details[^>]*id="job-details"/);
  assert.match(html, /Окно можно свернуть — создание продолжится/);
  assert.doesNotMatch(html, /\sstyle="/);
});
