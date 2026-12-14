import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { restrictToCurrentUser } from '../src/acl.ts';
import { ALPINE_ISO_SHA256, SINGBOX_ARCHIVE_SHA256 } from '../src/constants.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { buildFirstBootScript } from '../src/first-boot-script.ts';
import { assertPinnedHash } from '../src/gateway-image.ts';
import { ProfileError } from '../src/errors.ts';
import { ProfileStore } from '../src/profile-store.ts';
import { createSeededRng } from '../src/rng.ts';
import { deriveVolumeIds, deriveWindowsIdentity } from '../src/windows-identity.ts';
import { buildVolumeIdLines } from '../src/volume-id-script.ts';
import { buildFirstBootAnswerFile, type FirstBootSettings } from '../src/windows-unattend.ts';

const PROFILE = { id: 'p1-test', name: 'Рабочий' };

const src = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');

test('зашитые контрольные суммы: формат верный; расхождение с сервером — ошибка', () => {
  assert.match(ALPINE_ISO_SHA256, /^[0-9a-f]{64}$/);
  assert.match(SINGBOX_ARCHIVE_SHA256, /^[0-9a-f]{64}$/);
  assertPinnedHash(ALPINE_ISO_SHA256.toUpperCase(), ALPINE_ISO_SHA256);
  assert.throws(() => assertPinnedHash('0'.repeat(64), ALPINE_ISO_SHA256), (e: unknown) => e instanceof ProfileError && e.code === 'hash-mismatch');
});

test('нигде в запросах не называем себя «workbay»: нейтральный User-Agent', () => {
  for (const file of ['proxy-probe.ts', 'gateway-image.ts']) {
    assert.ok(!/user-agent[^\n]*workbay/i.test(src(file)), file);
    assert.match(src(file), /curl\/\d/);
  }
});

// ---- «реестровые» отпечатки ----

const settings: FirstBootSettings = { computerName: 'DESKTOP-AB12CD3', userName: 'Anna42', locale: 'de-DE', timeZone: 'W. Europe Standard Time', geoId: 94 };

test('идентификаторы Windows: детерминированы, у разных профилей не совпадают (500 профилей), формат реальный', () => {
  const created = '2026-12-13T00:00:00.000Z';
  const seen = new Set<string>();
  for (let i = 0; i < 500; i++) {
    const f = generateFingerprint(createSeededRng(`ident-${i}`));
    const a = deriveWindowsIdentity(f, created);
    assert.deepEqual(a, deriveWindowsIdentity(f, created), 'повтор даёт то же');
    assert.match(a.productId, /^00330-8\d{4}-\d{5}-AA[A-Z]{3}$/);
    assert.match(a.sqmMachineId, /^\{[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\}$/);
    assert.match(a.hwProfileGuid, /^\{[0-9A-F-]{36}\}$/);
    const age = (Date.parse(created) / 1000 - a.installDateUnix) / 86400;
    assert.ok(age >= 45 && age <= 650, `возраст установки ${age}`);
    assert.equal(a.installTimeFileTime, String((BigInt(a.installDateUnix) + 11644473600n) * 10000000n));
    assert.match(a.volumeSerial, /^[0-9A-F]{16}$/);
    assert.match(a.diskSignature, /^[0-9A-F]{8}$/);
    assert.notEqual(a.diskSignature, '00000000');
    for (const key of [a.productId, a.sqmMachineId, a.hwProfileGuid, String(a.installDateUnix), a.volumeSerial, a.diskSignature]) seen.add(key);
  }
  assert.equal(seen.size, 3000, 'ни одного совпадения ни по одному полю');
});

test('серийник тома и подпись диска: два профиля не совпадают, дата создания на них не влияет', () => {
  const a = generateFingerprint(createSeededRng('vol-a'));
  const b = generateFingerprint(createSeededRng('vol-b'));
  assert.notDeepEqual(deriveVolumeIds(a), deriveVolumeIds(b));
  assert.equal(deriveWindowsIdentity(a, '2026-01-01T00:00:00.000Z').volumeSerial, deriveWindowsIdentity(a, '2027-01-01T00:00:00.000Z').volumeSerial);
});

test('сырая запись в том: только загрузочный сектор NTFS и его копия, с проверкой «NTFS» и чтением обратно', () => {
  const f = generateFingerprint(createSeededRng('vol-script'));
  const ids = deriveVolumeIds(f);
  const text = buildVolumeIdLines(ids).join('\r\n');
  assert.ok(text.includes(ids.volumeSerial) && text.includes(`SetDiskId $n '${ids.diskSignature}'`) && /uniqueid disk id=/.test(text) && /Boot.{1,3}BCD/.test(text) && /osdevice/.test(text));
  assert.match(text, /"NTFS {4}"/);
  assert.match(text, /0x48/);
  assert.match(text, /verify failed/);
  assert.ok(!/[^\r]\n/.test(text));
  for (const bad of [{ ...ids, volumeSerial: 'ZZ' }, { ...ids, diskSignature: '0'.repeat(8) }, { ...ids, diskSignature: "1'; calc" }]) {
    assert.throws(() => buildVolumeIdLines(bad), ProfileError);
  }
});

test('скрипт первого входа: часы по UTC, отпечатки из профиля, строка в COM1 без секретов; подложные значения отвергаются', () => {
  const f = generateFingerprint(createSeededRng('script'));
  const identity = deriveWindowsIdentity(f, '2026-12-13T00:00:00.000Z');
  const script = buildFirstBootScript(settings, identity, f, PROFILE);
  assert.match(script, /RealTimeIsUniversal[^\n]*-Value 1/);
  assert.ok(script.includes(identity.productId) && script.includes(identity.sqmMachineId) && script.includes(identity.hwProfileGuid));
  assert.match(script, /InstallDate[^\n]*-Value \d+/);
  assert.match(script, /tzutil \/s "W\. Europe Standard Time"/);
  assert.match(script, /COM1/);
  assert.match(script, /cmd \/c vol C:/);
  assert.ok(!/password|пароль/i.test(script));
  assert.ok(/\r\n/.test(script) && !/[^\r]\n/.test(script));
  for (const bad of [{ ...identity, productId: 'x; calc' }, { ...identity, sqmMachineId: "{'}" }, { ...identity, installTimeFileTime: '1; 2' }]) {
    assert.throws(() => buildFirstBootScript(settings, bad, f, PROFILE), ProfileError);
  }
  assert.throws(() => buildFirstBootScript({ ...settings, timeZone: 'UTC"; calc; "' }, identity, f, PROFILE), ProfileError);
});

test('Unattend.xml запускает скрипт с диска первого запуска, а не встроенную команду', () => {
  const xml = buildFirstBootAnswerFile(settings);
  assert.match(xml, /workbay-first-boot\.ps1/);
  assert.match(xml, /for %d in \(D E F G H I J K\)/);
});

// ---- ACL ----

test('права на папку данных: icacls массивом, наследование снято, одна запись пользователя, метка — только один раз', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbay-acl-'));
  const calls: Array<[string, readonly string[]]> = [];
  const run = async (file: string, args: readonly string[]) => {
    calls.push([file, args]);
  };
  assert.equal(await restrictToCurrentUser(dir, run, 'win32'), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![0], 'icacls.exe');
  assert.deepEqual(calls[0]![1].slice(0, 3), [dir, '/inheritance:r', '/grant:r']);
  assert.match(calls[0]![1][3]!, new RegExp(`^${os.userInfo().username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\(OI\\)\\(CI\\)F$`));
  await restrictToCurrentUser(dir, run, 'win32');
  assert.equal(calls.length, 1, 'повторно не выставляется');
  assert.equal(await restrictToCurrentUser(dir, run, 'linux'), false);
});

