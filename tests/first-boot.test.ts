import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FirstBoot, type FirstBootDeps } from '../src/first-boot.ts';
import { ProfileError } from '../src/errors.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { profilePaths } from '../src/paths.ts';
import type { Profile } from '../src/profile.ts';
import { parseProxy } from '../src/proxy.ts';
import { createSeededRng } from '../src/rng.ts';
import type { TarEntry } from '../src/tar.ts';
import { regionForCountry, windowsTimeZone } from '../src/windows-locale.ts';
import { buildFirstBootAnswerFile, firstBootSettingsFor, xmlEscape, type FirstBootSettings } from '../src/windows-unattend.ts';
import { FakeVBoxRunner, showVmInfo } from './helpers/fake-vbox.ts';
import { VBoxOrchestrator } from '../src/vbox.ts';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-fb-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const settings: FirstBootSettings = {
  computerName: 'DESKTOP-AB12CD3', userName: 'Anna42', locale: 'de-DE', timeZone: 'W. Europe Standard Time', geoId: 94,
};

function profile(extra: Partial<Profile> = {}): Profile {
  return {
    id: 'abc123', name: 'Тест', proxy: parseProxy('socks5://u:p@203.0.113.7:1080'), fingerprint: generateFingerprint(createSeededRng('fb')),
    imageId: 'workbay-template', memoryMb: 4096, cpus: 2, createdAt: '2026-12-13T00:00:00.000Z', ...extra,
  };
}

/** Простая проверка вложенности тегов: парсера XML в Node нет, а сломанный файл ответов = зависшая установка. */
function assertBalanced(xml: string): void {
  const stack: string[] = [];
  for (const m of xml.replace(/<\?[\s\S]*?\?>/g, '').matchAll(/<(\/?)([A-Za-z][\w:-]*)([^>]*?)(\/?)>/g)) {
    const [, closing, name, , selfClosing] = m;
    if (selfClosing) continue;
    if (closing) assert.equal(stack.pop(), name, `закрывающий тег ${name}`);
    else stack.push(name!);
  }
  assert.deepEqual(stack, []);
}

// ---- таблицы ----

test('регион по стране: известная — из таблицы; неизвестная/подложная — нейтральный en-US', () => {
  assert.equal(regionForCountry('DE').locale, 'de-DE');
  assert.equal(regionForCountry('PL').locale, 'pl-PL');
  for (const odd of [undefined, 'XX', '', '__proto__', 'constructor', 'toString']) assert.equal(regionForCountry(odd as string).locale, 'en-US', String(odd));
});

test('пояс: IANA → имя Windows из таблицы; неизвестный и подложный → UTC', () => {
  assert.equal(windowsTimeZone('Europe/Berlin'), 'W. Europe Standard Time');
  assert.equal(windowsTimeZone('Europe/Warsaw'), 'Central European Standard Time');
  assert.equal(windowsTimeZone('America/New_York'), 'Eastern Standard Time');
  for (const odd of [undefined, 'Mars/Base', '', '__proto__', 'Europe/Berlin"><x/>']) assert.equal(windowsTimeZone(odd as string), 'UTC', String(odd));
});

test('настройки из профиля: имя ПК и пользователь — из отпечатка, язык и пояс — из страны прокси', () => {
  const p = profile({ country: 'DE', timezone: 'Europe/Berlin' });
  const s = firstBootSettingsFor(p);
  assert.equal(s.computerName, p.fingerprint.computerName);
  assert.match(s.computerName, /^DESKTOP-[A-Z0-9]{7}$/);
  assert.equal(s.userName, p.fingerprint.userName);
  assert.equal(s.locale, 'de-DE');
  assert.equal(s.timeZone, 'W. Europe Standard Time');
  const neutral = firstBootSettingsFor(profile());
  assert.equal(neutral.locale, 'en-US');
  assert.equal(neutral.timeZone, 'UTC');
});

test('имена из отпечатков всех профилей проходят проверку файла ответов (500 сидов)', () => {
  for (let i = 0; i < 500; i++) {
    const p = profile({ fingerprint: generateFingerprint(createSeededRng(`seed-${i}`)) });
    buildFirstBootAnswerFile(firstBootSettingsFor(p));
  }
});

