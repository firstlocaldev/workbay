import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { TEMPLATE_CPUS, TEMPLATE_ISO_MIN_BYTES, TEMPLATE_MEMORY_MB, TEMPLATE_SYSPREP_MARKER, TEMPLATE_VM_NAME } from '../src/constants.ts';
import { ProfileError } from '../src/errors.ts';
import type { ImageInfo } from '../src/image-catalog.ts';
import { APP_PRESETS, appCatalogView, DEFAULT_APP_IDS, resolveAppSelection, SELECTABLE_APP_IDS, TEMPLATE_APPS, type TemplateApp } from '../src/template-apps.ts';
import { parseTemplateInput } from '../src/app-input.ts';
import { parseCommand } from '../src/cli.ts';
import { buildTemplatePostInstallScript, removeAppsCommand, REMOVED_APP_PACKAGES } from '../src/template-script.ts';
import { checkedWindowsIso, installLocale, TemplateBuilder, type TemplateBuilderDeps } from '../src/template.ts';
import { buildGuestSetupScript } from '../src/template-guest-script.ts';
import { WINDOWS_LANGUAGES, windowsImageTitles } from '../src/windows-choice.ts';
import { unattendedDetectArgs, unattendedInstallArgs, type UnattendedInstallOptions } from '../src/vbox-commands.ts';
import { parseDvdSlots, parseMachineReadable, parseUnattendedDetect } from '../src/vbox-parse.ts';
import type { DetectedWindows } from '../src/vbox-parse.ts';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-tpl-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function fakeIso(name = 'win10.iso', size = TEMPLATE_ISO_MIN_BYTES): Promise<string> {
  const file = path.join(root, name);
  const handle = await open(file, 'w');
  await handle.truncate(size);
  await handle.close();
  return file;
}

// ---- проверка ISO ----

test('ISO: пустой путь, опция, не .iso, нет файла, папка, слишком маленький — отказ с понятным текстом', async () => {
  const dir = path.join(root, 'folder.iso');
  await mkdir(dir, { recursive: true });
  const small = await fakeIso('small.iso', 10);
  for (const bad of ['', '   ', '--evil.iso', '-x.iso', path.join(root, 'нет.iso'), path.join(root, 'file.vdi'), dir, small, 'a\u0000b.iso']) {
    await assert.rejects(checkedWindowsIso(bad), (e: unknown) => e instanceof ProfileError && e.code === 'bad-iso', JSON.stringify(bad));
  }
});

test('ISO: нормальный файл принимается, путь становится абсолютным', async () => {
  const iso = await fakeIso();
  assert.equal(await checkedWindowsIso(iso), path.resolve(iso));
});

test('язык установки из ISO: en-US → en_US/US; мусор → en_US/US', () => {
  assert.deepEqual(installLocale('ru-RU'), { locale: 'ru_RU', country: 'RU' });
  assert.deepEqual(installLocale('en-US'), { locale: 'en_US', country: 'US' });
  assert.deepEqual(installLocale(''), { locale: 'en_US', country: 'US' });
  assert.deepEqual(installLocale('en-US; rm -rf'), { locale: 'en_US', country: 'US' });
});

// ---- разбор вывода VirtualBox ----

test('unattended detect: версия, язык, выбор редакции Pro среди нескольких', () => {
  const out = [
    'OSTypeId="Windows10_x64"', 'OSVersion="10.0.19045"', 'OSLanguages="en-US"', 'IsInstallSupported="true"',
    'ImageName1="Windows 10 Home"', 'ImageName2="Windows 10 Home N"', 'ImageName3="Windows 10 Pro"', 'ImageName4="Windows 10 Pro N"', 'ImageName5="Windows 10 Pro Education"',
  ].join('\n');
  const info = parseUnattendedDetect(out);
  assert.equal(info.osTypeId, 'Windows10_x64');
  assert.equal(info.language, 'en-US');
  assert.equal(info.proImageIndex, 3);
  assert.equal(info.installSupported, true);
  assert.equal(parseUnattendedDetect('OSTypeId="Windows10_x64"\nIsInstallSupported="false"').installSupported, false);
  assert.equal(parseUnattendedDetect('OSTypeId="Windows10_x64"').proImageIndex, undefined);
});

test('unattended detect: настоящий вывод VirtualBox 7.2 для русского ISO Windows 10 22H2', () => {
  const real = [
    'OSTypeId="Windows10_64"', 'OSVersion="10.0.19041.2965"', 'OSFlavor="Core"', 'OSLanguages="ru-RU"', 'OSHints=""',
    'ImageIndex1="Windows 10 Домашняя (10.0.19041.2965 / x64 / ru-RU)"', 'ImageIndex2="Windows 10 Домашняя для одного языка (10.0.19041.2965 / x64 / ru-RU)"',
    'ImageIndex3="Windows 10 для образовательных учреждений (10.0.19041.2965 / x64 / ru-RU)"', 'ImageIndex4="Windows 10 Pro (10.0.19041.2965 / x64 / ru-RU)"',
    'ImageIndex5="Windows 10 Pro для образовательных учреждений (10.0.19041.2965 / x64 / ru-RU)"', 'ImageIndex6="Windows 10 Pro для рабочих станций (10.0.19041.2965 / x64 / ru-RU)"',
    'IsInstallSupported="on"',
  ].join('\n');
  const info = parseUnattendedDetect(real);
  assert.equal(info.osTypeId, 'Windows10_64');
  assert.equal(info.language, 'ru-RU');
  assert.equal(info.proImageIndex, 4);
  assert.equal(info.installSupported, true);
});

