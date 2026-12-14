import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppController, type AppState } from '../src/app-controller.ts';
import { BUILD_PLAN, BUILD_STEPS } from '../src/build-steps.ts';
import { ProfileError } from '../src/errors.ts';
import type { ServiceDeps } from '../src/profile-service.ts';
import { ProxyCheckHistory } from '../src/proxy-checks.ts';
import { TEMPLATE_STEPS } from '../src/template-steps.ts';
import { HYPERV_WARNING } from '../src/vbox-environment.ts';
import { LEGACY_IMAGE } from './helpers/fake-images.ts';

// Кнопка «Начать»: скачать образ → собрать шаблон одной задачей. И кнопка «Выключить Hyper-V» (подтверждение, отказ Windows).

const GOOD_HOST = { memoryMb: 32768, freeDiskGb: 300, cpus: 16 };
const DOWNLOADED = 'D:\\workbay\\iso\\Win10_ru-RU.iso';
const OWN_ISO = 'D:\\ISO\\my-win10.iso';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-build-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Options {
  downloadFails?: boolean;
  buildFails?: boolean;
  /** Подготовка шаблона сообщает мелкие шаги (как настоящая). */
  subSteps?: string[];
  hyperV?: boolean;
  /** Что вернёт запуск от администратора (нет — ничего не передаём в зависимости). */
  elevated?: { code?: number; reject?: boolean };
  gate?: Promise<void>;
}

function setup(options: Options = {}) {
  const events: string[] = [];
  const builds: Array<{ iso: string; apps?: readonly string[]; variant?: string }> = [];
  const elevatedCalls: Array<{ file: string; args: readonly string[]; hidden: boolean | undefined }> = [];
  let hasTemplate = false;
  const deps = {
    store: { list: async () => [], create: async () => undefined, delete: async () => undefined, update: async () => undefined },
    vbox: {
      environment: {
        vboxManagePath: 'x',
        version: '7.2.22',
        warnings: options.hyperV ? [HYPERV_WARNING, 'Другое предупреждение.'] : [],
        hyperV: options.hyperV === true,
      },
      listVmNames: async () => [],
      listRunningVmNames: async () => [],
    },
    images: { list: async () => (hasTemplate ? [LEGACY_IMAGE] : []), get: async () => LEGACY_IMAGE },
    imageImport: { import: async () => LEGACY_IMAGE },
    windowsIso: {
      download: async (language: string) => {
        events.push(`download:${language}`);
        if (options.gate) await options.gate;
        if (options.downloadFails) throw new ProfileError('iso-network', 'Нет связи с сервером Microsoft.');
        return DOWNLOADED;
      },
      existing: async () => null,
    },
    template: {
      build: async (iso: string, step: ((key: string) => void) | undefined, apps: readonly string[] | undefined, choice: { variant?: string } | undefined) => {
        events.push(`build:${iso}`);
        builds.push({ iso, ...(apps ? { apps } : {}), ...(choice?.variant ? { variant: choice.variant } : {}) });
        for (const key of options.subSteps ?? []) step?.(key);
        if (options.buildFails) throw new ProfileError('template-failed', 'Установка Windows не закончилась.');
        hasTemplate = true;
      },
    },
    detectHost: async () => GOOD_HOST,
  } as unknown as ServiceDeps;
  const controller = new AppController({
    createDeps: async () => deps,
    history: new ProxyCheckHistory(root),
    pickIso: async () => null,
    pickFolder: async () => null,
    pickImage: async () => null,
    installVirtualBox: async () => 'ok',
    findNearbyImages: async () => [],
    ...(options.elevated
      ? { disableHyperV: async () => {
          const code = options.elevated?.code ?? 0;
          elevatedCalls.push({ file: 'x', args: [], hidden: true });
          if (options.elevated?.reject) throw new ProfileError('hyperv-failed', 'Не удалось выключить Hyper-V. Выключите его вручную: «Включение или отключение компонентов Windows».');
          if (code === 1223) throw new ProfileError('hyperv-cancelled', 'Вы не разрешили изменение в окне Windows, поэтому Hyper-V остался включён. Нажмите кнопку ещё раз и выберите «Да».');
          return 'Hyper-V выключен. Перезагрузите компьютер, чтобы изменение вступило в силу.';
        } }
      : {}),
  });
  return { controller, events, builds, elevatedCalls };
}

