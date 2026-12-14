import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildProfileVmCommands, cloneFromTemplateArgs, extraDataValue } from '../src/vbox-commands.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { createSeededRng } from '../src/rng.ts';
import { HARDWARE_SETS } from '../src/fingerprint-data.ts';
import { ProfileError } from '../src/errors.ts';

const fingerprint = generateFingerprint(createSeededRng('vbox'));
const options = { id: 'abc123', fingerprint, memoryMb: 8192, cpus: 4 };

const flat = (cmds: string[][]): string[] => cmds.flat();

test('clonevm делает связанную копию шаблона (link)', () => {
  const args = cloneFromTemplateArgs('workbay-template', 'workbay-template-snap', 'abc123', 'D:\\workbay\\profiles\\abc123');
  assert.equal(args[0], 'clonevm');
  assert.equal(args[1], 'workbay-template');
  assert.equal(args[args.indexOf('--options') + 1], 'link');
  assert.equal(args[args.indexOf('--name') + 1], 'workbay-abc123');
  assert.equal(args[args.indexOf('--snapshot') + 1], 'workbay-template-snap');
  assert.equal(args[args.indexOf('--basefolder') + 1], 'D:\\workbay\\profiles\\abc123');
  assert.ok(args.includes('--register'));
});

test('clonevm: имя шаблона не может быть опцией', () => {
  assert.throws(() => cloneFromTemplateArgs('--help', 'snap', 'abc123', 'D:\\x'), ProfileError);
  assert.throws(() => cloneFromTemplateArgs('tpl', '-x', 'abc123', 'D:\\x'), ProfileError);
  assert.throws(() => cloneFromTemplateArgs('tpl', 'snap', '..\\x', 'D:\\x'), ProfileError);
});

test('modifyvm: один адаптер — intnet workbay-<id>, остальные выключены', () => {
  const cmds = buildProfileVmCommands(options);
  const modify = cmds.find((c) => c[0] === 'modifyvm');
  assert.ok(modify);
  const at = (k: string) => modify[modify.indexOf(k) + 1];
  assert.equal(modify[1], 'workbay-abc123');
  assert.equal(at('--nic1'), 'intnet');
  assert.equal(at('--intnet1'), 'workbay-abc123');
  assert.equal(at('--macaddress1'), fingerprint.mac);
  for (let n = 2; n <= 8; n++) assert.equal(at(`--nic${n}`), 'none');
  assert.equal(at('--memory'), '8192');
  assert.equal(at('--cpus'), '4');
});

test('нет NAT, моста, host-only и прочих внешних сетей', () => {
  const all = flat(buildProfileVmCommands(options)).map((a) => a.toLowerCase());
  for (const forbidden of ['nat', 'natnetwork', 'bridged', 'hostonly', 'generic', 'cloud']) {
    assert.ok(!all.includes(forbidden), `в аргументах есть ${forbidden}`);
  }
  assert.ok(!all.some((a) => a.startsWith('--natpf') || a.startsWith('--nat-') || a.startsWith('--bridgeadapter') || a.startsWith('--hostonlyadapter')));
});

test('extradata DMI из отпечатка', () => {
  const cmds = buildProfileVmCommands(options).filter((c) => c[0] === 'setextradata');
  const data = new Map(cmds.map((c) => [c[2], c[3]]));
  const dmi = (k: string) => data.get(`VBoxInternal/Devices/pcbios/0/Config/${k}`);
  assert.equal(dmi('DmiSystemVendor'), fingerprint.system.vendor);
  assert.equal(dmi('DmiSystemProduct'), fingerprint.system.product);
  assert.equal(dmi('DmiSystemSerial'), fingerprint.system.serial);
  assert.equal(dmi('DmiSystemUuid'), fingerprint.systemUuid);
  assert.equal(dmi('DmiBoardSerial'), fingerprint.board.serial);
  assert.equal(dmi('DmiBIOSVendor'), fingerprint.bios.vendor);
  assert.equal(dmi('DmiBIOSVersion'), fingerprint.bios.version);
  assert.equal(dmi('DmiBIOSReleaseDate'), fingerprint.bios.releaseDate);
  for (const c of cmds) assert.equal(c[1], 'workbay-abc123');
});

test('extradata диска ahci Port0: серийник, модель, прошивка', () => {
  const cmds = buildProfileVmCommands(options).filter((c) => c[0] === 'setextradata');
  const data = new Map(cmds.map((c) => [c[2], c[3]]));
  const port = (k: string) => data.get(`VBoxInternal/Devices/ahci/0/Config/Port0/${k}`);
  assert.equal(port('SerialNumber'), fingerprint.disk.serial);
  assert.equal(port('ModelNumber'), fingerprint.disk.model);
  assert.equal(port('FirmwareRevision'), fingerprint.disk.firmware);
});

test('плохой id отвергается до сборки команд', () => {
  for (const id of ['..\\..\\x', 'a b', '--nic1', '']) {
    assert.throws(() => buildProfileVmCommands({ ...options, id }), ProfileError);
  }
});

test('значения с управляющими символами отвергаются', () => {
  const evil = { ...fingerprint, system: { ...fingerprint.system, serial: 'A\nB' } };
  assert.throws(() => buildProfileVmCommands({ ...options, fingerprint: evil }), ProfileError);
});

test('память и ядра: границы', () => {
  assert.throws(() => buildProfileVmCommands({ ...options, memoryMb: 0 }), ProfileError);
  assert.throws(() => buildProfileVmCommands({ ...options, memoryMb: -1 }), ProfileError);
  assert.throws(() => buildProfileVmCommands({ ...options, cpus: 0 }), ProfileError);
  assert.throws(() => buildProfileVmCommands({ ...options, memoryMb: 1.5 }), ProfileError);
});

test('исходники не используют оболочку: только execFile без shell', () => {
  for (const file of ['vbox-runner.ts', 'vbox-commands.ts', 'dpapi.ts', 'profile-store.ts']) {
    const src = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\bexec\s*\(|execSync|shell\s*:\s*true|execFileSync/, file);
  }
});

test('любой набор железа и отпечаток проходят в команды VBoxManage (без отказа на редком наборе)', () => {
  for (let i = 0; i < 500; i++) {
    const fp = generateFingerprint(createSeededRng(`all-sets-${i}`));
    assert.doesNotThrow(() => buildProfileVmCommands({ id: 'abc123', fingerprint: fp, memoryMb: 8192, cpus: 4 }), fp.system.product);
  }
  for (const set of HARDWARE_SETS) {
    for (const v of [...Object.values(set.system), ...Object.values(set.board), ...Object.values(set.bios)]) {
      assert.ok(typeof v !== 'string' || !v.startsWith('-'), `значение начинается с дефиса: ${v}`);
    }
  }
});

test('DMI: значения из одних цифр идут строкой (иначе VERR_CFGM_NOT_STRING у плат HP «8715»), номера выпуска BIOS — числом', () => {
  const pcbios = 'VBoxInternal/Devices/pcbios/0/Config';
  assert.equal(extraDataValue(`${pcbios}/DmiBoardProduct`, '8715'), 'string:8715');
  assert.equal(extraDataValue(`${pcbios}/DmiSystemSerial`, '0x1F'), 'string:0x1F');
  assert.equal(extraDataValue(`${pcbios}/DmiBoardProduct`, 'PRIME B450M-K II'), 'PRIME B450M-K II');
  assert.equal(extraDataValue(`${pcbios}/DmiBIOSReleaseMajor`, '5'), '5');
  assert.equal(extraDataValue(`${pcbios}/DmiOEMVBoxVer`, '<EMPTY>'), '<EMPTY>');
});
