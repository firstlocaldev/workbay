import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppController, type AppState } from '../src/app-controller.ts';
import { ProfileError } from '../src/errors.ts';
import { ProxyCheckHistory } from '../src/proxy-checks.ts';
import type { ProxyProbeResult } from '../src/proxy-probe.ts';
import { ProfileStore, type SecretProtector } from '../src/profile-store.ts';
import type { ServiceDeps } from '../src/profile-service.ts';
import { fakeImageDeps, LEGACY_IMAGE } from './helpers/fake-images.ts';

const PASSWORD = 'Pa$$w0rd-Secret-777';
const LOGIN = 'seller-login-42';
const GOOD_HOST = { memoryMb: 65536, freeDiskGb: 300, cpus: 12 };
const GOOD_PROBE: ProxyProbeResult = { ok: true, ip: '203.0.113.7', country: 'DE', timezone: 'Europe/Berlin' };
const BAD_PROBE: ProxyProbeResult = { ok: false, reason: 'прокси не отвечает' };
const PROXY_ONLY = { scheme: 'socks5', host: 'proxy.example.com', port: 1080, username: LOGIN, password: PASSWORD, udp: false };
const DRIVES = [{ letter: 'C', freeGb: 48 }, { letter: 'D', freeGb: 291.6 }];
const VALID = { name: 'Магазин 1', ...PROXY_ONLY };

