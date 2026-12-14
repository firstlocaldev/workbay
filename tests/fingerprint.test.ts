import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateFingerprint, generateUniqueFingerprint, type Fingerprint } from '../src/fingerprint.ts';
import { createSeededRng } from '../src/rng.ts';
import { HARDWARE_SETS } from '../src/fingerprint-data.ts';

const VIRTUALBOX_OUI = '080027';

test('один seed — один и тот же отпечаток', () => {
  const a = generateFingerprint(createSeededRng('seed-1'));
  const b = generateFingerprint(createSeededRng('seed-1'));
  assert.deepEqual(a, b);
  const c = generateFingerprint(createSeededRng('seed-2'));
  assert.notDeepEqual(a, c);
});

test('форматы полей', () => {
  for (let i = 0; i < 300; i++) {
    const f = generateFingerprint(createSeededRng(`f${i}`));
    assert.match(f.computerName, /^DESKTOP-[A-Z0-9]{7}$/);
    assert.match(f.mac, /^[0-9A-F]{12}$/);
    assert.ok(!f.mac.startsWith(VIRTUALBOX_OUI), 'OUI VirtualBox запрещён');
    const firstByte = parseInt(f.mac.slice(0, 2), 16);
    assert.equal(firstByte & 0b11, 0, 'MAC должен быть заводским одиночным');
    assert.match(f.systemUuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.match(f.userName, /^[A-Za-z][A-Za-z0-9]{2,19}$/);
    assert.ok(f.disk.serial.length > 0 && f.disk.serial.length <= 20);
    assert.ok(f.disk.model.length > 0 && f.disk.model.length <= 40);
    assert.ok(f.disk.firmware.length > 0 && f.disk.firmware.length <= 8);
    assert.match(f.bios.releaseDate, /^\d{2}\/\d{2}\/\d{4}$/);
    for (const v of [f.system.serial, f.board.serial, f.system.vendor, f.system.product, f.bios.version]) {
      assert.ok(v.length > 0);
      assert.doesNotMatch(v, /[\u0000-\u001f"']/);
    }
  }
});

test('согласованность: производитель, модель и BIOS из одного набора', () => {
  for (let i = 0; i < 300; i++) {
    const f = generateFingerprint(createSeededRng(`c${i}`));
    const set = HARDWARE_SETS.find((s) => s.id === f.hardwareSetId);
    assert.ok(set, 'набор должен существовать');
    assert.equal(f.system.vendor, set.system.vendor);
    assert.equal(f.system.product, set.system.product);
    assert.equal(f.board.product, set.board.product);
    assert.equal(f.bios.vendor, set.bios.vendor);
    assert.equal(f.bios.version, set.bios.version);
  }
});

test('наборов несколько и есть нужные производители', () => {
  const vendors = new Set(HARDWARE_SETS.map((s) => s.system.vendor.toLowerCase()));
  for (const need of ['dell', 'hp', 'lenovo', 'asus', 'micro-star']) {
    assert.ok([...vendors].some((v) => v.includes(need)), `нет производителя ${need}`);
  }
  assert.ok(HARDWARE_SETS.length >= 10);
  assert.equal(new Set(HARDWARE_SETS.map((s) => s.id)).size, HARDWARE_SETS.length, 'id наборов уникальны');
});

test('серийники в формате производителя', () => {
  const dell = HARDWARE_SETS.filter((s) => s.system.vendor.startsWith('Dell'));
  assert.ok(dell.length > 0);
  for (let i = 0; i < 100; i++) {
    const f = generateFingerprint(createSeededRng(`d${i}`));
    if (f.system.vendor.startsWith('Dell')) assert.match(f.system.serial, /^[0-9BCDFGHJKLMNPQRSTVWXYZ]{7}$/);
    if (f.system.vendor === 'HP') assert.match(f.system.serial, /^CZC[0-9A-Z]{7}$/);
    if (f.system.vendor === 'LENOVO') assert.match(f.system.serial, /^(PF|MJ)[0-9A-Z]{6}$/);
  }
});

test('1000 профилей: ни одного совпадения уникальных полей', () => {
  const taken: Fingerprint[] = [];
  for (let i = 0; i < 1000; i++) taken.push(generateUniqueFingerprint(createSeededRng(`u${i}`), taken));
  const fields: Array<(f: Fingerprint) => string> = [
    (f) => f.system.serial,
    (f) => f.board.serial,
    (f) => f.systemUuid,
    (f) => f.disk.serial,
    (f) => f.mac,
    (f) => f.computerName,
  ];
  for (const get of fields) {
    assert.equal(new Set(taken.map(get)).size, taken.length);
  }
});

test('при конфликте уникальных полей генерируется другой отпечаток', () => {
  const first = generateFingerprint(createSeededRng('same'));
  // тот же seed дал бы то же самое — функция обязана выйти из конфликта
  const second = generateUniqueFingerprint(createSeededRng('same'), [first]);
  assert.notEqual(second.system.serial, first.system.serial);
  assert.notEqual(second.mac, first.mac);
  assert.notEqual(second.computerName, first.computerName);
});

test('без seed отпечатки разные', () => {
  assert.notEqual(generateFingerprint().systemUuid, generateFingerprint().systemUuid);
});

test('справочник дисков укладывается в лимиты VirtualBox', async () => {
  const { DISK_MODELS } = await import('../src/fingerprint-data.ts');
  for (const d of DISK_MODELS) {
    assert.ok(d.model.length <= 40, d.model);
    assert.ok(d.firmware.length <= 8, d.model);
    assert.ok(d.serialTemplate.length <= 20, d.model);
  }
});