test('приводы DVD из showvminfo: пустые и с ISO находятся, диски и служебные ключи пропускаются', () => {
  const settings = parseMachineReadable([
    'storagecontrollername0="SATA"', 'storagecontrollername1="IDE Controller"',
    '"SATA-0-0"="D:\\vms\\template.vdi"', '"SATA-ImageUUID-0-0"="1111"',
    '"IDE Controller-0-0"="D:\\iso\\Win10.iso"', '"IDE Controller-ImageUUID-0-0"="2222"', '"IDE Controller-1-0"="emptydrive"',
    '"Other-0-0"="emptydrive"',
  ].join('\n'));
  assert.deepEqual(parseDvdSlots(settings), [
    { controller: 'IDE Controller', port: 0, device: 0, medium: 'D:\\iso\\Win10.iso' },
    { controller: 'IDE Controller', port: 1, device: 0, medium: 'emptydrive' },
  ]);
});

// ---- команды unattended ----

const installOptions: UnattendedInstallOptions = {
  isoPath: 'D:\\iso\\win10.iso',
  user: 'User',
  passwordFile: 'D:\\workbay\\template-build\\build-password.txt',
  locale: 'en_US',
  country: 'US',
  timeZone: 'UTC',
  hostname: 'workbay-template.local',
  postInstallTemplate: 'D:\\workbay\\template-build\\postinstall.cmd',
};

test('unattended install: без Guest Additions, пароль только файлом, значения одним аргументом', () => {
  const args = unattendedInstallArgs(TEMPLATE_VM_NAME, { ...installOptions, imageIndex: 3 });
  assert.deepEqual(args, [
    'unattended', 'install', 'workbay-template', '--iso=D:\\iso\\win10.iso', '--user=User', '--full-user-name=User',
    '--user-password-file=D:\\workbay\\template-build\\build-password.txt', '--locale=en_US', '--country=US', '--time-zone=UTC',
    '--hostname=workbay-template.local', '--no-install-additions', '--post-install-template=D:\\workbay\\template-build\\postinstall.cmd',
    '--image-index=3',
  ]);
  assert.ok(!args.includes('--install-additions'));
  assert.ok(!args.some((a) => a.startsWith('--start-vm')), 'ВМ стартует хост после подключения диска с программами');
  assert.ok(!args.some((a) => /^--(user-)?password=/.test(a)), 'пароль не аргументом');
  assert.deepEqual(unattendedDetectArgs('D:\\iso\\win10.iso'), ['unattended', 'detect', '--iso=D:\\iso\\win10.iso', '--machine-readable']);
});

test('unattended install: плохие значения отвергаются до вызова', () => {
  const bad: Array<Partial<UnattendedInstallOptions>> = [
    { isoPath: '--evil' }, { isoPath: 'win10.iso' }, { isoPath: 'D:\\x.vdi' }, { user: '--x' }, { user: 'a b;c' }, { locale: 'en-US' }, { locale: 'EN_us' },
    { country: 'USA' }, { timeZone: 'UTC; x' }, { hostname: 'a b' }, { imageIndex: 0 }, { imageIndex: -1 }, { passwordFile: '-x' },
  ];
  for (const change of bad) {
    assert.throws(() => unattendedInstallArgs(TEMPLATE_VM_NAME, { ...installOptions, ...change }), ProfileError, JSON.stringify(change));
  }
  assert.throws(() => unattendedInstallArgs('--vm', installOptions), ProfileError);
});

// ---- скрипт настройки шаблона ----

test('скрипт шаблона: телеметрия, реклама, Cortana, автообновления, магазин, sysprep; без сети', () => {
  const script = buildTemplatePostInstallScript();
  for (const needle of ['AllowTelemetry', 'AllowCortana', 'DisabledByGroupPolicy', 'NoAutoUpdate', 'DisableWindowsConsumerFeatures', 'DiagTrack', 'Remove-AppxProvisionedPackage', '/generalize /oobe /shutdown']) {
    assert.ok(script.includes(needle), needle);
  }
  assert.ok(script.includes(TEMPLATE_SYSPREP_MARKER));
  assert.ok(/\r\n/.test(script) && !/[^\r]\n/.test(script), 'переводы строк CRLF');
  assert.ok(!/https?:|curl|bitsadmin|Invoke-WebRequest|DownloadFile|wget/i.test(script), 'шаблон ничего не скачивает');
  assert.ok(/del \/f \/q "%SystemRoot%\\Panther\\unattend\.xml"/.test(script), 'остатки ответов установки убираются, иначе Windows клона не возьмёт файл с диска профиля');
  assert.ok(!script.includes('install-additions') && !/VBoxWindowsAdditions/.test(script));
  assert.ok(!/@@VBOX/.test(script));
});

test('скрипт шаблона: sysprep запускается отдельной задачей, а не прямо из первого входа', () => {
  const script = buildTemplatePostInstallScript();
  assert.match(script, /schtasks \/create \/tn "WORKBAY Sysprep" \/ru SYSTEM/);
  assert.match(script, /schtasks \/run \/tn "WORKBAY Sysprep"/);
  assert.ok(!/^sysprep/im.test(script));
});

test('команда удаления приложений: без двойных кавычек и процентов внутри (безопасно для cmd), Store и библиотеки не затронуты', () => {
  const command = removeAppsCommand();
  const inner = command.slice(command.indexOf('"') + 1, command.lastIndexOf('"'));
  assert.ok(!inner.includes('"') && !inner.includes('%'));
  for (const kept of ['WindowsStore', 'VCLibs', 'NET.Native', 'UI.Xaml', 'DesktopAppInstaller', 'WindowsCalculator']) {
    assert.ok(!REMOVED_APP_PACKAGES.some((name) => name.includes(kept)), kept);
  }
  assert.ok(REMOVED_APP_PACKAGES.length > 10);
});