const protector: SecretProtector = {
  protect: async (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  unprotect: async (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
};

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-appc-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Options {
  template?: boolean;
  probe?: ProxyProbeResult;
  running?: string[];
  fatal?: boolean;
  failOn?: string;
  failWithPassword?: boolean;
  gate?: Promise<void>;
  /** Диск папки данных почти полон (48 ГБ). */
  dataDiskFull?: boolean;
  /** Скачивание ISO с сайта Microsoft (нет — служба его не имеет). */
  windowsIso?: ServiceDeps['windowsIso'];
}

async function setup(options: Options = {}) {
  const home = await mkdtemp(path.join(root, 'h-'));
  const store = new ProfileStore(home, protector);
  const history = new ProxyCheckHistory(home);
  const vboxCalls: string[] = [];
  const probes: string[] = [];
  const folders: string[] = [];
  const builds: Array<{ iso: string; apps?: readonly string[]; variant?: string }> = [];
  const drives = { list: DRIVES, calls: 0 };
  const record = async (name: string, ...rest: string[]) => {
    vboxCalls.push([name, ...rest].join(' '));
    if (options.failOn === name) {
      throw options.failWithPassword ? new Error(`boom ${PASSWORD}`) : new ProfileError('vbox-failed', 'VirtualBox не выполнил команду.');
    }
  };
  const deps: ServiceDeps = {
    store,
    vbox: {
      environment: { vboxManagePath: 'x', version: '7.1.4', warnings: ['Включён Hyper-V: будет медленнее.'] },
      listVmNames: async () => (options.template === false ? [] : ['workbay-template']),
      listRunningVmNames: async () => options.running ?? [],
      getVmInfo: async (name: string) => ({ name, state: 'stopped' as const, rawState: 'poweroff', settings: new Map() }),
      start: async (name: string, mode: string) => {
        await record('start', name, mode);
        if (options.gate) await options.gate;
        return 'started' as const;
      },
      stop: async (name: string, mode: string) => record('stop', name, mode),
      createProfileVm: async (o: { id: string }, _template: string, folder: string) => {
        folders.push(folder);
        await record('createProfileVm', o.id);
      },
      takeCleanSnapshot: async () => undefined,
      resetProfile: async (id: string) => record('resetProfile', id),
      deleteProfileVms: async (id: string) => record('deleteProfileVms', id),
      applyProfileWindow: async () => undefined,
      setProfileResources: async () => undefined,
      verifyProfileIsolation: async (id: string) => record('verifyProfileIsolation', id),
    },
    shortcuts: { create: async (p) => `C:\\Desktop\\${p.name}.lnk`, remove: async () => true },
    probeProxy: async () => {
      probes.push('probe');
      return options.probe ?? GOOD_PROBE;
    },
    gateway: {
      ensureImages: async () => ({ alpineIso: 'a', baseIso: 'b' }),
      create: async (p: { id: string }) => record('createGatewayVm', p.id),
      start: async (p: { id: string }) => record('gatewayStart', p.id),
      purgeSeeds: async () => undefined,
    },
    firstBoot: { run: async (p: { id: string }) => record('firstBoot', p.id) },
    sharedFiles: {
      send: async (p: { id: string }, folder: unknown) => { await record('sendFiles', p.id, String(folder)); return 'Диск подключён.'; },
      remove: async (p: { id: string }) => { await record('removeFiles', p.id); return 'Диск убран.'; },
    },
    ...fakeImageDeps(options.template === false ? [] : undefined),
    template: {
      build: async (iso: string, _step, apps, choice) => {
        builds.push({ iso, ...(apps ? { apps } : {}), ...(choice?.variant ? { variant: choice.variant } : {}) });
        return record('template', iso);
      },
    },
    ...(options.windowsIso ? { windowsIso: options.windowsIso } : {}),
    templateImport: { import: async () => undefined },
    detectHost: async () => (options.dataDiskFull ? { ...GOOD_HOST, freeDiskGb: 48 } : GOOD_HOST),
    vmsFolder: 'D:\\workbay\\vms',
    listDrives: async () => {
      drives.calls++;
      return drives.list;
    },
    ensureFolder: async () => undefined,
  };
  const controller = new AppController({
    createDeps: async () => {
      if (options.fatal) throw new ProfileError('no-vbox', 'VirtualBox не найден.');
      return deps;
    },
    history,
    pickIso: async () => 'D:\\ISO\\win.iso',
    pickFolder: async () => 'D:\\Files',
    pickImage: async () => 'D:\\Images\\a.ova',
    installVirtualBox: async (progress) => { progress('install'); record('vbox-install'); return 'VirtualBox установлен.'; },
    findNearbyImages: async () => [],
  });
  return { controller, store, history, vboxCalls, probes, home, folders, drives, builds };
}

async function settle(controller: AppController): Promise<AppState> {
  for (let i = 0; i < 400; i++) {
    const state = await controller.state();
    if (!state.job) return state;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('операция не закончилась');
}

const noSecrets = (value: unknown, label: string) => {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(PASSWORD), `пароль утёк: ${label}`);
  assert.ok(!text.includes(encodeURIComponent(PASSWORD)), `закодированный пароль утёк: ${label}`);
  assert.ok(!text.includes(LOGIN), `логин утёк: ${label}`);
};

// ---- состояние ----

test('состояние: список профилей, шаблон, предупреждения; логина и пароля прокси нет', async () => {
  const s = await setup();
  assert.deepEqual((await s.controller.state()).profiles, []);
  const job = await s.controller.create(VALID);
  assert.equal(job.status, 'running');
  const state = await settle(s.controller);
  assert.equal(state.fatal, null);
  assert.equal(state.template, true);
  assert.deepEqual(state.warnings, ['Включён Hyper-V: будет медленнее.']);
  assert.equal(state.profiles.length, 1);
  const profile = state.profiles[0]!;
  assert.equal(profile.name, 'Магазин 1');
  assert.deepEqual(profile.proxy, { scheme: 'socks5', host: 'proxy.example.com', port: 1080 });
  assert.equal(profile.state, 'stopped');
  assert.equal(profile.country, 'DE');
  assert.equal(profile.lastCheck?.ip, '203.0.113.7');
  assert.equal(profile.lastCheck?.ok, true);
  noSecrets(state, 'состояние');
  noSecrets(await s.controller.state(), 'состояние (повторно)');
});

test('состояние: запущенный профиль показывается как работает', async () => {
  const running: string[] = [];
  const s = await setup({ running });
  const profile = await s.store.create({ name: 'A', proxyUrl: 'http://1.2.3.4:8080', ...GOOD_HOST });
  assert.equal((await s.controller.state()).profiles[0]!.state, 'stopped');
  running.push(`workbay-${profile.id}`);
  await new Promise((resolve) => setTimeout(resolve, 2100)); // состояние ВМ кэшируется на 2 секунды
  assert.equal((await s.controller.state()).profiles[0]!.state, 'running');
});

test('нет VirtualBox: состояние отдаёт сообщение вместо падения', async () => {
  const s = await setup({ fatal: true });
  const state = await s.controller.state();
  assert.equal(state.fatal, 'VirtualBox не найден.');
  assert.deepEqual(state.profiles, []);
});

test('нет шаблона Windows: окно просит ISO', async () => {
  const s = await setup({ template: false });
  assert.equal((await s.controller.state()).template, false);
});

// ---- проверка входных данных ----

const rejected = async (promise: Promise<unknown>, code = 'bad-input') => {
  await assert.rejects(promise, (error: unknown) => error instanceof ProfileError && (error.code === code || code === '*'));
};

test('создание: плохие данные — отказ с понятным текстом, ничего не создаётся и не запускается', async () => {
  const s = await setup();
  const bads: Array<Record<string, unknown>> = [
    { ...VALID, scheme: 'ftp' },
    { ...VALID, scheme: 'https' },
    { ...VALID, scheme: undefined },
    { ...VALID, port: 0 },
    { ...VALID, port: 65536 },
    { ...VALID, port: -1 },
    { ...VALID, port: 1.5 },
    { ...VALID, port: 'abc' },
    { ...VALID, port: '' },
    { ...VALID, port: null },
    { ...VALID, port: {} },
    { ...VALID, host: '' },
    { ...VALID, host: 'a/b' },
    { ...VALID, host: 'user@host' },
    { ...VALID, host: 'http://evil.example' },
    { ...VALID, host: 'host with space' },
    { ...VALID, host: '-oProxyCommand=calc' },
    { ...VALID, host: 5 },
    { ...VALID, name: '' },
    { ...VALID, name: '   ' },
    { ...VALID, name: 'x'.repeat(101) },
    { ...VALID, name: 7 },
    { ...VALID, username: 5 },
    { ...VALID, username: 'u'.repeat(1000) },
    { ...VALID, username: '', password: 'only-password' },
    { ...VALID, password: 'p'.repeat(1000) },
    { ...VALID, password: 'bad\u0000pass' },
    { ...VALID, scheme: 'http', udp: true },
    { ...VALID, udp: 'yes' },
    { ...VALID, allowUnreachable: 1 },
    { ...VALID, extra: 'field' },
    { ...VALID, __proto__: { admin: true }, constructor: 1 },
  ];
  for (const bad of bads) {
    await rejected(Promise.resolve().then(() => s.controller.create(bad)), '*');
  }
  for (const notAnObject of [null, 'text', 42, [], undefined]) await rejected(Promise.resolve().then(() => s.controller.create(notAnObject)));
  assert.deepEqual(s.vboxCalls, []);
  assert.deepEqual(await s.store.list(), []);
  assert.equal(s.controller.busy, false);
});

test('проверка прокси: те же правила, пароль в ошибках не повторяется', async () => {
  const s = await setup();
  for (const bad of [{ ...PROXY_ONLY, port: 99999 }, { ...PROXY_ONLY, host: 'a b' }, { ...PROXY_ONLY, scheme: 'x' }]) {
    await assert.rejects(Promise.resolve().then(() => s.controller.probe(bad)), (error: unknown) => {
      assert.ok(error instanceof ProfileError);
      noSecrets(error.message, 'ошибка проверки');
      return true;
    });
  }
  assert.deepEqual(s.probes, []);
});

test('проверка прокси: результат для показа (страна по-русски), в ответе нет логина и пароля', async () => {
  const s = await setup();
  const view = await s.controller.probe(PROXY_ONLY);
  assert.deepEqual(view, { ok: true, ip: '203.0.113.7', country: 'DE', countryName: 'Германия', timezone: 'Europe/Berlin' });
  noSecrets(view, 'проверка');
  const failed = await (await setup({ probe: BAD_PROBE })).controller.probe(PROXY_ONLY);
  assert.deepEqual(failed, { ok: false, reason: 'прокси не отвечает' });
});

test('адреса профилей: только проверенный номер, иначе отказ', async () => {
  const s = await setup();
  for (const id of ['', '-abc', '../../x', 'abc/def', 'ABCDEFGHIJ', 5, null, undefined, ['abcdefghij'], { id: 'abcdefghij' }, 'x'.repeat(40), 'abcdefghij\n']) {
    for (const call of [s.controller.start, s.controller.stop, s.controller.checkProfile] as Array<(raw: unknown) => Promise<unknown>>) {
      await rejected(Promise.resolve().then(() => call.call(s.controller, { id })));
    }
    await rejected(Promise.resolve().then(() => s.controller.reset({ id, confirm: true })));
    await rejected(Promise.resolve().then(() => s.controller.remove({ id, confirm: true })));
  }
  await rejected(Promise.resolve().then(() => s.controller.start({ id: 'abcdefghij', extra: 1 })));
  assert.deepEqual(s.vboxCalls, []);
});

test('сброс и удаление без подтверждения — отказ, ничего не тронуто', async () => {
  const s = await setup();
  const profile = await s.store.create({ name: 'A', proxyUrl: 'http://1.2.3.4:8080', ...GOOD_HOST });
  for (const confirm of [undefined, false, 'true', 1, null]) {
    await rejected(Promise.resolve().then(() => s.controller.reset({ id: profile.id, confirm })), 'not-confirmed');
    await rejected(Promise.resolve().then(() => s.controller.remove({ id: profile.id, confirm })), 'not-confirmed');
  }
  await rejected(Promise.resolve().then(() => s.controller.reset({ id: profile.id })), 'not-confirmed');
  assert.deepEqual(s.vboxCalls, []);
  assert.equal((await s.store.list()).length, 1);
});

test('шаблон: путь ISO — только строка до 1024 знаков, сетевые пути отвергаются', async () => {
  const s = await setup({ template: false });
  for (const iso of ['', 5, null, undefined, 'x'.repeat(1025), '\\\\server\\share\\win.iso', '//server/share/win.iso']) {
    await rejected(Promise.resolve().then(() => s.controller.buildTemplate({ iso })));
  }
  await rejected(Promise.resolve().then(() => s.controller.buildTemplate({ iso: 'D:\\a.iso', extra: 1 })));
  assert.deepEqual(s.vboxCalls, []);
});

// ---- создание ----

test('создание: шаги по порядку, профиль и его настройки сохранены, пароль только в хранилище', async () => {
  const s = await setup();
  await s.controller.create(VALID);
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'done');
  assert.match(state.lastJob?.message ?? '', /создан/);
  assert.deepEqual(s.vboxCalls.map((c) => c.split(' ')[0]), ['createProfileVm', 'createGatewayVm', 'firstBoot']);
  assert.ok(state.lastJob!.lines.length >= 3);
  noSecrets(state.lastJob, 'ход создания');
  const [stored] = await s.store.list();
  assert.equal(stored!.proxy.password, PASSWORD);
  assert.equal(stored!.proxy.username, LOGIN);
  assert.equal(stored!.country, 'DE');
  // пароль не лежит ни в одном файле папки данных открытым текстом
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files.push(full);
    }
  };
  await walk(s.home);
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    assert.ok(!text.includes(PASSWORD) && !text.includes(LOGIN), `открытый текст в ${path.basename(file)}`);
  }
  assert.ok(vboxArgsClean(s.vboxCalls));
});