async function settle(controller: AppController): Promise<AppState> {
  for (let i = 0; i < 400; i++) {
    const state = await controller.state();
    if (!state.job) return state;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('операция не закончилась');
}

const states = (state: AppState) => (state.lastJob?.progress?.steps ?? []).map((s) => `${s.key}:${s.state}`);
const rejectedWith = (action: () => unknown, code: string) =>
  assert.rejects(async () => action(), (error: unknown) => error instanceof ProfileError && error.code === code, code);

// ---- шаги и описание ----

test('«Начать»: три понятных шага для человека, у каждого заголовок и «что делать»; время для «осталось ~N мин»', () => {
  assert.deepEqual(BUILD_STEPS.map((s) => s.key), ['download', 'install', 'ready']);
  assert.deepEqual(BUILD_STEPS.map((s) => s.title), ['Скачиваю Windows', 'Ставлю Windows и программы', 'Готово']);
  for (const step of BUILD_STEPS) assert.ok(step.hint.length > 10, step.key);
  assert.ok(BUILD_PLAN.typicalMinutes.min > 0 && BUILD_PLAN.typicalMinutes.max >= BUILD_PLAN.typicalMinutes.min);
});

// ---- цепочка «скачать → собрать» ----

test('«Начать» без своего ISO: сначала скачивание выбранного языка, потом сборка из скачанного файла; шаги done, итог понятный', async () => {
  const s = setup();
  const started = await s.controller.buildWindows({ language: 'ru-RU' });
  assert.equal(started.kind, 'template');
  assert.deepEqual(started.progress?.steps.map((step) => step.key), ['download', 'install', 'ready']);
  const state = await settle(s.controller);
  assert.deepEqual(s.events, ['download:ru-RU', `build:${DOWNLOADED}`], 'сначала скачали, потом собрали из скачанного');
  assert.equal(state.lastJob?.status, 'done');
  assert.deepEqual(states(state), ['download:done', 'install:done', 'ready:done']);
  assert.equal(state.lastJob?.message, 'Шаблон Windows готов. Теперь можно создавать профили.');
});

test('«Начать» со своим ISO: скачивания нет, сборка идёт из указанного файла', async () => {
  const s = setup();
  await s.controller.buildWindows({ language: 'en-US', iso: ` ${OWN_ISO} ` });
  const state = await settle(s.controller);
  assert.deepEqual(s.events, [`build:${OWN_ISO}`]);
  assert.equal(state.lastJob?.status, 'done');
});

test('«Начать»: выбранные программы и вариант Windows доходят до сборки; без них — умолчания (облегчённая, набор «Обычный»)', async () => {
  const s = setup();
  await s.controller.buildWindows({ language: 'ru-RU', apps: ['chrome'], variant: 'original' });
  await settle(s.controller);
  assert.equal(s.builds[0]?.variant, 'original');
  assert.ok(s.builds[0]?.apps?.includes('chrome'));
  const d = setup();
  await d.controller.buildWindows({ language: 'ru-RU' });
  await settle(d.controller);
  assert.equal(d.builds[0]?.variant, 'lite');
  assert.equal(d.builds[0]?.apps, undefined, 'программы не заданы — набор по умолчанию выберет сама сборка');
});

test('«Начать»: сбой скачивания — сборка не стартует, шаг «Скачиваю Windows» помечен, есть «что делать»', async () => {
  const s = setup({ downloadFails: true });
  await s.controller.buildWindows({ language: 'ru-RU' });
  const state = await settle(s.controller);
  assert.deepEqual(s.events, ['download:ru-RU'], 'сборка не вызывалась');
  assert.equal(state.lastJob?.status, 'error');
  assert.equal(state.lastJob?.errorCode, 'iso-network');
  assert.deepEqual(states(state), ['download:failed', 'install:pending', 'ready:pending']);
  assert.ok(state.lastJob?.progress?.steps[0]?.hint);
  assert.equal(state.template, false);
});

test('«Начать»: сбой сборки — скачивание отмечено готовым, шаг «Ставлю Windows и программы» помечен', async () => {
  const s = setup({ buildFails: true });
  await s.controller.buildWindows({ language: 'ru-RU' });
  const state = await settle(s.controller);
  assert.deepEqual(states(state), ['download:done', 'install:failed', 'ready:pending']);
  assert.equal(state.lastJob?.errorCode, 'template-failed');
});

test('«Начать»: мелкие шаги сборки идут строками «Подробнее», а шагов для человека остаётся три', async () => {
  const s = setup({ subSteps: ['check', 'download', 'disc', 'install', 'finish'] });
  await s.controller.buildWindows({ language: 'ru-RU' });
  const state = await settle(s.controller);
  const lines = state.lastJob?.lines ?? [];
  for (const step of TEMPLATE_STEPS) assert.ok(lines.includes(step.title), step.title);
  assert.equal(state.lastJob?.progress?.steps.length, 3);
  assert.deepEqual(states(state), ['download:done', 'install:done', 'ready:done']);
});

// ---- защита ----

test('«Начать»: чужой язык, лишние поля, сетевой путь, неверные программы — отказ до задачи, ничего не качается', async () => {
  const s = setup();
  const bad: unknown[] = [
    {}, { language: 'xx-XX' }, { language: 5 }, null, 'ru-RU', [],
    { language: 'ru-RU', url: 'http://evil.example/win.iso' },
    { language: 'ru-RU', iso: '\\\\server\\share\\a.iso' },
    { language: 'ru-RU', iso: '//server/share/a.iso' },
    { language: 'ru-RU', iso: 'x'.repeat(1025) },
    { language: 'ru-RU', iso: 5 },
    { language: 'ru-RU', apps: 'chrome' },
    { language: 'ru-RU', apps: ['нет-такой-программы'] },
    { language: 'ru-RU', variant: 'hacked' },
  ];
  for (const body of bad) await rejectedWith(() => s.controller.buildWindows(body), 'bad-input');
  assert.equal(s.controller.busy, false);
  assert.deepEqual(s.events, []);
});

test('«Начать» дважды: пока идёт задача — «занято», скачивание не запускается второй раз', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const s = setup({ gate });
  await s.controller.buildWindows({ language: 'ru-RU' });
  await rejectedWith(() => s.controller.buildWindows({ language: 'ru-RU' }), 'busy');
  release();
  await settle(s.controller);
  assert.deepEqual(s.events.filter((e) => e.startsWith('download')), ['download:ru-RU']);
});