// ---- файл ответов ----

test('Unattend.xml: имя ПК и пояс на specialize; учётная запись, автовход, пропуск OOBE, удаление пользователя шаблона и выключение', () => {
  const xml = buildFirstBootAnswerFile(settings);
  assertBalanced(xml);
  assert.match(xml, /<settings pass="specialize">[\s\S]*<ComputerName>DESKTOP-AB12CD3<\/ComputerName>[\s\S]*<TimeZone>W\. Europe Standard Time<\/TimeZone>[\s\S]*<settings pass="oobeSystem">/);
  // раскладки — из выбора профиля (по умолчанию EN+RU), не от страны прокси: у Бельгии была AZERTY (W↔Z)
  assert.match(xml, /<InputLocale>0409:00000409;0419:00000419<\/InputLocale>/);
  assert.match(xml, /<UserLocale>de-DE<\/UserLocale>/);
  assert.match(buildFirstBootAnswerFile({ ...settings, keyboardLayouts: ["de", "en-US"] }), /<InputLocale>0409:00000409;0407:00000407<\/InputLocale>/);
  assert.match(xml, /<Name>Anna42<\/Name>[\s\S]*<Group>Administrators<\/Group>/);
  // без элемента Password учётная запись требует смены пароля при входе — автовход ломается (живая проверка)
  assert.match(xml, /<Name>Anna42<\/Name>[\s\S]*<Password>\s*<Value><\/Value>[\s\S]*<Group>Administrators<\/Group>/);
  assert.match(xml, /<AutoLogon>[\s\S]*<Username>Anna42<\/Username>/);
  for (const hide of ['HideEULAPage', 'HideLocalAccountScreen', 'HideOnlineAccountScreens', 'HideWirelessSetupInOOBE']) assert.match(xml, new RegExp(`<${hide}>true</${hide}>`));
  assert.match(xml, /<ProtectYourPC>3<\/ProtectYourPC>/);
  assert.match(xml, /net user User \/delete/);
  assert.match(xml, /workbay-first-boot\.ps1/);
  assert.match(xml, /shutdown \/s/);
  assert.ok(xml.indexOf('shutdown') > xml.indexOf('net user'), 'выключение — последней командой');
});

test('Unattend.xml: подложные имена (теги, кавычки, длина, зарезервированные) отвергаются, XML не ломается', () => {
  const bad: Array<Partial<FirstBootSettings>> = [
    { computerName: '</ComputerName><x/>' }, { computerName: 'DESKTOP-ABCDEFGHIJ' }, { computerName: 'a b' }, { computerName: '' }, { computerName: '12345' },
    { userName: 'User' }, { userName: 'user' }, { userName: 'Administrator' }, { userName: 'a"b' }, { userName: '<b>' }, { userName: 'x'.repeat(21) }, { userName: '1abc' },
    { locale: 'de_DE' }, { locale: 'de-DE"><x/>' }, { timeZone: '<x/>' }, { timeZone: '' }, { geoId: 0 }, { geoId: 1e9 }, { geoId: 1.5 },
  ];
  for (const change of bad) {
    assert.throws(() => buildFirstBootAnswerFile({ ...settings, ...change }), ProfileError, JSON.stringify(change));
  }
  assert.equal(xmlEscape('a<b>&"\''), 'a&lt;b&gt;&amp;&quot;&apos;');
});

// ---- первый запуск ----