// ---- сборка шаблона (без VirtualBox) ----

interface TemplateHarness {
  builder: TemplateBuilder;
  calls: string[];
  home: string;
  registered: ImageInfo[];
  seen: { passwordFileExisted?: boolean; scriptExisted?: boolean; passwordInArgs?: boolean; appsIso?: string; isoEntries?: string[]; isoLabel?: string; requested?: readonly TemplateApp[]; script?: string; postinstall?: string; layout?: string; resources?: { memoryMb: number; cpus: number } };
}

async function templateHarness(options: { markerInLog?: boolean; existing?: boolean; detected?: Partial<DetectedWindows>; installFails?: boolean; timeoutMs?: number; buildResources?: () => { memoryMb: number; cpus: number }; freeDiskGb?: () => Promise<number>; neverStops?: boolean; badInstaller?: boolean; registerFails?: boolean } = {}): Promise<TemplateHarness> {
  const home = await mkdtemp(path.join(root, 't-'));
  const calls: string[] = [];
  const registered: ImageInfo[] = [];
  const seen: TemplateHarness['seen'] = {};
  let logFile = '';
  let state: 'running' | 'stopped' = 'stopped';
  const vbox: TemplateBuilderDeps['vbox'] = {
    listVmNames: async () => (options.existing ? [TEMPLATE_VM_NAME] : []),
    detectWindows: async () => ({ osTypeId: 'Windows10_x64', version: '10.0.19045', language: 'en-US', proImageIndex: 3, installSupported: true, ...options.detected }),
    createTemplateVm: async (_folder, res, log) => {
      calls.push('createTemplateVm');
      seen.resources = res;
      logFile = log;
    },
    installUnattended: async (o) => {
      calls.push('installUnattended');
      seen.passwordFileExisted = existsSync(o.passwordFile);
      seen.scriptExisted = existsSync(o.postInstallTemplate);
      seen.passwordInArgs = JSON.stringify(o).includes(await readFile(o.passwordFile, 'utf8'));
      seen.postinstall = await readFile(o.postInstallTemplate, 'utf8');
      if (options.installFails) throw new ProfileError('vbox-failed', 'VirtualBox не выполнил команду «unattended».');
    },
    attachExtraDvd: async (_name, iso) => {
      calls.push('attachExtraDvd');
      seen.appsIso = iso;
    },
    start: async () => {
      calls.push('start');
      if (options.markerInLog !== false) await writeFile(logFile, `${TEMPLATE_SYSPREP_MARKER}\n`);
      state = options.neverStops ? 'running' : 'stopped';
      return 'started';
    },
    getVmInfo: async (name) => ({ name, state, rawState: state, settings: new Map() }),
    restoreTemplateSettings: async () => {
      calls.push('restoreTemplateSettings');
    },
    finalizeTemplate: async () => {
      calls.push('finalizeTemplate');
    },
    stop: async () => {
      calls.push('stop');
    },
    deleteTemplateVm: async () => {
      calls.push('deleteTemplateVm');
    },
  };
  const installers = {
    ensureAll: async (apps: readonly TemplateApp[] = TEMPLATE_APPS) => {
      calls.push('installers');
      seen.requested = apps;
      if (options.badInstaller) throw new ProfileError('installer-signature', 'подпись не прошла');
      const out = [];
      for (const app of apps) {
        const filePath = path.join(home, app.fileName);
        await writeFile(filePath, `fake ${app.id}`);
        out.push({ app, filePath });
      }
      return out;
    },
  };
  const writeFakeIso = async (entries: readonly { path: string; content?: Buffer | string }[], out: string, label: string) => {
    calls.push('writeIso');
    seen.isoEntries = entries.map((e) => e.path);
    seen.script = String(entries.find((e) => e.path === 'workbay-setup.ps1')?.content ?? '');
    seen.layout = String(entries.find((e) => e.path === 'LayoutModification.xml')?.content ?? '');
    seen.isoLabel = label;
    await writeFile(out, 'iso');
  };
  const builder = new TemplateBuilder({ vbox, home, vmsFolder: path.join(home, 'vms'), installers, now: () => new Date('2026-12-14T08:00:00.000Z'), images: { register: async (entry) => { if (options.registerFails) throw new Error('disk'); registered.push(entry); } }, writeIso: writeFakeIso, pollIntervalMs: 5, ...(options.buildResources ? { buildResources: options.buildResources } : {}), ...(options.freeDiskGb ? { freeDiskGb: options.freeDiskGb } : {}), ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
  return { builder, calls, home, seen, registered };
}

test('шаблон: ВМ → установка → ожидание выключения → отметка sysprep → снимок; временные файлы с паролем удалены', async () => {
  const iso = await fakeIso();
  const h = await templateHarness();
  await h.builder.build(iso);
  assert.deepEqual(h.calls, ['installers', 'writeIso', 'createTemplateVm', 'installUnattended', 'attachExtraDvd', 'start', 'restoreTemplateSettings', 'finalizeTemplate']);
  assert.equal(h.seen.passwordFileExisted, true);
  assert.equal(h.seen.scriptExisted, true);
  assert.equal(h.seen.passwordInArgs, false, 'пароль идёт только файлом');
  assert.ok(!existsSync(path.join(h.home, 'template-build')), 'пароль и скрипт удалены');
});

test('шаблон: после сборки образ записан в каталог (Windows 10 · дата); сбой записи сборку не отменяет; неудачная сборка ничего не пишет', async () => {
  const iso = await fakeIso();
  const ok = await templateHarness();
  await ok.builder.build(iso);
  assert.deepEqual(ok.registered, [{ id: TEMPLATE_VM_NAME, title: 'Windows 10 · English (US) · Облегчённая · 2026-12-14', titleEn: 'Windows 10 · English (US) · Lightweight · 2026-12-14', os: 'windows', createdAt: '2026-12-14T08:00:00.000Z' }]);
  const failing = await templateHarness({ registerFails: true });
  await failing.builder.build(iso);
  const broken = await templateHarness({ installFails: true });
  await assert.rejects(broken.builder.build(iso));
  assert.deepEqual(broken.registered, []);
});

test('шаблон уже есть — отказ без изменений; не Windows 10 — отказ', async () => {
  const iso = await fakeIso();
  const exists = await templateHarness({ existing: true });
  await assert.rejects(exists.builder.build(iso), (e: unknown) => e instanceof ProfileError && e.code === 'template-exists');
  assert.deepEqual(exists.calls, []);
  for (const detected of [{ osTypeId: 'Windows11_x64' }, { osTypeId: 'Ubuntu_64' }, { installSupported: false }]) {
    const h = await templateHarness({ detected });
    await assert.rejects(h.builder.build(iso), (e: unknown) => e instanceof ProfileError && e.code === 'bad-iso', JSON.stringify(detected));
    assert.deepEqual(h.calls, []);
  }
});

test('шаблон: сбой установки — недоделанная ВМ убирается (иначе create принял бы её за готовую), файлы с паролем удалены', async () => {
  const iso = await fakeIso();
  const h = await templateHarness({ installFails: true });
  await assert.rejects(h.builder.build(iso), ProfileError);
  assert.deepEqual(h.calls, ['installers', 'writeIso', 'createTemplateVm', 'installUnattended', 'stop', 'deleteTemplateVm']);
  assert.ok(!existsSync(path.join(h.home, 'template-build')));
});

test('шаблон: ВМ выключилась, но sysprep не начинался — снимок не берётся, ВМ убирается', async () => {
  const iso = await fakeIso();
  const h = await templateHarness({ markerInLog: false });
  await assert.rejects(h.builder.build(iso), (e: unknown) => e instanceof ProfileError && e.code === 'template-incomplete');
  assert.ok(!h.calls.includes('finalizeTemplate'));
  assert.ok(h.calls.includes('deleteTemplateVm'));
});

test('шаблон: установка не кончилась за отведённое время — понятная ошибка и откат', async () => {
  const iso = await fakeIso();
  const h = await templateHarness({ neverStops: true, timeoutMs: 40 });
  await assert.rejects(h.builder.build(iso), (e: unknown) => e instanceof ProfileError && e.code === 'template-timeout');
  assert.ok(h.calls.includes('deleteTemplateVm'));
});

test('шаблон: файлы автоустановки с паролем (Unattended-*) удаляются после установки, остальные файлы ВМ остаются', async () => {
  const iso = await fakeIso();
  const h = await templateHarness();
  const dir = path.join(h.home, 'vms', TEMPLATE_VM_NAME);
  await mkdir(dir, { recursive: true });
  for (const name of ['Unattended-1-autounattend.xml', 'Unattended-1-VBOXPOST.CMD', 'workbay-template.vbox']) await writeFile(path.join(dir, name), 'x');
  await h.builder.build(iso);
  assert.ok(!existsSync(path.join(dir, 'Unattended-1-autounattend.xml')) && !existsSync(path.join(dir, 'Unattended-1-VBOXPOST.CMD')));
  assert.ok(existsSync(path.join(dir, 'workbay-template.vbox')));
});

test('шаблон: ресурсы сборки берутся по железу ПК; без подсказки — прежние 2 ядра и 4 ГБ', async () => {
  const fast = await templateHarness({ buildResources: () => ({ memoryMb: 8192, cpus: 8 }) });
  await fast.builder.build(await fakeIso());
  assert.deepEqual(fast.seen.resources, { memoryMb: 8192, cpus: 8 });
  const plain = await templateHarness();
  await plain.builder.build(await fakeIso());
  assert.deepEqual(plain.seen.resources, { memoryMb: TEMPLATE_MEMORY_MB, cpus: TEMPLATE_CPUS });
});

test('шаблон: после установки ресурсы возвращаются к обычным ДО снимка; при сбое установки возврата нет', async () => {
  const ok = await templateHarness();
  await ok.builder.build(await fakeIso());
  assert.ok(ok.calls.indexOf('restoreTemplateSettings') > ok.calls.indexOf('start'));
  assert.ok(ok.calls.indexOf('restoreTemplateSettings') < ok.calls.indexOf('finalizeTemplate'));
  const failed = await templateHarness({ installFails: true });
  await assert.rejects(failed.builder.build(await fakeIso()));
  assert.ok(!failed.calls.includes('restoreTemplateSettings'));
});

test('шаблон: мало места на диске — понятный отказ до создания ВМ; хватает — сборка идёт', async () => {
  const low = await templateHarness({ freeDiskGb: async () => 12 });
  await assert.rejects(low.builder.build(await fakeIso()), (e: unknown) => e instanceof ProfileError && e.code === 'low-disk' && /не меньше 40 ГБ.*сейчас 12 ГБ/.test(e.message));
  assert.deepEqual(low.calls, []);
  const enough = await templateHarness({ freeDiskGb: async () => 200 });
  await enough.builder.build(await fakeIso());
  assert.ok(enough.calls.includes('finalizeTemplate'));
});

test('шаблон: без своих обоев и курсоров в папке данных собирается; в диск программ они не попадают', async () => {
  const h = await templateHarness();
  await h.builder.build(await fakeIso());
  assert.ok(h.calls.includes('finalizeTemplate'));
  assert.ok(!(h.seen.isoEntries ?? []).some((name) => /wallpaper|cursors/i.test(name)), String(h.seen.isoEntries));
});

test('шаги: сборка сообщает шаги по порядку', async () => {
  const h = await templateHarness();
  const steps: string[] = [];
  await h.builder.build(await fakeIso(), (key) => { steps.push(key); });
  assert.deepEqual(steps, ['download', 'disc', 'install', 'finish']);
});

// ---- выбор программ шаблона ----

const ids = (apps: readonly TemplateApp[]) => apps.map((a) => a.id);
const ALWAYS_IDS = TEMPLATE_APPS.filter((a) => a.always).map((a) => a.id);

test('каталог: «всегда» — Firefox, 7-Zip, TaskbarX; у каждой программы группа и подписи EN/RU; новые — Node.js и Python, Docker нет', () => {
  assert.deepEqual(ALWAYS_IDS, ['firefox', '7zip', 'taskbarx']);
  const groups = new Set(appCatalogView().groups.map((g) => g.id));
  assert.deepEqual([...groups].sort(), ['browsers', 'communication', 'developer', 'media', 'system']);
  for (const app of TEMPLATE_APPS) {
    assert.ok(groups.has(app.group), app.id);
    assert.ok(app.label.en.length > 2 && app.label.ru.length > 2, app.id);
  }
  assert.ok(SELECTABLE_APP_IDS.includes('nodejs') && SELECTABLE_APP_IDS.includes('python'));
  assert.ok(!TEMPLATE_APPS.some((a) => /docker/i.test(a.id)));
  assert.ok(!SELECTABLE_APP_IDS.some((id) => ALWAYS_IDS.includes(id)), 'системные в окне не показываются');
  assert.ok(appCatalogView().apps.every((a) => !ALWAYS_IDS.includes(a.id)));
});

test('наборы: Минимум — только «всегда»; Обычный = + chrome, telegram, vlc (по умолчанию); Разработчик = обычный + vscode, git, github-desktop, nodejs, python', () => {
  const by = Object.fromEntries(APP_PRESETS.map((p) => [p.id, p.appIds]));
  assert.deepEqual(by['minimal'], []);
  assert.deepEqual(by['normal'], ['chrome', 'telegram', 'vlc']);
  assert.deepEqual(by['developer'], ['chrome', 'telegram', 'vlc', 'vscode', 'git', 'github-desktop', 'nodejs', 'python']);
  assert.deepEqual(DEFAULT_APP_IDS, by['normal']);
  assert.equal(appCatalogView().defaultPreset, 'normal');
  for (const preset of APP_PRESETS) assert.ok(preset.appIds.every((id) => SELECTABLE_APP_IDS.includes(id)), preset.id);
  assert.deepEqual(ids(resolveAppSelection([])), ['firefox', '7zip', 'taskbarx']);
  assert.deepEqual(ids(resolveAppSelection()), ['firefox', 'chrome', 'telegram', '7zip', 'vlc', 'taskbarx']);
});

test('выбор: порядок по каталогу, повторы убираются; незнакомый id, «системный» id и не-строки — отказ', () => {
  assert.deepEqual(ids(resolveAppSelection(['vlc', 'chrome', 'chrome'])), ['firefox', 'chrome', '7zip', 'vlc', 'taskbarx']);
  for (const bad of [['calc'], ['firefox'], ['../chrome'], [''], [1], [null], [{}], ['__proto__'], ['CHROME']]) {
    assert.throws(() => resolveAppSelection(bad), (e: unknown) => e instanceof ProfileError && e.code === 'bad-input', JSON.stringify(bad));
  }
});

test('окно: тело «template» — apps необязательны; список не длиннее каталога; незнакомые id и не-массив — отказ; лишние поля — отказ', () => {
  assert.deepEqual(parseTemplateInput({ iso: 'C:\\a.iso' }), { iso: 'C:\\a.iso', variant: 'lite' });
  assert.deepEqual(parseTemplateInput({ iso: 'C:\\a.iso', apps: ['vlc'] }), { iso: 'C:\\a.iso', apps: ['vlc'], variant: 'lite' });
  assert.deepEqual(parseTemplateInput({ iso: 'C:\\a.iso', apps: [] }), { iso: 'C:\\a.iso', apps: [], variant: 'lite' });
  for (const apps of [['calc'], 'vlc', { 0: 'vlc' }, 7, ['vlc', 5], ['firefox'], new Array(TEMPLATE_APPS.length + 1).fill('vlc')]) {
    assert.throws(() => parseTemplateInput({ iso: 'C:\\a.iso', apps }), (e: unknown) => e instanceof ProfileError && e.code === 'bad-input', JSON.stringify(apps));
  }
  assert.throws(() => parseTemplateInput({ iso: 'C:\\a.iso', price: 1 }), ProfileError);
});

test('CLI: template без --apps — набор по умолчанию; --apps=id,id передаётся; --apps= — только системное; повтор флага — ошибка; у других команд флага нет', () => {
  assert.deepEqual(parseCommand(['template', 'C:\\a.iso']), { kind: 'template', iso: 'C:\\a.iso' });
  assert.deepEqual(parseCommand(['template', 'C:\\a.iso', '--apps=vlc,git']), { kind: 'template', iso: 'C:\\a.iso', apps: ['vlc', 'git'] });
  assert.deepEqual(parseCommand(['template', '--apps=', 'C:\\a.iso']), { kind: 'template', iso: 'C:\\a.iso', apps: [] });
  assert.throws(() => parseCommand(['template', 'C:\\a.iso', '--apps=vlc', '--apps=git']), ProfileError);
  assert.throws(() => parseCommand(['list', '--apps=vlc']), ProfileError);
});

test('сборка: без выбора ставится «Обычный»; программы, ISO, скрипт и плитки — только выбранное + системное', async () => {
  const iso = await fakeIso();
  const h = await templateHarness();
  await h.builder.build(iso);
  assert.deepEqual(ids(h.seen.requested ?? []), ['firefox', 'chrome', 'telegram', '7zip', 'vlc', 'taskbarx']);
  const files = (h.seen.isoEntries ?? []).filter((e) => !['workbay-setup.ps1', 'LayoutModification.xml'].includes(e));
  assert.deepEqual(files.sort(), ['7zip-setup.exe', 'chrome-enterprise.msi', 'firefox-setup.exe', 'taskbarx.zip', 'telegram-setup.exe', 'vlc-setup.exe']);
  assert.ok(h.seen.script?.includes('apps selected: firefox,chrome,telegram,7zip,vlc,taskbarx'), 'выбор записан в отчёт');
  assert.ok(h.seen.script?.includes('=== APPS SELECTED: firefox,chrome,telegram,7zip,vlc,taskbarx'));
  for (const gone of ['vscode', 'git', 'github-desktop', 'nodejs', 'python']) assert.ok(!h.seen.script?.includes(`Id='${gone}'`), gone);
});

test('сборка: «Разработчик» ставит Node.js и Python; «Минимум» — только системное, без пустых плиток и закреплений', async () => {
  const iso = await fakeIso();
  const dev = await templateHarness();
  await dev.builder.build(iso, undefined, APP_PRESETS.find((p) => p.id === 'developer')!.appIds);
  for (const id of ['nodejs', 'python', 'vscode', 'git', 'github-desktop']) assert.ok(dev.seen.script?.includes(`Id='${id}'`), id);
  assert.ok(dev.seen.isoEntries?.includes('nodejs.msi') && dev.seen.isoEntries.includes('python-setup.exe'));
  const min = await templateHarness();
  await min.builder.build(iso, undefined, []);
  assert.deepEqual(ids(min.seen.requested ?? []), ['firefox', '7zip', 'taskbarx']);
  const layout = min.seen.layout ?? '';
  for (const absent of ['Google Chrome', 'Telegram', 'VLC', 'Visual Studio Code', 'GitHub Desktop']) assert.ok(!layout.includes(absent), absent);
  assert.ok(layout.includes('Firefox.lnk') && layout.includes('7-Zip.lnk'));
  assert.equal((layout.match(/DesktopApplicationTile DesktopApplicationLinkPath/g) ?? []).length, 2, 'плитки только Firefox и 7-Zip');
  assert.equal((layout.match(/<taskbar:DesktopApp DesktopApplicationLinkPath/g) ?? []).length, 1, 'на панели задач после Проводника только Firefox');
});

test('сборка: плитки и панель задач ссылаются только на выбранные программы; незнакомый id — отказ до скачивания и создания ВМ', async () => {
  const iso = await fakeIso();
  const h = await templateHarness();
  await h.builder.build(iso, undefined, ['vscode', 'telegram']);
  const layout = h.seen.layout ?? '';
  assert.ok(layout.includes('Visual Studio Code.lnk') && layout.includes('Telegram.lnk') && !layout.includes('Google Chrome') && !layout.includes('VLC'));
  const links = [...layout.matchAll(/DesktopApplicationLinkPath="([^"]+)"/g)].map((m) => m[1] ?? '');
  const chosen = TEMPLATE_APPS.filter((a) => a.always || ['vscode', 'telegram'].includes(a.id));
  for (const link of links) assert.ok(chosen.some((a) => a.startMenuName && link.endsWith(`\\${a.startMenuName}.lnk`)), link);
  const evil = await templateHarness();
  await assert.rejects(evil.builder.build(iso, undefined, ['vlc', 'calc']), (e: unknown) => e instanceof ProfileError && e.code === 'bad-input');
  assert.deepEqual(evil.calls, [], 'ни скачивания, ни ВМ');
});

test('Firefox остаётся браузером по умолчанию при любом выборе; на рабочем столе остаются ярлыки только выбранных', async () => {
  const iso = await fakeIso();
  const h = await templateHarness();
  await h.builder.build(iso, undefined, []);
  assert.ok(h.seen.script?.includes('FirefoxHTML-') && h.seen.script?.includes('Import-DefaultAppAssociations'));
  assert.ok(h.seen.script?.includes("$desktopKept = @('Firefox')"));
});

// ---- вариант Windows: «Облегчённая» (lite) и «Оригинальная» (original) ----

/** Только «облегчение»: телеметрия, реклама, службы, приложения магазина (cmd при первом входе). */
const LITE_ONLY_POSTINSTALL = ['AllowTelemetry', 'DisableWindowsConsumerFeatures', 'DisableWebSearch', 'EnableFeeds', 'DisableFileSyncNGSC', 'NoStartMenuMorePrograms', 'DiagTrack', 'Compatibility Appraiser', 'Remove-AppxProvisionedPackage'];
/** Обязательное для сборки: обновления без перезагрузок, запуск скрипта программ, отметка и sysprep, ветка сбоя. */
const REQUIRED_POSTINSTALL = ['NoAutoUpdate', 'AUOptions', 'NoAutoRebootWithLoggedOnUsers', 'workbay-setup.ps1', 'sysprep.exe /generalize /oobe', TEMPLATE_SYSPREP_MARKER, ':failed'];
/** Только внешний вид и «облегчение» в скрипте гостя: куст Default (тема, Пуск, панель), браузер по умолчанию, политики браузеров, обои, курсоры, OneDrive, плитки. */
const LITE_ONLY_GUEST = ['reg load', 'AppsUseLightTheme', 'SearchboxTaskbarMode', 'Import-DefaultAppAssociations', 'policies.json', 'initial_preferences', 'Policies\\Google\\Chrome', 'OneDriveSetup', 'LayoutModification.xml', 'Control Panel\\Desktop', 'Control Panel\\Cursors', '$desktopKept', '$runRemoved'];
const REQUIRED_GUEST = ['foreach ($a in $apps)', 'Start-Process -FilePath $prog', '$failed', 'workbay-report.txt', '=== FAILED', 'MakeLink', "Log 'setup done'"];

test('вариант: облегчённая по умолчанию — те же скрипты, что и раньше, со всем «облегчением»; обязательное на месте', () => {
  assert.equal(buildTemplatePostInstallScript(), buildTemplatePostInstallScript('lite'));
  assert.equal(buildGuestSetupScript(), buildGuestSetupScript({ variant: 'lite' }));
  const cmd = buildTemplatePostInstallScript('lite');
  for (const mark of [...LITE_ONLY_POSTINSTALL, ...REQUIRED_POSTINSTALL]) assert.ok(cmd.includes(mark), `lite: нет «${mark}» в postinstall`);
  const guest = buildGuestSetupScript({ variant: 'lite', wallpaperName: 'wallpaper.jpg', cursors: { files: ['a.cur'], roles: [{ role: 'Arrow', file: 'a.cur' }] } });
  for (const mark of [...LITE_ONLY_GUEST, ...REQUIRED_GUEST]) assert.ok(guest.includes(mark), `lite: нет «${mark}» в скрипте гостя`);
});

test('вариант: оригинальная — в postinstall нет ни одного шага облегчения, обязательные на месте', () => {
  const cmd = buildTemplatePostInstallScript('original');
  for (const mark of LITE_ONLY_POSTINSTALL) assert.ok(!cmd.includes(mark), `original: лишнее «${mark}»`);
  for (const mark of REQUIRED_POSTINSTALL) assert.ok(cmd.includes(mark), `original: нет обязательного «${mark}»`);
  assert.ok(!/sc config|schtasks \/change/.test(cmd), 'службы и задачи не трогаем');
  // Порядок обязательного тот же: сначала скрипт программ и код его выхода, потом файлы ответов и sysprep.
  const lines = cmd.split(/\r?\n/);
  const run = lines.findIndex((l) => l.startsWith('powershell ') && l.includes('workbay-setup.ps1'));
  assert.equal(lines[run + 1], 'set WB_RC=%errorlevel%');
  assert.ok(cmd.indexOf('sysprep.exe') > cmd.indexOf('del /f /q'));
});

test('вариант: оригинальная — скрипт гостя без внешнего вида, даже если переданы обои и курсоры; программы и отчёт на месте', () => {
  const apps = resolveAppSelection(['chrome', 'telegram'], 'original');
  const guest = buildGuestSetupScript({ variant: 'original', apps, wallpaperName: 'wallpaper.jpg', cursors: { files: ['a.cur'], roles: [{ role: 'Arrow', file: 'a.cur' }] } });
  for (const mark of LITE_ONLY_GUEST) assert.ok(!guest.includes(mark), `original: лишнее «${mark}»`);
  for (const mark of REQUIRED_GUEST) assert.ok(guest.includes(mark), `original: нет обязательного «${mark}»`);
  assert.ok(!guest.includes('TaskbarX') && !guest.includes('firefox') && !guest.includes('7zip'), 'системные «всегда»-программы облегчённой не ставятся');
  assert.ok(guest.includes("Id='chrome'") && guest.includes("Id='telegram'"), 'выбранные программы ставятся');
  assert.ok(!guest.includes('wallpaper.jpg') && !guest.includes('a.cur'));
  assert.doesNotThrow(() => buildGuestSetupScript({ variant: 'original', apps: [] }), 'без программ тоже собирается');
});

test('вариант: оба скрипта разбираются настоящим PowerShell без ошибок', async () => {
  const dir = await mkdtemp(path.join(root, 'ps-var-'));
  for (const variant of ['lite', 'original'] as const) {
    const file = path.join(dir, `${variant}.ps1`);
    await writeFile(file, buildGuestSetupScript({ variant, apps: resolveAppSelection(['chrome', 'vscode'], variant) }));
    const parser = '$e=$null;$t=$null;[void][Management.Automation.Language.Parser]::ParseFile($env:WB_PS_FILE,[ref]$t,[ref]$e); if($e.Count -gt 0){$e|ForEach-Object{$_.Message};exit 1}';
    const out = await new Promise<{ code: number; text: string }>((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', parser], { env: { ...process.env, WB_PS_FILE: file }, windowsHide: true }, (error, stdout) => resolve({ code: error ? 1 : 0, text: stdout }));
    });
    assert.equal(out.code, 0, `${variant}: ${out.text}`);
  }
});

test('вариант: выбор программ — «всегда»-программы только в облегчённой; оригинальная ставит одно отмеченное', () => {
  assert.deepEqual(resolveAppSelection(['chrome']).map((a) => a.id), ['firefox', 'chrome', '7zip', 'taskbarx']);
  assert.deepEqual(resolveAppSelection(['chrome'], 'lite').map((a) => a.id), ['firefox', 'chrome', '7zip', 'taskbarx']);
  assert.deepEqual(resolveAppSelection(['chrome', 'vlc'], 'original').map((a) => a.id), ['chrome', 'vlc']);
  assert.deepEqual(resolveAppSelection([], 'original'), []);
  assert.throws(() => resolveAppSelection(['firefox'], 'original'), (e: unknown) => e instanceof ProfileError && e.code === 'bad-input');
});

test('сборка original: ни облегчения, ни вида; обои и курсоры из папки данных не читаются; название «Оригинальная»', async () => {
  const iso = await fakeIso();
  const h = await templateHarness();
  // Битый файл обоев: в «облегчённой» это отказ до создания ВМ, в «оригинальной» файл не читается вовсе.
  await writeFile(path.join(h.home, 'wallpaper.jpg'), 'not a picture');
  await h.builder.build(iso, undefined, ['chrome'], { variant: 'original' });
  assert.deepEqual(h.seen.requested?.map((a) => a.id), ['chrome']);
  assert.ok(h.seen.isoEntries?.includes('workbay-setup.ps1'));
  assert.ok(!h.seen.isoEntries?.includes('LayoutModification.xml'), 'плитки Пуска и панель не нужны');
  assert.ok(!h.seen.isoEntries?.some((e) => e.startsWith('wallpaper') || e.startsWith('cursors')));
  for (const mark of LITE_ONLY_POSTINSTALL) assert.ok(!h.seen.postinstall?.includes(mark), mark);
  for (const mark of LITE_ONLY_GUEST) assert.ok(!h.seen.script?.includes(mark), mark);
  for (const mark of REQUIRED_POSTINSTALL) assert.ok(h.seen.postinstall?.includes(mark), mark);
  assert.deepEqual(h.registered.map((r) => [r.title, r.titleEn]), [['Windows 10 · English (US) · Оригинальная · 2026-12-14', 'Windows 10 · English (US) · Original · 2026-12-14']]);
  const lite = await templateHarness();
  await writeFile(path.join(lite.home, 'wallpaper.jpg'), 'not a picture');
  await assert.rejects(lite.builder.build(iso), (e: unknown) => e instanceof ProfileError && e.code === 'bad-wallpaper');
});

test('сборка lite: плитки Пуска и «облегчение» на месте; название по языку самого ISO (русский ISO → «Русский»)', async () => {
  const iso = await fakeIso();
  const h = await templateHarness({ detected: { language: 'ru-RU' } });
  await h.builder.build(iso, undefined, undefined, { variant: 'lite' });
  assert.ok(h.seen.isoEntries?.includes('LayoutModification.xml'));
  for (const mark of LITE_ONLY_POSTINSTALL) assert.ok(h.seen.postinstall?.includes(mark), mark);
  assert.equal(h.registered[0]?.title, 'Windows 10 · Русский · Облегчённая · 2026-12-14');
  assert.equal(h.registered[0]?.titleEn, 'Windows 10 · Русский · Lightweight · 2026-12-14');
});

test('названия образов: по всем языкам и вариантам укладываются в 60 знаков вместе с датой; язык не из таблицы — как у VirtualBox, но не длиннее 20 знаков', () => {
  for (const language of WINDOWS_LANGUAGES) {
    for (const variant of ['lite', 'original'] as const) {
      const titles = windowsImageTitles(language.id, variant, new Date('2026-12-14T00:00:00.000Z'));
      for (const title of [titles.ru, titles.en]) {
        assert.ok(title.length <= 60, `${title} (${title.length})`);
        assert.ok(title.endsWith('2026-12-14') && title.startsWith('Windows 10 · '));
      }
    }
  }
  const odd = windowsImageTitles('x'.repeat(100), 'lite', new Date('2026-12-14T00:00:00.000Z'));
  assert.ok(odd.ru.length <= 60 && odd.ru.endsWith('2026-12-14'));
  assert.equal(windowsImageTitles('', 'lite', new Date('2026-12-14T00:00:00.000Z')).en, 'Windows 10 · Windows · Lightweight · 2026-12-14');
});

test('окно: вариант в теле «template» — только lite или original; остальное — отказ', () => {
  assert.equal(parseTemplateInput({ iso: 'C:\\a.iso', variant: 'original' }).variant, 'original');
  assert.equal(parseTemplateInput({ iso: 'C:\\a.iso', variant: 'lite', apps: ['vlc'] }).variant, 'lite');
  for (const variant of ['', 'Original', 'fast', 'lite ', 5, null, {}, ['lite'], true]) {
    assert.throws(() => parseTemplateInput({ iso: 'C:\\a.iso', variant }), (e: unknown) => e instanceof ProfileError && e.code === 'bad-input', JSON.stringify(variant));
  }
});

test('CLI: --variant=lite|original передаётся; без флага вариант не указан (по умолчанию lite); мусор, повтор и флаг у другой команды — ошибка', () => {
  assert.deepEqual(parseCommand(['template', 'C:\\a.iso']), { kind: 'template', iso: 'C:\\a.iso' });
  assert.deepEqual(parseCommand(['template', 'C:\\a.iso', '--variant=original']), { kind: 'template', iso: 'C:\\a.iso', variant: 'original' });
  assert.deepEqual(parseCommand(['template', 'C:\\a.iso', '--variant=lite', '--apps=vlc']), { kind: 'template', iso: 'C:\\a.iso', apps: ['vlc'], variant: 'lite' });
  for (const argv of [['template', 'C:\\a.iso', '--variant='], ['template', 'C:\\a.iso', '--variant=fast'], ['template', 'C:\\a.iso', '--variant=ORIGINAL'], ['template', 'C:\\a.iso', '--variant=lite', '--variant=original'], ['list', '--variant=lite'], ['create', 'x', '--variant=lite']]) {
    assert.throws(() => parseCommand(argv), (e: unknown) => e instanceof ProfileError && e.code === 'usage', argv.join(' '));
  }
});
