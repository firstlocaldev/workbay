import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AppController, type AppState } from '../src/app-controller.ts';
import { AppServer } from '../src/app-server.ts';
import { buildLauncherScript, createAppShortcut } from '../src/app-shortcut.ts';
import { ProfileError } from '../src/errors.ts';
import type { ServiceDeps } from '../src/profile-service.ts';
import { ProxyCheckHistory } from '../src/proxy-checks.ts';
import { ShortcutManager } from '../src/shortcut.ts';

const GOOD_HOST = { memoryMb: 65536, freeDiskGb: 300, cpus: 12 };
const EXE = 'D:\\Apps\\Workbay\\Workbay.exe';
const READY_IMAGE = { id: 'workbay-template-ab12cd34', title: 'Windows 10', os: 'windows' as const, createdAt: '2026-12-14T00:00:00.000Z' };

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-setup-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Setup {
  controller: AppController;
  imports: string[];
  titles: string[];
  installs: string[];
  state: { vbox: boolean; template: boolean };
}

/** Окно без настоящего VirtualBox: он «появляется» после установки, шаблон — после импорта. */
function setup(options: { vboxMissingCode?: string; installFails?: boolean; nearby?: string[] } = {}): Setup {
  const state = { vbox: options.vboxMissingCode === undefined, template: false };
  const imports: string[] = [];
  const titles: string[] = [];
  const installs: string[] = [];
  const deps = {
    store: { list: async () => [], create: async () => undefined, delete: async () => undefined, update: async () => undefined },
    vbox: {
      environment: { vboxManagePath: 'x', version: '7.2.22', warnings: ['Включён Hyper-V: будет медленнее.'] },
      listVmNames: async () => (state.template ? ['workbay-template'] : []),
      listRunningVmNames: async () => [],
    },
    templateImport: { import: async () => { throw new Error('мастер импортирует через каталог образов'); } },
    images: { list: async () => (state.template ? [READY_IMAGE] : []), get: async () => READY_IMAGE },
    imageImport: { import: async (file: string, title: string) => { imports.push(file); titles.push(title); state.template = true; return READY_IMAGE; } },
    detectHost: async () => GOOD_HOST,
  } as unknown as ServiceDeps;
  const controller = new AppController({
    createDeps: async () => {
      if (!state.vbox) throw new ProfileError(options.vboxMissingCode ?? 'no-virtualbox', 'VirtualBox не найден. Установите VirtualBox 7 и повторите.');
      return deps;
    },
    history: new ProxyCheckHistory(root),
    pickIso: async () => null,
    pickFolder: async () => null,
    pickImage: async () => 'D:\\Downloads\\Workbay-Windows.zip',
    findNearbyImages: async () => options.nearby ?? [],
    installVirtualBox: async (progress) => {
      progress('Скачиваю…');
      installs.push('install');
      if (options.installFails) throw new ProfileError('vbox-signature', 'У скачанного установщика нет действительной подписи Oracle.');
      state.vbox = true;
      return 'VirtualBox установлен.';
    },
  });
  return { controller, imports, titles, installs, state };
}

async function settle(controller: AppController): Promise<AppState> {
  for (let i = 0; i < 400; i++) {
    const state = await controller.state();
    if (!state.job) return state;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('операция не закончилась');
}

const rejectedWith = (action: () => unknown, code: string) =>
  assert.rejects(async () => action(), (error: unknown) => error instanceof ProfileError && error.code === code, code);

// ---- экран «Нужен VirtualBox» ----

test('состояние: нет VirtualBox — код no-virtualbox (окно покажет кнопку установки), профилей нет', async () => {
  const s = setup({ vboxMissingCode: 'no-virtualbox' });
  const state = await s.controller.state();
  assert.equal(state.fatalCode, 'no-virtualbox');
  assert.match(state.fatal ?? '', /VirtualBox/);
  assert.deepEqual(state.profiles, []);
});

test('состояние: старая версия — тоже код для экрана установки; обычный сбой — свой код; всё хорошо — null', async () => {
  assert.equal((await setup({ vboxMissingCode: 'vbox-version' }).controller.state()).fatalCode, 'vbox-version');
  assert.equal((await setup({ vboxMissingCode: 'vbox-failed' }).controller.state()).fatalCode, 'vbox-failed');
  const ok = await setup().controller.state();
  assert.equal(ok.fatal, null);
  assert.equal(ok.fatalCode, null);
});

test('установка VirtualBox: задача идёт, после неё состояние без ошибки (служба пересобрана)', async () => {
  const s = setup({ vboxMissingCode: 'no-virtualbox' });
  const job = await s.controller.installVirtualBox({});
  assert.equal(job.kind, 'vbox');
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'done');
  assert.equal(state.lastJob?.message, 'VirtualBox установлен.');
  assert.deepEqual(s.installs, ['install']);
  assert.equal(state.fatal, null);
  assert.equal(state.template, false, 'после VirtualBox окно просит шаблон Windows');
});