function firstBootHarness(options: { stopAfterPolls?: number; startFails?: boolean; noEmptyDvd?: boolean; timeoutMs?: number } = {}) {
  const calls: string[] = [];
  const written: Array<{ entries: readonly TarEntry[]; out: string; label: string }> = [];
  let polls = 0;
  const vbox: FirstBootDeps['vbox'] = {
    insertIntoEmptyDvd: async (vm, iso) => {
      calls.push(`insert ${vm}`);
      assert.ok(existsSync(iso), 'ISO существует к моменту подключения');
      if (options.noEmptyDvd) throw new ProfileError('no-dvd', 'нет привода');
      return { controller: 'IDE', port: 1, device: 0, medium: 'emptydrive' };
    },
    ejectDvd: async (vm) => {
      calls.push(`eject ${vm}`);
    },
    removeDvdDrive: async (vm) => {
      calls.push(`remove-dvd ${vm}`);
    },
    start: async (vm, mode) => {
      calls.push(`start ${vm} ${mode}`);
      if (options.startFails) throw new ProfileError('vbox-failed', 'не запустилась');
      return 'started';
    },
    stop: async (vm, mode) => {
      calls.push(`stop ${vm} ${mode}`);
    },
    getVmInfo: async (name) => {
      polls++;
      const stopped = polls > (options.stopAfterPolls ?? 2);
      return { name, state: stopped ? 'stopped' : 'running', rawState: stopped ? 'poweroff' : 'running', settings: new Map() };
    },
    takeCleanSnapshot: async (id) => {
      calls.push(`snapshot ${id}`);
    },
  };
  return { calls, written, vbox, options };
}

async function runFirstBoot(h: ReturnType<typeof firstBootHarness>, p: Profile, extra: Partial<FirstBootDeps> = {}) {
  const home = await mkdtemp(path.join(root, 'fb-'));
  const paths = profilePaths(home, p.id);
  await mkdir(paths.dir, { recursive: true });
  const deps: FirstBootDeps = {
    vbox: h.vbox,
    home,
    pollIntervalMs: 2,
    ...extra,
    ...(h.options.timeoutMs ? { timeoutMs: h.options.timeoutMs } : {}),
    writeIso: async (entries, out, label) => {
      h.written.push({ entries, out, label });
      await writeFile(out, 'iso');
    },
  };
  return { run: () => new FirstBoot(deps).run(p), paths };
}

test('первый запуск: ISO с Unattend.xml → в привод → старт без окна → ждём выключения → извлечь → удалить → снимок clean', async () => {
  const h = firstBootHarness();
  const p = profile({ country: 'PL', timezone: 'Europe/Warsaw' });
  const { run, paths } = await runFirstBoot(h, p);
  await run();
  assert.deepEqual(h.calls, [`insert workbay-abc123`, `start workbay-abc123 headless`, `eject workbay-abc123`, `remove-dvd workbay-abc123`, `snapshot abc123`]);
  assert.equal(h.written.length, 1);
  assert.equal(h.written[0]!.entries[0]!.path, 'Unattend.xml');
  assert.equal(h.written[0]!.label, 'WBPROFILE');
  assert.match(String((h.written[0]!.entries[0] as { content: string }).content), new RegExp(`<ComputerName>${p.fingerprint.computerName}</ComputerName>`));
  assert.ok(!existsSync(paths.firstBootIsoFile), 'ISO удалён');
});

test('первый запуск: сбой старта — ВМ выключается, ISO извлечён и удалён, снимка нет', async () => {
  const h = firstBootHarness({ startFails: true });
  const { run, paths } = await runFirstBoot(h, profile());
  await assert.rejects(run(), ProfileError);
  assert.ok(h.calls.includes('stop workbay-abc123 poweroff'));
  assert.ok(h.calls.includes('eject workbay-abc123'));
  assert.ok(!h.calls.some((c) => c.startsWith('snapshot') || c.startsWith('remove-dvd')));
  assert.ok(!existsSync(paths.firstBootIsoFile));
});

test('первый запуск: Windows не выключилась за отведённое время — ошибка, снимка нет', async () => {
  const h = firstBootHarness({ stopAfterPolls: 1e9, timeoutMs: 30 });
  const { run, paths } = await runFirstBoot(h, profile());
  await assert.rejects(run(), (e: unknown) => e instanceof ProfileError && e.code === 'first-boot-timeout');
  assert.ok(!h.calls.some((c) => c.startsWith('snapshot')));
  assert.ok(!existsSync(paths.firstBootIsoFile));
});