test('права: сбой icacls не ломает работу и метку не ставит', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbay-acl-'));
  const failing = async () => {
    throw new Error('denied');
  };
  assert.equal(await restrictToCurrentUser(dir, failing, 'win32'), false);
  let called = 0;
  await restrictToCurrentUser(dir, async () => { called++; }, 'win32');
  assert.equal(called, 1, 'после сбоя попытка повторяется');
});

// ---- логин прокси ----

const protector = {
  protect: async (plain: string) => `ENC(${Buffer.from(plain).toString('base64')})`,
  unprotect: async (cipher: string) => Buffer.from(cipher.slice(4, -1), 'base64').toString('utf8'),
};

test('profile.json: логин и пароль прокси только зашифрованными; старый файл с открытым логином читается', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workbay-store-'));
  const store = new ProfileStore(root, protector);
  const profile = await store.create({ name: 'A', proxyUrl: 'socks5://loginname:pass1234@203.0.113.7:1080', memoryMb: 4096, cpus: 2 });
  const file = path.join(root, 'profiles', profile.id, 'profile.json');
  const text = await readFile(file, 'utf8');
  assert.ok(!text.includes('loginname') && !text.includes('pass1234'));
  assert.ok(text.includes('usernameProtected') && text.includes('passwordProtected'));
  const back = await store.get(profile.id);
  assert.equal(back.proxy.username, 'loginname');
  assert.equal(back.proxy.password, 'pass1234');
  // формат прошлых версий: логин открытым текстом
  const legacy = JSON.parse(text);
  delete legacy.proxy.usernameProtected;
  legacy.proxy.username = 'oldlogin';
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(legacy));
  assert.equal((await store.get(profile.id)).proxy.username, 'oldlogin');
});

test('WORKBAY_PROXY_URL убирается из окружения сразу после чтения (в коде createRealDeps)', () => {
  const text = src('cli.ts');
  const read = text.indexOf('const defaultProxyUrl = process.env[PROXY_URL_ENV]');
  const drop = text.indexOf('delete process.env[PROXY_URL_ENV]');
  const connect = text.indexOf('await createServiceDeps(');
  assert.ok(read > 0 && drop > read && connect > drop, 'чтение → удаление → только потом запуск дочерних процессов');
});