function vboxArgsClean(calls: string[]): boolean {
  return calls.every((call) => !call.includes(PASSWORD) && !call.includes(LOGIN));
}

test('создание: прокси не отвечает — без согласия профиль не создаётся, с согласием создаётся', async () => {
  const s = await setup({ probe: BAD_PROBE });
  await s.controller.create(VALID);
  const failed = await settle(s.controller);
  assert.equal(failed.lastJob?.status, 'error');
  assert.equal(failed.lastJob?.errorCode, 'proxy-unreachable');
  assert.deepEqual(await s.store.list(), []);
  assert.deepEqual(s.vboxCalls, []);
  noSecrets(failed.lastJob, 'ошибка прокси');

  await s.controller.create({ ...VALID, allowUnreachable: true });
  const ok = await settle(s.controller);
  assert.equal(ok.lastJob?.status, 'done');
  const [stored] = await s.store.list();
  assert.equal(stored!.country, undefined);
  assert.equal(ok.profiles[0]!.lastCheck?.ok, false);
});

test('создание: проверка до создания запоминается — второй запрос через прокси не нужен', async () => {
  const s = await setup();
  await s.controller.probe(PROXY_ONLY);
  await s.controller.create(VALID);
  await settle(s.controller);
  assert.equal(s.probes.length, 1);
});

