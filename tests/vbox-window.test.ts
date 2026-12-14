import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProfileError } from '../src/errors.ts';
import { DEFAULT_SCREEN, SCREEN_MODES } from '../src/fingerprint-data.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { buildScreenResolutionLines } from '../src/guest-display-script.ts';
import { buildFirstBootScript } from '../src/first-boot-script.ts';
import { createSeededRng } from '../src/rng.ts';
import { VBoxOrchestrator } from '../src/vbox.ts';
import { buildProfileVmCommands } from '../src/vbox-commands.ts';
import {
  CUSTOM_VIDEO_MODE_KEY, GUI_KEYS, POINTING_DEVICE, SUPPRESSED_MESSAGES, WINDOW_TITLE_FALLBACK,
  profileHardwareCommands, profileWindowCommands, screenOf,
} from '../src/vbox-window.ts';
import { deriveWindowsIdentity } from '../src/windows-identity.ts';
import { FakeVBoxRunner, showVmInfo } from './helpers/fake-vbox.ts';

const fingerprint = generateFingerprint(createSeededRng('window'));
const VM = 'workbay-abc123';
const environment = { vboxManagePath: 'C:\\VBox\\VBoxManage.exe', version: '7.2.22', warnings: [] as string[] };
const lines = (commands: string[][]) => commands.map((c) => c.join(' '));
const profile = { id: 'abc123', name: 'Магазин 1', fingerprint, memoryMb: 8192, cpus: 4 };

// ---- разрешение экрана ----

test('отпечаток: разрешение из частых 16:9, у разных сидов не всегда одно; старый отпечаток без поля — 1920×1080', () => {
  const allowed = SCREEN_MODES.map((m) => `${m.width}x${m.height}`);
  const seen = new Set<string>();
  for (let i = 0; i < 300; i++) {
    const s = generateFingerprint(createSeededRng(`s${i}`)).screen!;
    assert.ok(allowed.includes(`${s.width}x${s.height}`));
    assert.ok(Math.abs(s.width / s.height - 16 / 9) < 0.01);
    seen.add(`${s.width}x${s.height}`);
  }
  assert.ok(seen.has('1920x1080') && seen.size > 1);
  const { screen: _omitted, ...legacy } = fingerprint;
  assert.deepEqual(screenOf(legacy as { screen?: undefined }), DEFAULT_SCREEN);
  assert.deepEqual(DEFAULT_SCREEN, { width: 1920, height: 1080 });
});

test('железо: USB-контроллер, потом планшет, видеорежим из отпечатка; плохое разрешение отвергается', () => {
  const out = lines(profileHardwareCommands(VM, { screen: { width: 1366, height: 768 } }));
  assert.deepEqual(out, [
    `modifyvm ${VM} --usb-xhci on`,
    `modifyvm ${VM} --mouse ${POINTING_DEVICE}`,
    `setextradata ${VM} ${CUSTOM_VIDEO_MODE_KEY} 1366x768x32`,
  ]);
  assert.equal(POINTING_DEVICE, 'usbtablet');
  assert.match(lines(profileHardwareCommands(VM, {}))[2]!, /1920x1080x32$/);
  for (const screen of [{ width: 0, height: 1080 }, { width: 1920.5, height: 1080 }, { width: 99999, height: 1080 }, { width: 1920, height: -1 }]) {
    assert.throws(() => profileHardwareCommands(VM, { screen }), (e: unknown) => e instanceof ProfileError);
  }
});

// ---- окно ----

test('окно: меню, строка состояния, мини-панель выключены; подсказки подавлены; масштаб; заголовок — имя профиля', () => {
  const out = new Map(profileWindowCommands(VM, 'Магазин 1').map((c) => [c[2]!, c[3]!]));
  assert.equal(out.get(GUI_KEYS.menuBar), 'false');
  assert.equal(out.get(GUI_KEYS.statusBar), 'false');
  assert.equal(out.get(GUI_KEYS.miniToolBar), 'false');
  assert.equal(out.get(GUI_KEYS.scale), 'true');
  assert.equal(out.get(GUI_KEYS.titlePostfix), 'Магазин 1');
  assert.match(out.get(GUI_KEYS.windowGeometry)!, /,max$/);
  const suppressed = out.get(GUI_KEYS.suppressMessages)!.split(',');
  for (const message of ['remindAboutAutoCapture', 'remindAboutMouseIntegration', 'confirmInputCapture']) assert.ok(suppressed.includes(message), message);
  assert.deepEqual(suppressed, [...SUPPRESSED_MESSAGES]);
  // Хоткей хоста (выход курсора) не трогаем.
  assert.ok(![...out.keys()].some((key) => /HostKey/i.test(key)));
});