// ---- Hyper-V ----

test('Hyper-V включён: окно получает «on», а общая строка предупреждений не дублирует его (другие предупреждения остаются)', async () => {
  const state = await setup({ hyperV: true }).controller.state();
  assert.equal(state.hyperV, 'on');
  assert.deepEqual(state.warnings, ['Другое предупреждение.']);
  assert.equal((await setup().controller.state()).hyperV, 'none');
});

test('Hyper-V: без явного подтверждения ничего не запускается; лишние поля — отказ', async () => {
  const s = setup({ hyperV: true, elevated: {} });
  for (const body of [{}, { confirm: false }, { confirm: 'true' }, { confirm: 1 }, null, 'confirm']) {
    await assert.rejects(async () => s.controller.disableHyperV(body), (e: unknown) => e instanceof ProfileError && (e.code === 'not-confirmed' || e.code === 'bad-input'), JSON.stringify(body));
  }
  await rejectedWith(() => s.controller.disableHyperV({ confirm: true, command: 'calc' }), 'bad-input');
  assert.deepEqual(s.elevatedCalls, []);
  assert.equal(s.controller.busy, false);
});

test('Hyper-V: после подтверждения задача идёт, итог «Перезагрузите компьютер», окно показывает «restart»', async () => {
  const s = setup({ hyperV: true, elevated: {} });
  const job = await s.controller.disableHyperV({ confirm: true });
  assert.equal(job.kind, 'hyperv');
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'done');
  assert.match(state.lastJob?.message ?? '', /Перезагрузите компьютер/);
  assert.equal(state.hyperV, 'restart');
  assert.equal(s.elevatedCalls.length, 1);
});

test('Hyper-V: отказ в окне Windows (UAC) — понятное сообщение, Hyper-V по-прежнему «on», можно нажать ещё раз', async () => {
  const s = setup({ hyperV: true, elevated: { code: 1223 } });
  await s.controller.disableHyperV({ confirm: true });
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.status, 'error');
  assert.equal(state.lastJob?.errorCode, 'hyperv-cancelled');
  assert.match(state.lastJob?.message ?? '', /не разрешили/);
  assert.equal(state.hyperV, 'on');
  await s.controller.disableHyperV({ confirm: true });
  await settle(s.controller);
  assert.equal(s.elevatedCalls.length, 2);
});

test('Hyper-V: сбой запуска от администратора — понятное сообщение с советом, состояние «on»', async () => {
  const s = setup({ hyperV: true, elevated: { reject: true } });
  await s.controller.disableHyperV({ confirm: true });
  const state = await settle(s.controller);
  assert.equal(state.lastJob?.errorCode, 'hyperv-failed');
  assert.match(state.lastJob?.message ?? '', /вручную/);
  assert.equal(state.hyperV, 'on');
});

test('Hyper-V: приложение без возможности запуска от администратора — отказ с советом, а не молчание', async () => {
  const s = setup({ hyperV: true });
  await rejectedWith(() => s.controller.disableHyperV({ confirm: true }), 'hyperv-unavailable');
});
