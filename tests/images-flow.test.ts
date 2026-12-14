import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppController, type AppState } from '../src/app-controller.ts';
import { parseCreateInput, parseImageImportInput } from '../src/app-input.ts';
import { ProfileError } from '../src/errors.ts';
import type { ImageInfo } from '../src/image-catalog.ts';
import { ProfileService, type ServiceDeps } from '../src/profile-service.ts';
import { ProfileStore, type SecretProtector } from '../src/profile-store.ts';
import { ProxyCheckHistory } from '../src/proxy-checks.ts';
import { fakeImageDeps } from './helpers/fake-images.ts';

const PROBE = { ok: true as const, ip: '203.0.113.7', country: 'DE', timezone: 'Europe/Berlin' };
const VALID = { name: 'Магазин 1', scheme: 'socks5', host: 'proxy.example.com', port: 1080, udp: false };
const WIN_OLD: ImageInfo = { id: 'workbay-template', title: 'Windows 10 старый', os: 'windows', createdAt: '2026-12-01T00:00:00.000Z' };
const LINUX_NEW: ImageInfo = { id: 'workbay-template-lin1', title: 'Ubuntu <b>24</b>', os: 'other', createdAt: '2026-12-10T00:00:00.000Z' };
const WIN_NEW: ImageInfo = { id: 'workbay-template-win2', title: 'Windows 10 новый', os: 'windows', createdAt: '2026-12-12T00:00:00.000Z' };

