import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProfileError } from '../src/errors.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { acpiOemFor, HARDWARE_SETS } from '../src/fingerprint-data.ts';
import { createSeededRng } from '../src/rng.ts';
import { buildProfileVmCommands, dvdMediumArgs } from '../src/vbox-commands.ts';
import { buildGuestRegistryLines, guestBiosStrings } from '../src/guest-registry-script.ts';

const options = (seed: string) => ({ id: 'abc123', fingerprint: generateFingerprint(createSeededRng(seed)), memoryMb: 8192, cpus: 4 });
const extra = (seed: string) => new Map(buildProfileVmCommands(options(seed)).filter((c) => c[0] === 'setextradata').map((c) => [c[2]!, c[3]!]));

test('DMI-строки VirtualBox (vboxVer_/vboxRev_) заменены на пустые', () => {
  const data = extra('ad1');
  assert.equal(data.get('VBoxInternal/Devices/pcbios/0/Config/DmiOEMVBoxVer'), '<EMPTY>');
  assert.equal(data.get('VBoxInternal/Devices/pcbios/0/Config/DmiOEMVBoxRev'), '<EMPTY>');
});

test('ACPI: заголовки по производителю набора, не «VBOX»; OEM ID ровно 6 знаков, остальное 4', () => {
  for (let i = 0; i < 60; i++) {
    const o = options(`acpi-${i}`);
    const data = new Map(buildProfileVmCommands(o).filter((c) => c[0] === 'setextradata').map((c) => [c[2]!, c[3]!]));
    const get = (k: string) => data.get(`VBoxInternal/Devices/acpi/0/Config/${k}`)!;
    assert.equal(get('AcpiOemId').length, 6);
    assert.equal(get('AcpiCreatorId').length, 4);
    assert.equal(get('AcpiOemTabId').length, 4);
    assert.deepEqual([get('AcpiOemId').trim(), get('AcpiCreatorId'), get('AcpiOemTabId')], (({ oemId, creatorId, oemTabId }) => [oemId, creatorId, oemTabId])(acpiOemFor(o.fingerprint.system.vendor)));
    assert.ok(!/vbox/i.test(get('AcpiOemId') + get('AcpiCreatorId') + get('AcpiOemTabId')));
  }
});

test('справочник ACPI: известные производители и запасной вариант; все значения нужной длины', () => {
  assert.equal(acpiOemFor('Dell Inc.').oemId, 'DELL');
  assert.equal(acpiOemFor('HP').oemId, 'HPQOEM');
  assert.equal(acpiOemFor('LENOVO').oemId, 'LENOVO');
  assert.equal(acpiOemFor('Acer').oemId, 'ACRSYS');
  assert.equal(acpiOemFor('Micro-Star International Co., Ltd.').oemId, 'ALASKA');
  assert.equal(acpiOemFor('HPE Something').oemId, 'ALASKA', 'префикс «hp» не должен цеплять чужие названия');
  for (const set of HARDWARE_SETS) {
    const a = acpiOemFor(set.system.vendor);
    assert.ok(a.oemId.length <= 6 && a.creatorId.length === 4 && a.oemTabId.length === 4, set.id);
  }
});

test('привод на время первого запуска — настоящая модель; после первого запуска привод можно убрать совсем', () => {
  const data = extra('ad2');
  assert.equal(data.get('VBoxInternal/Devices/ahci/0/Config/Port1/ATAPIVendorId'), 'HL-DT-ST');
  assert.ok(data.get('VBoxInternal/Devices/ahci/0/Config/Port1/ATAPIProductId')!.length <= 16);
  assert.ok(data.get('VBoxInternal/Devices/ahci/0/Config/Port1/ATAPIRevision')!.length <= 4);
  const remove = dvdMediumArgs('workbay-abc123', { controller: 'SATA', port: 1, device: 0 }, 'none');
  assert.deepEqual(remove.slice(-2), ['--medium', 'none']);
  assert.throws(() => dvdMediumArgs('workbay-abc123', { controller: 'SATA', port: 1, device: 0 }, 'no ne'), ProfileError);
});

test('ресурсы как у обычного ПК: видеопамять 128 МБ, IO-APIC включён; ядра и память остаются из расчёта по хосту', () => {
  const modify = buildProfileVmCommands(options('ad3')).find((c) => c[0] === 'modifyvm')!;
  const at = (k: string) => modify[modify.indexOf(k) + 1];
  assert.equal(at('--vram'), '128');
  assert.equal(at('--ioapic'), 'on');
  assert.equal(at('--memory'), '8192');
  assert.equal(at('--cpus'), '4');
});

test('реестр гостя: строки BIOS из отпечатка, без VBOX/VirtualBox; задача при запуске системы; подложные значения отвергаются', () => {
  for (let i = 0; i < 40; i++) {
    const f = generateFingerprint(createSeededRng(`reg-${i}`));
    const strings = guestBiosStrings(f);
    const lines = buildGuestRegistryLines(f).join('\r\n');
    const encoded = /FromBase64String\('([^']+)'\)/.exec(lines)![1]!;
    const text = lines + '\r\n' + Buffer.from(encoded, 'base64').toString('utf8');
    assert.ok(!/vbox|virtualbox|oracle/i.test(text), 'в скрипте нет следов VirtualBox');
    assert.match(text, /SeRestorePrivilege/);
    assert.ok(text.includes(strings.systemBiosVersion[0]!) && text.includes(strings.systemBiosDate));
    assert.match(strings.systemBiosDate, /^\d{2}\/\d{2}\/\d{2}$/);
    assert.match(text, /\/sc onstart \/ru SYSTEM/);
    assert.match(text, /HARDWARE\\DESCRIPTION\\System/);
    assert.ok(!/[^\r]\n/.test(text));
  }
  const f = generateFingerprint(createSeededRng('reg-bad'));
  assert.throws(() => guestBiosStrings({ ...f, bios: { ...f.bios, releaseDate: "1'; calc" } }), ProfileError);
  assert.throws(() => guestBiosStrings({ ...f, bios: { ...f.bios, version: "x'; calc; '" } }), ProfileError);
});