test('окно: пустое имя — запасной заголовок; управляющие символы и «-» в начале отвергаются; слишком длинное режется', () => {
  assert.equal(profileWindowCommands(VM, '   ').at(-1)![3], WINDOW_TITLE_FALLBACK);
  assert.throws(() => profileWindowCommands(VM, 'a\nb'), (e: unknown) => e instanceof ProfileError);
  assert.throws(() => profileWindowCommands(VM, '--help'), (e: unknown) => e instanceof ProfileError);
  assert.equal(profileWindowCommands(VM, 'x'.repeat(500)).at(-1)![3]!.length, 100);
});

test('создание профиля: планшет, видеорежим и окно входят в набор команд, в конце после отпечатка', () => {
  const out = lines(buildProfileVmCommands({ id: 'abc123', fingerprint, memoryMb: 8192, cpus: 4 }));
  assert.ok(out.includes(`modifyvm ${VM} --usb-xhci on`));
  assert.ok(out.includes(`modifyvm ${VM} --mouse usbtablet`));
  assert.ok(out.some((l) => l.startsWith(`setextradata ${VM} CustomVideoMode1 `)));
  assert.ok(out.some((l) => l === `setextradata ${VM} GUI/MenuBar/Enabled false`));
  assert.ok(out.indexOf(`modifyvm ${VM} --usb-xhci on`) < out.indexOf(`modifyvm ${VM} --mouse usbtablet`));
});

// ---- оркестратор: запуск ----

test('запуск выключенной ВМ: железо и окно применяются (старые профили получают то же, что новые)', async () => {
  const fake = new FakeVBoxRunner({ [`showvminfo ${VM}`]: showVmInfo(VM, 'poweroff') });
  await new VBoxOrchestrator(fake, environment).applyProfileWindow(profile);
  const out = fake.lines.slice(1);
  assert.ok(out.includes(`modifyvm ${VM} --mouse usbtablet`));
  assert.ok(out.includes(`setextradata ${VM} GUI/MachineWindowNamePostfix Магазин 1`));
  assert.ok(fake.calls.every((c) => Array.isArray(c)), 'только массивы аргументов');
});

test('запуск: работающая ВМ не трогается совсем; «сохранённая» — только вид окна, без железа', async () => {
  const running = new FakeVBoxRunner({ [`showvminfo ${VM}`]: showVmInfo(VM, 'running') });
  await new VBoxOrchestrator(running, environment).applyProfileWindow(profile);
  assert.deepEqual(running.lines, [`showvminfo ${VM} --machinereadable`]);
  const saved = new FakeVBoxRunner({ [`showvminfo ${VM}`]: showVmInfo(VM, 'saved') });
  await new VBoxOrchestrator(saved, environment).applyProfileWindow(profile);
  assert.ok(saved.lines.every((l) => !l.startsWith('modifyvm')));
  assert.ok(saved.lines.some((l) => l.startsWith(`setextradata ${VM} GUI/`)));
});

test('запуск: сбой одной команды (например, VirtualBox отказал) не отменяет запуск и остальные команды', async () => {
  const fake = new FakeVBoxRunner({ [`showvminfo ${VM}`]: showVmInfo(VM, 'poweroff') }, [`modifyvm ${VM} --mouse`]);
  await new VBoxOrchestrator(fake, environment).applyProfileWindow(profile);
  assert.ok(fake.lines.some((l) => l.startsWith(`setextradata ${VM} GUI/Scale`)));
});

test('запуск: подложенное имя ВМ или заголовок отвергаются до команд', async () => {
  const fake = new FakeVBoxRunner();
  await assert.rejects(new VBoxOrchestrator(fake, environment).applyProfileWindow({ ...profile, id: '..\\x' }), ProfileError);
  assert.equal(fake.calls.length, 0);
});

// ---- Windows: разрешение при первом запуске ----

test('первый запуск: строки смены разрешения с числами из отпечатка, без слов VirtualBox', () => {
  const body = buildScreenResolutionLines({ screen: { width: 2560, height: 1440 } }).join('\n');
  assert.match(body, /dmPelsWidth = 2560/);
  assert.match(body, /dmPelsHeight = 1440/);
  assert.match(body, /ChangeDisplaySettings/);
  assert.ok(!/vbox|virtualbox|oracle/i.test(body));
  assert.throws(() => buildScreenResolutionLines({ screen: { width: 1e9, height: 1 } }), (e: unknown) => e instanceof ProfileError);
});

test('скрипт первого входа содержит смену разрешения', () => {
  const identity = deriveWindowsIdentity(fingerprint, '2026-12-14T00:00:00.000Z');
  const script = buildFirstBootScript({ computerName: fingerprint.computerName, userName: fingerprint.userName, locale: 'de-DE', timeZone: 'W. Europe Standard Time', geoId: 94 }, identity, fingerprint, { id: 'abc123', name: 'Тест' });
  assert.match(script, /ChangeDisplaySettings/);
  assert.match(script, new RegExp(`dmPelsWidth = ${fingerprint.screen!.width}`));
});
