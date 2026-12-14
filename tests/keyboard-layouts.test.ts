import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCreateInput } from '../src/app-input.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { buildFirstBootScript } from '../src/first-boot-script.ts';
import { DEFAULT_KEYBOARD_LAYOUT_IDS, KEYBOARD_LAYOUTS, buildKeyboardLayoutLines, layoutSwitchScancodes, normalizeKeyboardLayouts } from '../src/keyboard-layouts.ts';
import { ProfileStore, type SecretProtector } from '../src/profile-store.ts';
import { createSeededRng } from '../src/rng.ts';
import { deriveWindowsIdentity } from '../src/windows-identity.ts';
import { firstBootSettingsFor } from '../src/windows-unattend.ts';
import { ProfileError } from '../src/errors.ts';

const fingerprint = generateFingerprint(createSeededRng('layouts'));
const SETTINGS = { computerName: fingerprint.computerName, userName: fingerprint.userName, locale: 'de-DE', timeZone: 'W. Europe Standard Time', geoId: 94 };
const PROXY = 'socks5://u:p@proxy.example.com:1080';
const RESOURCES = { memoryMb: 4096, cpus: 2 };
const fakeProtector: SecretProtector = { protect: async (plain) => plain, unprotect: async (cipher) => cipher };
const rejects = (fn: () => unknown) => assert.throws(fn, (error) => error instanceof ProfileError);

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-kbd-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

test('таблица раскладок: уникальные id, формат кодов', () => {
  assert.equal(new Set(KEYBOARD_LAYOUTS.map((l) => l.id)).size, KEYBOARD_LAYOUTS.length);
  for (const l of KEYBOARD_LAYOUTS) {
    assert.match(l.tip, /^[0-9A-F]{4}:[0-9A-F]{8}$/);
    assert.match(l.klid, /^[0-9A-F]{8}$/);
    assert.match(l.tag, /^[a-z]{2}-[A-Z]{2}$/);
  }
  assert.deepEqual([...DEFAULT_KEYBOARD_LAYOUT_IDS], ['en-US', 'ru']);
});

test('проверка: порядок как в таблице, без повторов; пусто, чужое значение и не-список — отказ', () => {
  assert.deepEqual(normalizeKeyboardLayouts(['ru', 'en-US', 'ru']), ['en-US', 'ru']);
  assert.deepEqual(normalizeKeyboardLayouts(['de']), ['de']);
  for (const bad of [[], undefined, null, 'ru', {}, ['xx'], ['ru', 5], ["en-US'; calc; '"], ['__proto__'], ['constructor'], Array(50).fill('ru')]) rejects(() => normalizeKeyboardLayouts(bad));
});

test('скрипт: английская первой, русская второй; регион, язык интерфейса и пояс не трогаются раскладками', () => {
  const lines = buildKeyboardLayoutLines(undefined).join('\n');
  assert.match(lines, /New-WinUserLanguageList 'en-US'/);
  assert.match(lines, /New-WinUserLanguageList 'ru-RU'/);
  assert.ok(lines.indexOf("'en-US'") < lines.indexOf("'ru-RU'"));
  assert.match(lines, /Add\('0409:00000409'\)/);
  assert.match(lines, /Add\('0419:00000419'\)/);
  assert.match(lines, /Name 1 -Type String -Value '00000409'/);
  assert.match(lines, /Name 2 -Type String -Value '00000419'/);
  assert.ok(!/Set-WinUILanguageOverride|Set-WinSystemLocale|Set-Culture|Set-WinHomeLocation/.test(lines));
  const full = buildFirstBootScript(SETTINGS, deriveWindowsIdentity(fingerprint, '2026-01-01T00:00:00.000Z'), fingerprint, { id: 'abc123', name: 'x' });
  assert.ok(full.includes("New-WinUserLanguageList 'ru-RU'") && full.includes('Set-WinHomeLocation -GeoId 94'));
});

test('скрипт: выбор пользователя — порядок как в списке, первая отмеченная первой; в скрипт только значения таблицы', () => {
  const lines = buildKeyboardLayoutLines(['ru', 'de']).join('\n');
  assert.ok(lines.indexOf("'de-DE'") > 0 && lines.indexOf("'ru-RU'") > 0);
  assert.match(lines, /\$langs = New-WinUserLanguageList 'ru-RU'/);
  assert.ok(!lines.includes('en-US'));
  assert.match(lines, /Name 1 -Type String -Value '00000419'/);
  assert.match(lines, /Name 2 -Type String -Value '00000407'/);
  // подложенное значение не пройдёт в скрипт: незнакомые id отбрасываются, остаётся значение по умолчанию
  const forged = buildKeyboardLayoutLines(["x'; calc; '"]).join('\n');
  assert.ok(!forged.includes('calc'));
});