test('создание: сбой на середине — понятная ошибка, всё созданное откатывается, пароль не утекает', async () => {
  const s = await setup({ failOn: 'firstBoot', failWithPassword: true });
  await s.controller.create(VALID);
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'error');
  assert.match(state.lastJob?.message ?? '', /Не получилось выполнить действие/);
  noSecrets(state, 'после сбоя');
  assert.deepEqual(await s.store.list(), []);
  assert.ok(s.vboxCalls.includes(`deleteProfileVms ${s.vboxCalls.find((c) => c.startsWith('createProfileVm'))!.split(' ')[1]}`));
});

test('создание без шаблона Windows: человеческая ошибка', async () => {
  const s = await setup({ template: false });
  await s.controller.create(VALID);
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'error');
  assert.match(state.lastJob?.message ?? '', /шаблон Windows/i);
});

// ---- одна операция за раз ----

test('пока идёт операция, вторая отклоняется (busy), а состояние показывает «готовится»', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const s = await setup({ gate });
  const profile = await s.store.create({ name: 'A', proxyUrl: 'http://1.2.3.4:8080', ...GOOD_HOST });
  await s.controller.start({ id: profile.id });
  assert.equal(s.controller.busy, true);
  await rejected(Promise.resolve().then(() => s.controller.start({ id: profile.id })), 'busy');
  await rejected(Promise.resolve().then(() => s.controller.create(VALID)), 'busy');
  await rejected(Promise.resolve().then(() => s.controller.remove({ id: profile.id, confirm: true })), 'busy');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const busyState = await s.controller.state();
  assert.equal(busyState.profiles[0]!.state, 'preparing');
  assert.equal(busyState.job?.kind, 'start');
  release();
  const done = await settle(s.controller);
  assert.equal(done.lastJob?.status, 'done');
  assert.match(done.lastJob?.message ?? '', /запущен/);
});