test('первый запуск: в шаблоне нет пустого привода — понятная ошибка, ничего не запускается', async () => {
  const h = firstBootHarness({ noEmptyDvd: true });
  const { run, paths } = await runFirstBoot(h, profile());
  await assert.rejects(run(), (e: unknown) => e instanceof ProfileError && e.code === 'no-dvd');
  assert.ok(!h.calls.some((c) => c.startsWith('start')));
  assert.ok(!existsSync(paths.firstBootIsoFile));
});

// ---- оркестратор: приводы ----

const environment = { vboxManagePath: 'C:\\VBox\\VBoxManage.exe', version: '7.2.22', warnings: [] as string[] };

function vmInfoWithDvds(name: string, extra: string[]): string {
  return `${showVmInfo(name, 'poweroff')}${extra.join('\n')}\n`;
}

test('insertIntoEmptyDvd: берёт первый пустой привод; нет пустого — ошибка', async () => {
  const info = vmInfoWithDvds('workbay-abc123', ['storagecontrollername0="SATA"', '"SATA-0-0"="D:\\x\\t.vdi"', '"SATA-1-0"="emptydrive"']);
  const fake = new FakeVBoxRunner({ 'showvminfo workbay-abc123': info });
  const slot = await new VBoxOrchestrator(fake, environment).insertIntoEmptyDvd('workbay-abc123', 'D:\\p\\fb.iso');
  assert.deepEqual(slot, { controller: 'SATA', port: 1, device: 0, medium: 'emptydrive' });
  assert.deepEqual(fake.calls.at(-1), ['storageattach', 'workbay-abc123', '--storagectl', 'SATA', '--port', '1', '--device', '0', '--type', 'dvddrive', '--medium', 'D:\\p\\fb.iso']);

  const none = new FakeVBoxRunner({ 'showvminfo workbay-abc123': vmInfoWithDvds('workbay-abc123', ['storagecontrollername0="SATA"', '"SATA-0-0"="D:\\x\\t.vdi"']) });
  await assert.rejects(new VBoxOrchestrator(none, environment).insertIntoEmptyDvd('workbay-abc123', 'D:\\p\\fb.iso'), (e: unknown) => e instanceof ProfileError && e.code === 'no-dvd');
});

test('finalizeTemplate: установочные ISO извлекаются, COM1 выключается, затем снимок base', async () => {
  const info = vmInfoWithDvds('workbay-template', ['storagecontrollername0="SATA"', '"SATA-0-0"="D:\\x\\t.vdi"', '"SATA-1-0"="D:\\iso\\win10.iso"', '"SATA-2-0"="D:\\vm\\unattended-aux.viso"']);
  const fake = new FakeVBoxRunner({ 'showvminfo workbay-template': info });
  await new VBoxOrchestrator(fake, environment).finalizeTemplate();
  assert.deepEqual(fake.lines.slice(1), [
    'storageattach workbay-template --storagectl SATA --port 1 --device 0 --type dvddrive --medium emptydrive',
    'closemedium dvd D:\\iso\\win10.iso',
    'storageattach workbay-template --storagectl SATA --port 2 --device 0 --type dvddrive --medium emptydrive',
    'modifyvm workbay-template --uart1 off',
    'snapshot workbay-template take base',
  ]);
});

test('первый запуск: текущие обои кладутся на ISO рядом со скриптом, без обоев — ISO только с файлами ответов', async () => {
  const withWall = firstBootHarness();
  const run1 = await runFirstBoot(withWall, profile(), { wallpaper: async () => ({ isoName: 'wallpaper.jpg', content: Buffer.from('JPEG') }) });
  await run1.run();
  const entries = withWall.written[0]!.entries;
  assert.deepEqual(entries.map((e) => e.path), ['Unattend.xml', 'workbay-first-boot.ps1', 'wallpaper.jpg']);
  assert.match(String((entries[1] as { content: string }).content), /Join-Path \$PSScriptRoot 'wallpaper\.jpg'/);

  const without = firstBootHarness();
  await (await runFirstBoot(without, profile(), { wallpaper: async () => undefined })).run();
  assert.deepEqual(without.written[0]!.entries.map((e) => e.path), ['Unattend.xml', 'workbay-first-boot.ps1']);
});