test('горячие клавиши в скрипте: по раскладке своя F-клавиша, Target IME из кода языка', () => {
  const lines = buildKeyboardLayoutLines(['en-US', 'ru']).join('\n');
  assert.match(lines, /Hot Keys\\00000100'/);
  assert.match(lines, /Hot Keys\\00000101'/);
  assert.match(lines, /'Virtual Key' -PropertyType Binary -Value \(\[byte\[\]\]\(0x70,0x00,0x00,0x00\)\)/);
  assert.match(lines, /'Virtual Key' -PropertyType Binary -Value \(\[byte\[\]\]\(0x71,0x00,0x00,0x00\)\)/);
  assert.match(lines, /'Target IME' -PropertyType Binary -Value \(\[byte\[\]\]\(0x09,0x04,0x09,0x04\)\)/);
  assert.match(lines, /'Target IME' -PropertyType Binary -Value \(\[byte\[\]\]\(0x19,0x04,0x19,0x04\)\)/);
  assert.match(lines, /'Key Modifiers' -PropertyType Binary -Value \(\[byte\[\]\]\(0x06,0xc0,0x00,0x00\)\)/);
});

test('сканкоды Ctrl+Shift+F<n>: нажать и отпустить, границы', () => {
  assert.deepEqual(layoutSwitchScancodes(0), ['1d', '2a', '3b', 'bb', 'aa', '9d']);
  assert.deepEqual(layoutSwitchScancodes(1), ['1d', '2a', '3c', 'bc', 'aa', '9d']);
  assert.deepEqual(layoutSwitchScancodes(9), ['1d', '2a', '44', 'c4', 'aa', '9d']);
  assert.deepEqual(layoutSwitchScancodes(10), ['1d', '2a', '57', 'd7', 'aa', '9d']);
  for (const bad of [-1, 11, 1.5, NaN]) rejects(() => layoutSwitchScancodes(bad));
});

test('настройки первого входа: раскладки профиля доходят до скрипта, старый профиль — по умолчанию', () => {
  const base = { id: 'abc123', name: 'x', proxy: { scheme: 'http' as const, host: 'h', port: 1 }, imageId: 'workbay-template', fingerprint, memoryMb: 4096, cpus: 2, createdAt: '2026-01-01T00:00:00.000Z' };
  assert.deepEqual(firstBootSettingsFor({ ...base, keyboardLayouts: ['ru', 'pl'] }).keyboardLayouts, ['ru', 'pl']);
  assert.equal(firstBootSettingsFor(base).keyboardLayouts, undefined);
});

test('хранилище: по умолчанию английская+русская сохраняются; выбор сохраняется; чужое значение — отказ без папки; в файле подмена — файл повреждён', async () => {
  const store = new ProfileStore(await mkdtemp(path.join(root, 'r-')), fakeProtector);
  const plain = await store.create({ name: 'a', proxyUrl: PROXY, ...RESOURCES });
  assert.deepEqual(plain.keyboardLayouts, ['en-US', 'ru']);
  const chosen = await store.create({ name: 'b', proxyUrl: PROXY, ...RESOURCES, keyboardLayouts: ['de', 'ru'] });
  assert.deepEqual((await store.get(chosen.id)).keyboardLayouts, ['ru', 'de']);
  await assert.rejects(store.create({ name: 'c', proxyUrl: PROXY, ...RESOURCES, keyboardLayouts: ['evil'] }), ProfileError);
  assert.equal((await store.list()).length, 2);
  const file = path.join(store.rootDir, 'profiles', chosen.id, 'profile.json');
  const data = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  // старый профиль без поля читается как «без раскладок» (EN+RU применяются скриптом по умолчанию)
  delete data['keyboardLayouts'];
  await writeFile(file, JSON.stringify(data));
  assert.equal((await store.get(chosen.id)).keyboardLayouts, undefined);
  data['keyboardLayouts'] = ["x'; calc"];
  await writeFile(file, JSON.stringify(data));
  await assert.rejects(store.get(chosen.id), ProfileError);
});

test('тело «Создать профиль»: раскладки проверяются на сервере', () => {
  const body = { name: 'A', scheme: 'socks5', host: 'proxy.example.com', port: 1080, username: 'u', password: 'p', udp: false };
  assert.deepEqual(parseCreateInput({ ...body, keyboardLayouts: ['ru', 'en-US'] }).keyboardLayouts, ['en-US', 'ru']);
  assert.equal(parseCreateInput(body).keyboardLayouts, undefined);
  for (const bad of [[], ['zz'], 'ru', [1], null]) rejects(() => parseCreateInput({ ...body, keyboardLayouts: bad }));
});