// ---- действия ----

test('запуск: изоляция сети → шлюз → окно профиля; остановка; сброс; удаление с чисткой памяти проверок', async () => {
  const s = await setup();
  const profile = await s.store.create({ name: 'A', proxyUrl: 'http://1.2.3.4:8080', ...GOOD_HOST });
  await s.history.record(profile.id, GOOD_PROBE);

  await s.controller.start({ id: profile.id });
  await settle(s.controller);
  assert.deepEqual(s.vboxCalls.map((c) => c.split(' ')[0]), ['verifyProfileIsolation', 'gatewayStart', 'start']);

  s.vboxCalls.length = 0;
  await s.controller.reset({ id: profile.id, confirm: true });
  assert.equal((await settle(s.controller)).lastJob?.status, 'done');
  assert.ok(s.vboxCalls[0]!.startsWith('resetProfile'));

  s.vboxCalls.length = 0;
  await s.controller.remove({ id: profile.id, confirm: true });
  const after = await settle(s.controller);
  assert.equal(after.lastJob?.status, 'done');
  assert.deepEqual(after.profiles, []);
  assert.equal(await s.history.get(profile.id), undefined);
  assert.ok(s.vboxCalls[0]!.startsWith('deleteProfileVms'));
});

test('профиль ищется только по номеру: имя, похожее на чужой номер, не подходит', async () => {
  const s = await setup();
  await s.store.create({ name: 'abcdefghij', proxyUrl: 'http://1.2.3.4:8080', ...GOOD_HOST });
  await s.controller.start({ id: 'abcdefghij' });
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'error');
  assert.equal(state.lastJob?.errorCode, 'not-found');
  assert.deepEqual(s.vboxCalls, []);
});

test('проверка прокси профиля: результат запоминается и показывается в списке', async () => {
  const s = await setup();
  const profile = await s.store.create({ name: 'A', proxyUrl: `socks5://${LOGIN}:${PASSWORD}@1.2.3.4:1080`, ...GOOD_HOST });
  const view = await s.controller.checkProfile({ id: profile.id });
  assert.equal(view.ip, '203.0.113.7');
  const state = await s.controller.state();
  assert.equal(state.profiles[0]!.lastCheck?.ip, '203.0.113.7');
  noSecrets(state, 'список после проверки');
  noSecrets(view, 'проверка профиля');
  await rejected(s.controller.checkProfile({ id: 'zzzzzzzzzz' }), 'not-found');
});

test('шаблон: запускается как задача, итог понятный; выбор ISO возвращает путь', async () => {
  const s = await setup({ template: false });
  await s.controller.buildTemplate({ iso: 'D:\\ISO\\Win10.iso' });
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'done');
  assert.deepEqual(s.vboxCalls, ['template D:\\ISO\\Win10.iso']);
  assert.deepEqual(await s.controller.pickIso(), { path: 'D:\\ISO\\win.iso' });
});