test('установка VirtualBox: отказ проверки подписи доходит до человека текстом, не падает', async () => {
  const s = setup({ vboxMissingCode: 'no-virtualbox', installFails: true });
  await s.controller.installVirtualBox({});
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'error');
  assert.equal(state.lastJob?.errorCode, 'vbox-signature');
  assert.equal(state.fatalCode, 'no-virtualbox');
});

test('установка VirtualBox: любые поля в запросе — отказ, пока идёт другая задача — «занято»', async () => {
  const s = setup({ vboxMissingCode: 'no-virtualbox' });
  for (const body of [{ url: 'http://evil.example/x.exe' }, { path: 'C:\\x.exe' }, [], null, 'x']) {
    await rejectedWith(() => s.controller.installVirtualBox(body), 'bad-input');
  }
  assert.deepEqual(s.installs, []);
  await s.controller.installVirtualBox({});
  await rejectedWith(() => s.controller.installVirtualBox({}), 'busy');
  await settle(s.controller);
});

// ---- готовый Windows ----

test('импорт готового Windows: путь уходит службе как есть после проверки, шаблон появляется', async () => {
  const s = setup();
  assert.equal((await s.controller.state()).template, false);
  await s.controller.importTemplate({ path: ' D:\\Downloads\\Workbay-Windows.zip ' });
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.kind, 'import');
  assert.equal(state.lastJob?.status, 'done');
  assert.deepEqual(s.imports, ['D:\\Downloads\\Workbay-Windows.zip']);
  assert.deepEqual(s.titles, ['Windows 10'], 'образ попадает в общий список под понятным названием');
  assert.equal(state.template, true);
  assert.equal(state.defaultImage, READY_IMAGE.id, 'сразу выбран в форме «Новый профиль»');
  assert.deepEqual(state.images.map((i) => i.title), ['Windows 10']);
  assert.deepEqual(state.warnings, ['Включён Hyper-V: будет медленнее.'], 'предупреждение про Hyper-V видно и на этом экране');
});

test('импорт готового Windows: сетевой путь, пустой путь, лишние поля, не текст — отказ до задачи', async () => {
  const s = setup();
  for (const body of [{ path: '\\\\server\\share\\a.zip' }, { path: '//server/share/a.zip' }, { path: '' }, {}, { path: 5 }, { path: 'a.zip', extra: 1 }, { path: 'x'.repeat(1025) }, null]) {
    await rejectedWith(() => s.controller.importTemplate(body), 'bad-input');
  }
  assert.equal(s.controller.busy, false);
  assert.deepEqual(s.imports, []);
});

test('готовый Windows рядом с программой: окно получает список файлов, лишних полей нет', async () => {
  assert.deepEqual(await setup({ nearby: ['D:\\Apps\\Workbay\\Workbay-Windows.zip'] }).controller.nearbyImages(), { files: ['D:\\Apps\\Workbay\\Workbay-Windows.zip'] });
  assert.deepEqual(await setup().controller.nearbyImages(), { files: [] });
});

test('выбор файла готового Windows: возвращается только путь', async () => {
  assert.deepEqual(await setup().controller.pickImage(), { path: 'D:\\Downloads\\Workbay-Windows.zip' });
});

// ---- маршруты и exe ----

const TOKEN = 'a'.repeat(64);
const calls: string[] = [];
const stubApi = {
  busy: false,
  state: async () => ({ fatal: null, fatalCode: null, template: true, warnings: [], profiles: [], job: null, lastJob: null }),
  importTemplate: async () => { calls.push('importTemplate'); return { id: 'j1' } as never; },
  installVirtualBox: async () => { calls.push('installVirtualBox'); return { id: 'j2' } as never; },
  pickImage: async () => ({ path: null }),
  nearbyImages: async () => { calls.push('nearby'); return { files: [] }; },
} as never;