const protector: SecretProtector = {
  protect: async (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  unprotect: async (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
};

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-img-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function setup(images: readonly ImageInfo[] = [WIN_OLD, LINUX_NEW, WIN_NEW]) {
  const home = await mkdtemp(path.join(root, 'h-'));
  const store = new ProfileStore(home, protector);
  const calls: string[] = [];
  const templates: string[] = [];
  const imports: Array<[string, string]> = [];
  let gate: Promise<void> | undefined;
  const base = fakeImageDeps(images);
  const deps: ServiceDeps = {
    store,
    vbox: {
      environment: { vboxManagePath: 'x', version: '7.1.4', warnings: [] },
      listVmNames: async () => images.map((i) => i.id),
      listRunningVmNames: async () => [],
      getVmInfo: async (name: string) => ({ name, state: 'stopped' as const, rawState: 'poweroff', settings: new Map() }),
      start: async () => 'started' as const,
      stop: async () => undefined,
      createProfileVm: async (_o: unknown, template: string) => { templates.push(template); calls.push('clone'); },
      takeCleanSnapshot: async () => { calls.push('cleanSnapshot'); },
      resetProfile: async () => undefined,
      deleteProfileVms: async () => undefined,
      applyProfileWindow: async () => undefined,
      setProfileResources: async () => undefined,
      verifyProfileIsolation: async () => undefined,
    },
    templateImport: { import: async () => undefined },
    shortcuts: { create: async () => { calls.push('shortcut'); return 'x.lnk'; }, remove: async () => true },
    probeProxy: async () => PROBE,
    gateway: { ensureImages: async () => ({ alpineIso: 'a', baseIso: 'b' }), create: async () => { calls.push('gateway'); }, start: async () => undefined, purgeSeeds: async () => undefined },
    firstBoot: { run: async () => { calls.push('firstBoot'); } },
    sharedFiles: { send: async () => 'ok', remove: async () => 'ok' },
    template: { build: async () => undefined },
    images: base.images,
    imageImport: {
      import: async (file: string, title: string) => {
        imports.push([file, title]);
        if (gate) await gate;
        return WIN_NEW;
      },
    },
    detectHost: async () => ({ memoryMb: 65536, freeDiskGb: 300, cpus: 12 }),
    vmsFolder: 'C:\\vms',
    listDrives: async () => [],
    ensureFolder: async () => undefined,
  };
  const service = new ProfileService(deps, () => undefined);
  const controller = new AppController({
    createDeps: async () => deps, history: new ProxyCheckHistory(home), pickIso: async () => null, pickFolder: async () => null,
    pickImage: async () => 'D:\\Images\\a.ova',
    installVirtualBox: async () => 'ok', findNearbyImages: async () => [],
  });
  return { service, controller, store, calls, templates, imports, home, hold: (promise: Promise<void>) => { gate = promise; } };
}

const NEW = { name: 'A', proxyUrl: 'socks5://proxy.example.com:1080', proxyUdp: false };

async function settle(controller: AppController): Promise<AppState> {
  for (let i = 0; i < 400; i++) {
    const state = await controller.state();
    if (!state.job) return state;
    await tick();
  }
  throw new Error('операция не закончилась');
}

const badImage = (error: unknown) => error instanceof ProfileError && error.code === 'bad-image';

// ---- создание профиля ----

test('по умолчанию — самый новый образ; профиль помнит, из какого сделан', async () => {
  const s = await setup();
  const plan = await s.service.prepareCreate();
  assert.equal(plan.image.id, 'workbay-template-win2');
  const profile = await s.service.create(NEW, PROBE, plan);
  assert.deepEqual(s.templates, ['workbay-template-win2']);
  assert.equal(profile.imageId, 'workbay-template-win2');
  assert.equal((await s.store.get(profile.id)).imageId, 'workbay-template-win2');
});

test('выбран старый образ из каталога — клон именно из него', async () => {
  const s = await setup();
  const plan = await s.service.prepareCreate(undefined, undefined, 'workbay-template');
  await s.service.create(NEW, PROBE, plan);
  assert.deepEqual(s.templates, ['workbay-template']);
});

test('чужое имя ВМ в запросе — отказ bad-image, ничего не создано и не вызвано', async () => {
  const s = await setup();
  for (const bad of ['Windows-Boss', 'workbay-abc1234567', '../x', '--evil', 'workbay-template-nope', '']) {
    await assert.rejects(s.service.prepareCreate(undefined, undefined, bad), badImage, bad);
  }
  assert.deepEqual(s.calls, []);
  assert.deepEqual(await s.store.list(), []);
  for (const image of ['workbay-abc1234567', 'x y', 5, 'a'.repeat(500)]) {
    await (async () => s.controller.create({ ...VALID, image }))().catch(() => undefined);
    const state = await settle(s.controller);
    assert.ok(state.lastJob === null || state.lastJob.status === 'error', JSON.stringify(image));
  }
  assert.deepEqual(s.calls.filter((c) => c === 'clone'), []);
});

test('нет ни одного образа — no-template', async () => {
  const s = await setup([]);
  await assert.rejects(s.service.prepareCreate(), (e: unknown) => e instanceof ProfileError && e.code === 'no-template');
  assert.equal(await s.service.hasTemplate(), false);
});

test('образ Windows: первый запуск Windows выполняется', async () => {
  const s = await setup();
  await s.service.create(NEW, PROBE, await s.service.prepareCreate(undefined, undefined, 'workbay-template-win2'));
  assert.deepEqual(s.calls, ['clone', 'gateway', 'firstBoot', 'shortcut']);
});

test('образ не Windows: без первого запуска Windows, снимок clean всё равно сделан', async () => {
  const lines: string[] = [];
  const s = await setup();
  const service = new ProfileService((s.service as unknown as { deps: ServiceDeps }).deps, (line) => lines.push(line));
  const profile = await service.create(NEW, PROBE, await service.prepareCreate(undefined, undefined, 'workbay-template-lin1'));
  assert.deepEqual(s.calls, ['clone', 'gateway', 'cleanSnapshot', 'shortcut']);
  assert.equal(profile.imageId, 'workbay-template-lin1');
  assert.ok(lines.some((line) => /не Windows|без первого запуска/i.test(line)), lines.join('|'));
});

// ---- хранилище ----

test('старый профиль без поля образа читается как workbay-template', async () => {
  const s = await setup();
  const profile = await s.store.create({ name: 'Old', proxyUrl: 'http://1.2.3.4:8080', memoryMb: 4096, cpus: 2 });
  const file = path.join(s.home, 'profiles', profile.id, 'profile.json');
  const data = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  delete data['imageId'];
  await writeFile(file, JSON.stringify(data));
  assert.equal((await s.store.get(profile.id)).imageId, 'workbay-template');
});

test('подложенный в profile.json imageId с опциями — профиль повреждён, в VBoxManage не попадёт', async () => {
  const s = await setup();
  const profile = await s.store.create({ name: 'Old', proxyUrl: 'http://1.2.3.4:8080', memoryMb: 4096, cpus: 2, imageId: 'workbay-template-lin1' });
  const file = path.join(s.home, 'profiles', profile.id, 'profile.json');
  const data = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  assert.equal(data['imageId'], 'workbay-template-lin1');
  for (const evil of ['--evil', 'Windows-Boss', 5, '../x']) {
    await writeFile(file, JSON.stringify({ ...data, imageId: evil }));
    await assert.rejects(s.store.get(profile.id), (e: unknown) => e instanceof ProfileError && e.code === 'corrupt');
  }
});

// ---- окно ----

test('состояние: список образов (по новизне), образ по умолчанию, название образа у профиля', async () => {
  const s = await setup();
  await s.service.create(NEW, PROBE, await s.service.prepareCreate(undefined, undefined, 'workbay-template-lin1'));
  const state = await s.controller.state();
  assert.deepEqual(state.images.map((i) => i.id), ['workbay-template-win2', 'workbay-template-lin1', 'workbay-template']);
  assert.equal(state.defaultImage, 'workbay-template-win2');
  assert.equal(state.profiles[0]!.imageTitle, LINUX_NEW.title);
  assert.deepEqual(Object.keys(state.images[0]!).sort(), ['id', 'os', 'title']);
});

test('состояние: профиль из образа, которого больше нет, показывает id', async () => {
  const s = await setup();
  await s.store.create({ name: 'Gone', proxyUrl: 'http://1.2.3.4:8080', memoryMb: 4096, cpus: 2, imageId: 'workbay-template-gone' });
  assert.equal((await s.controller.state()).profiles[0]!.imageTitle, 'workbay-template-gone');
});

test('окно: создание с выбранным образом доходит до клона из него', async () => {
  const s = await setup();
  await s.controller.create({ ...VALID, image: 'workbay-template-lin1' });
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'done', state.lastJob?.message ?? '');
  assert.deepEqual(s.templates, ['workbay-template-lin1']);
});

test('окно: неизвестный образ — задача падает с понятной ошибкой, ВМ не клонируется', async () => {
  const s = await setup();
  await (async () => s.controller.create({ ...VALID, image: 'workbay-abc1234567' }))().catch(() => undefined);
  const state = await settle(s.controller);
  assert.deepEqual(s.templates, []);
  assert.ok(state.lastJob === null || (state.lastJob.status === 'error' && state.lastJob.errorCode === 'bad-image'));
});

// ---- добавление образа ----

test('ввод: image строка до 64 знаков; остальное — bad-input', () => {
  assert.equal(parseCreateInput({ ...VALID, name: 'A', image: 'workbay-template-lin1' }).image, 'workbay-template-lin1');
  assert.equal(parseCreateInput({ ...VALID, name: 'A' }).image, undefined);
  for (const bad of [5, null, {}, ['x'], 'x'.repeat(65)]) {
    assert.throws(() => parseCreateInput({ ...VALID, name: 'A', image: bad }), (e: unknown) => e instanceof ProfileError && e.code === 'bad-input', JSON.stringify(bad));
  }
});

test('ввод «Добавить образ»: путь .ova/.zip и название; сетевые пути, опции, лишние поля — отказ', () => {
  assert.deepEqual(parseImageImportInput({ path: 'D:\\Images\\a.ova', title: ' Ubuntu ' }), { path: 'D:\\Images\\a.ova', title: ' Ubuntu ' });
  parseImageImportInput({ path: 'D:\\Images\\a.ZIP', title: 'x' });
  const bads: unknown[] = [
    { path: '\\\\srv\\share\\a.ova', title: 'x' }, { path: '//srv/a.ova', title: 'x' }, { path: '-a.ova', title: 'x' }, { path: 'D:\\a.exe', title: 'x' },
    { path: '', title: 'x' }, { path: 'D:\\a.ova', title: '' }, { path: 'D:\\a.ova' }, { path: 5, title: 'x' }, { path: 'D:\\a.ova', title: 5 },
    { path: 'D:\\a.ova', title: 'x', extra: 1 }, { path: 'D:\\' + 'a'.repeat(1100) + '.ova', title: 'x' }, { path: 'D:\\a.ova', title: 'x'.repeat(300) }, null, 'str', [],
  ];
  for (const bad of bads) assert.throws(() => parseImageImportInput(bad), (e: unknown) => e instanceof ProfileError && e.code === 'bad-input', JSON.stringify(bad));
});

test('окно: добавление образа — задача image с ходом, потом образ в списке; повторно пока идёт — busy', async () => {
  const s = await setup();
  let release!: () => void;
  s.hold(new Promise<void>((resolve) => { release = resolve; }));
  const job = await s.controller.importImage({ path: 'D:\\Images\\a.ova', title: 'Новый' });
  assert.equal(job.kind, 'image');
  assert.equal(job.profileId, null);
  await assert.rejects(s.controller.importImage({ path: 'D:\\Images\\b.ova', title: 'Второй' }), (e: unknown) => e instanceof ProfileError && e.code === 'busy');
  await assert.rejects(s.controller.create({ ...VALID }), (e: unknown) => e instanceof ProfileError && e.code === 'busy');
  release();
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'done');
  assert.deepEqual(s.imports, [['D:\\Images\\a.ova', 'Новый']]);
});

test('окно: выбор файла образа отдаёт путь или null', async () => {
  const s = await setup();
  assert.deepEqual(await s.controller.pickImage(), { path: 'D:\\Images\\a.ova' });
});