test('«Передать файлы»: задача по номеру профиля, папка уходит службе; «Убрать диск» — отдельная задача', async () => {
  const s = await setup();
  const profile = await s.store.create({ name: 'A', proxyUrl: 'socks5://1.2.3.4:1080', ...GOOD_HOST });
  assert.deepEqual(await s.controller.pickFolder(), { path: 'D:\\Files' });
  await s.controller.sendFiles({ id: profile.id, folder: 'D:\\Files' });
  const sent = await settle(s.controller);
  assert.equal(sent.lastJob?.status, 'done');
  assert.equal(sent.lastJob?.kind, 'files');
  assert.deepEqual(s.vboxCalls, [`sendFiles ${profile.id} D:\\Files`]);
  await s.controller.removeFiles({ id: profile.id });
  assert.equal((await settle(s.controller)).lastJob?.status, 'done');
  assert.deepEqual(s.vboxCalls.at(-1), `removeFiles ${profile.id}`);
});

test('«Передать файлы»: плохое тело и чужой номер — отказ, служба не зовётся', async () => {
  const s = await setup();
  const profile = await s.store.create({ name: 'A', proxyUrl: 'socks5://1.2.3.4:1080', ...GOOD_HOST });
  for (const raw of [null, {}, { id: profile.id }, { id: '../x', folder: 'D:\\F' }, { id: profile.id, folder: 'D:\\F', extra: 1 }, { id: profile.id, folder: 7 }]) {
    assert.throws(() => s.controller.sendFiles(raw), (e: unknown) => e instanceof ProfileError && e.code === 'bad-input');
  }
  assert.throws(() => s.controller.removeFiles({ id: profile.id, folder: 'x' }), (e: unknown) => e instanceof ProfileError);
  assert.equal(s.controller.busy, false);
  await s.controller.sendFiles({ id: 'zzzzzzzzzz', folder: 'D:\\F' });
  const failed = (await settle(s.controller)).lastJob!;
  assert.equal(failed.status, 'error');
  assert.equal(failed.errorCode, 'not-found');
  assert.deepEqual(s.vboxCalls, []);
});

// ---- выбор диска ----

test('диски: список с местом, недоступный с пояснением, диск по умолчанию; путей в ответе нет', async () => {
  const s = await setup();
  const view = await s.controller.drives();
  assert.equal(view.defaultLetter, 'D');
  assert.deepEqual(view.drives.map((d) => [d.letter, d.freeGb, d.usable]), [['C', 48, false], ['D', 291, true]]);
  assert.match(view.drives[0]!.reason ?? '', /60/);
  assert.ok(!JSON.stringify(view).includes('\\'));
});

test('создание с диском D: ВМ уходят на D, путь сохранён, место проверено на D (а не на диске данных)', async () => {
  const s = await setup({ dataDiskFull: true });
  await s.controller.create({ ...VALID, drive: 'd' });
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'done', JSON.stringify(state.lastJob));
  assert.deepEqual(s.folders, ['D:\\Workbay\\vms']);
  const [profile] = await s.store.list();
  assert.equal(profile!.vmsFolder, 'D:\\Workbay\\vms');
});

test('создание без диска: прежнее поведение (диск папки данных, 48 ГБ — отказ)', async () => {
  const s = await setup({ dataDiskFull: true });
  await s.controller.create(VALID);
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'error');
  assert.match(state.lastJob?.message ?? '', /Мало места/);
  assert.deepEqual(await s.store.list(), []);
});

test('создание: на выбранном диске мало места — отказ, профиль не создан', async () => {
  const s = await setup();
  await s.controller.create({ ...VALID, drive: 'C' });
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'error');
  assert.match(state.lastJob?.message ?? '', /C:/);
  assert.deepEqual(s.folders, []);
  assert.deepEqual(await s.store.list(), []);
});

test('создание: подмена диска (путь, «D:», чужая буква, число) — отказ до начала задачи', async () => {
  const s = await setup();
  for (const drive of ['D:', 'D:\\x', '..\\..', '\\\\srv\\share', 'DD', '', 5, null, ['D']]) {
    await assert.rejects(async () => s.controller.create({ ...VALID, drive }), (e: unknown) => e instanceof ProfileError && e.code === 'bad-drive', String(drive));
  }
  assert.equal(s.controller.busy, false);
  await s.controller.create({ ...VALID, drive: 'Z' });
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'error');
  assert.deepEqual(s.folders, []);
  assert.deepEqual(await s.store.list(), []);
});