function request(port: number, options: { method?: string; path: string; token?: boolean; body?: string; origin?: boolean }): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
    if (options.token !== false) headers['X-WORKBAY-Token'] = TOKEN;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.origin !== false && options.method === 'POST') headers['Origin'] = `http://127.0.0.1:${port}`;
    const req = http.request({ host: '127.0.0.1', port, path: options.path, method: options.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

test('маршруты: установка и импорт — только POST с токеном; без токена и GET — отказ, задачи не запускаются', async () => {
  calls.length = 0;
  const server = new AppServer({ api: stubApi, token: TOKEN, readAsset: async () => Buffer.from('x') });
  const port = await server.start();
  try {
    assert.equal((await request(port, { method: 'POST', path: '/api/virtualbox/install', body: '{}' })).status, 202);
    assert.equal((await request(port, { method: 'POST', path: '/api/template/import', body: '{"path":"a.zip"}' })).status, 202);
    assert.equal((await request(port, { method: 'POST', path: '/api/images/nearby', body: '{}' })).status, 200);
    assert.equal((await request(port, { method: 'POST', path: '/api/images/nearby', body: '{}', token: false })).status >= 400, true);
    assert.deepEqual(calls, ['installVirtualBox', 'importTemplate', 'nearby']);
    calls.length = 0;
    for (const bad of [
      { method: 'POST', path: '/api/virtualbox/install', body: '{}', token: false },
      { method: 'POST', path: '/api/virtualbox/install', body: '{}', origin: false },
      { method: 'POST', path: '/api/template/import', body: '{}', token: false },
      { method: 'GET', path: '/api/virtualbox/install' },
      { method: 'GET', path: '/api/template/import' },
    ]) {
      const res = await request(port, bad);
      assert.ok(res.status >= 400, JSON.stringify(bad));
    }
    assert.deepEqual(calls, []);
  } finally {
    await server.stop();
  }
});

test('страница из exe: файлы берутся из вложений, неизвестное имя не читается; без источника сервер не создаётся', async () => {
  const reads: string[] = [];
  const server = new AppServer({ api: stubApi, token: TOKEN, readAsset: async (file) => { reads.push(file); return Buffer.from(`asset:${file}`); } });
  const port = await server.start();
  try {
    const page = await request(port, { path: `/?t=${TOKEN}` });
    assert.equal(page.status, 200);
    assert.equal(page.text, 'asset:index.html');
    assert.equal((await request(port, { path: '/app.js' })).text, 'asset:app.js');
    assert.equal((await request(port, { path: '/..%2f..%2fsecret.txt' })).status, 404);
    assert.equal((await request(port, { path: '/src/cli.ts' })).status, 404);
    assert.deepEqual(reads, ['index.html', 'app.js']);
  } finally {
    await server.stop();
  }
  assert.throws(() => new AppServer({ api: stubApi, token: TOKEN }), ProfileError);
});

test('ярлык приложения для exe: запускается сам exe, без пути к cli.ts', async () => {
  const script = buildLauncherScript(EXE);
  assert.match(script, /shell\.Run """D:\\Apps\\Workbay\\Workbay\.exe"" app", 0, False/);
  assert.doesNotMatch(script, /cli\.ts/);
  assert.match(script, /CurrentDirectory = "D:\\Apps\\Workbay"/);
  // Из исходников — как раньше.
  assert.match(buildLauncherScript('C:\\node\\node.exe', 'D:\\w\\src\\cli.ts'), /shell\.Run """C:\\node\\node\.exe"" ""D:\\w\\src\\cli\.ts"" app", 0, False/);
  const made: Array<{ target: string; arguments: string; workingDirectory: string }> = [];
  const home = await mkdtemp(path.join(root, 'sc-'));
  await createAppShortcut({ createLink: async (spec) => { made.push(spec); return 'x.lnk'; } }, home, EXE, undefined, 'C:\\Windows');
  assert.equal(made[0]!.workingDirectory, 'D:\\Apps\\Workbay');
  assert.match(made[0]!.arguments, /workbay-app\.vbs"$/);
});

test('ярлык профиля для exe: аргументы «start <id>» без cli.ts; свой ярлык узнаётся по ним', async () => {
  const runs: string[] = [];
  const manager = new ShortcutManager(root, { nodePath: EXE }, async (_script, stdin) => {
    runs.push(Buffer.from(stdin, 'base64').toString('utf8'));
    return '';
  });
  const target = await manager.create({ id: 'abcdef1234', name: 'Магазин' });
  assert.ok(target.endsWith('Магазин.lnk'));
  const payload = JSON.parse(runs[0]!) as { target: string; arguments: string; workingDirectory: string };
  assert.equal(payload.target, EXE);
  assert.equal(payload.arguments, 'start abcdef1234');
  assert.equal(payload.workingDirectory, 'D:\\Apps\\Workbay');
});

// ---- страница ----

test('страница: экран VirtualBox и экран «Нужна Windows» (одна кнопка, способы в «Настройках»), без inline-стилей; английские строки есть', async () => {
  const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
  const dict = JSON.parse(await readFile(new URL('../ui/dict.json', import.meta.url), 'utf8')) as Record<string, string>;
  for (const id of ['screen-vbox', 'vbox-install', 'build-start', 'tpl-settings', 'ready-path', 'ready-pick', 'ready-found', 'ready-use', 'import-start', 'iso-path', 'iso-pick', 'iso-fetch', 'win-language', 'template-error']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.doesNotMatch(html, /\sstyle="/);
  for (const text of ['Нужен VirtualBox', 'Скачать и установить VirtualBox', 'Готовый Windows (zip или ova)', 'Импортировать', 'Нужна Windows для профилей', 'Начать', 'Настройки']) {
    assert.match(html, new RegExp(text.replace(/[()]/g, '\\$&')), text);
    assert.ok(dict[text], `нет перевода: ${text}`);
  }
  const js = await readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
  assert.match(js, /virtualbox\/install/);
  assert.match(js, /template\/import/);
  assert.match(js, /template\/auto/);
  assert.match(js, /pick-image/);
  assert.match(js, /images\/nearby/);
  assert.match(js, /no-virtualbox/);
});