// ---- выбор Windows: вариант, язык, скачивание образа ----

test('шаблон: вариант из окна доходит до сборки (нет — облегчённая); незнакомый вариант отвергается до задачи', async () => {
  const s = await setup({ template: false });
  for (const variant of ['fast', 'LITE', 5, null, {}, ['original']]) {
    await rejected(Promise.resolve().then(() => s.controller.buildTemplate({ iso: 'D:\\a.iso', variant })));
  }
  assert.equal(s.builds.length, 0);
  await s.controller.buildTemplate({ iso: 'D:\\a.iso', variant: 'original' });
  await settle(s.controller);
  await s.controller.buildTemplate({ iso: 'D:\\b.iso' });
  await settle(s.controller);
  assert.deepEqual(s.builds.map((b) => [b.iso, b.variant]), [['D:\\a.iso', 'original'], ['D:\\b.iso', 'lite']]);
});

test('состояние: языки Windows для окна — код и название, без имён Microsoft и адресов', async () => {
  const s = await setup({ template: false });
  const { windowsLanguages } = await s.controller.state();
  assert.deepEqual(windowsLanguages.map((l) => l.id), ['en-US', 'en-GB', 'ru-RU', 'uk-UA', 'de-DE', 'fr-FR', 'es-ES', 'pl-PL', 'pt-BR', 'it-IT', 'tr-TR']);
  assert.deepEqual(Object.keys(windowsLanguages[0]!).sort(), ['id', 'label']);
  assert.ok(!JSON.stringify(windowsLanguages).includes('http'));
});

test('скачивание ISO: язык только из таблицы; запускается задачей; «уже скачан» отдаёт путь; лишние поля и адреса — отказ', async () => {
  const downloads: string[] = [];
  const s = await setup({
    template: false,
    windowsIso: {
      download: async (language: unknown) => { downloads.push(String(language)); return `D:\\data\\windows-iso\\${language}.iso`; },
      existing: async (language: unknown) => (language === 'ru-RU' ? 'D:\\data\\windows-iso\\ru-RU.iso' : null),
    },
  });
  for (const body of [{}, { language: '' }, { language: 'xx-XX' }, { language: '../ru-RU' }, { language: 5 }, { language: null }, { language: 'ru-RU', url: 'https://evil.example/a.iso' }, { language: 'ru-RU', host: 'x' }]) {
    await rejected(Promise.resolve().then(() => s.controller.downloadIso(body)));
    await rejected(s.controller.isoDownloaded(body));
  }
  assert.deepEqual(downloads, []);
  const job = await s.controller.downloadIso({ language: 'ru-RU' });
  assert.equal(job.kind, 'iso');
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'done');
  assert.deepEqual(downloads, ['ru-RU']);
  assert.deepEqual(await s.controller.isoDownloaded({ language: 'ru-RU' }), { path: 'D:\\data\\windows-iso\\ru-RU.iso' });
  assert.deepEqual(await s.controller.isoDownloaded({ language: 'en-US' }), { path: null });
});

test('скачивание ISO: служба без загрузчика и сбой Microsoft — понятная ошибка задачи, а не падение', async () => {
  const none = await setup({ template: false });
  await none.controller.downloadIso({ language: 'en-US' });
  const failed = await settle(none.controller);
  assert.equal(failed.lastJob?.status, 'error');
  assert.equal(failed.lastJob?.errorCode, 'iso-unavailable');
  const blocked = await setup({
    template: false,
    windowsIso: {
      download: async () => { throw new ProfileError('iso-blocked', 'Microsoft не отдаёт файл из вашей страны. Включите VPN и нажмите ещё раз — или скачайте ISO вручную и укажите файл.'); },
      existing: async () => null,
    },
  });
  await blocked.controller.downloadIso({ language: 'ru-RU' });
  const state = await settle(blocked.controller);
  assert.equal(state.lastJob?.errorCode, 'iso-blocked');
  assert.match(state.lastJob?.message ?? '', /Включите VPN/);
});

test('названия образов: русское и английское доходят до окна без лишних полей', async () => {
  const s = await setup();
  const state = await s.controller.state();
  assert.deepEqual(Object.keys(state.images[0]!).sort(), ['id', 'os', 'title']);
});
