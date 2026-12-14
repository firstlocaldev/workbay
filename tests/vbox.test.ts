import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VBoxOrchestrator } from '../src/vbox.ts';
import { parseMachineReadable, parseVmList } from '../src/vbox-parse.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { createSeededRng } from '../src/rng.ts';
import { ProfileError } from '../src/errors.ts';
import { FakeVBoxRunner, showVmInfo } from './helpers/fake-vbox.ts';

const fingerprint = generateFingerprint(createSeededRng('orchestrator'));
const options = { id: 'abc123', fingerprint, memoryMb: 8192, cpus: 4 };
const environment = { vboxManagePath: 'C:\\VBox\\VBoxManage.exe', version: '7.1.4', warnings: [] as string[] };
const orchestrator = (fake: FakeVBoxRunner) => new VBoxOrchestrator(fake, environment);

test('разбор machinereadable: значения в кавычках и без', () => {
  const map = parseMachineReadable('name="my vm"\nVMState="running"\nmemory=4096\n\nбез равно\n');
  assert.equal(map.get('name'), 'my vm');
  assert.equal(map.get('VMState'), 'running');
  assert.equal(map.get('memory'), '4096');
  assert.equal(map.size, 3);
});

test('разбор list vms: имена и uuid, мусорные строки пропускаются', () => {
  const names = parseVmList('"workbay-a" {11111111-2222-3333-4444-555555555555}\n"workbay-gw-a" {aaaaaaaa-2222-3333-4444-555555555555}\nпредупреждение\n');
  assert.deepEqual(names, ['workbay-a', 'workbay-gw-a']);
});

test('создание профиля: клон link, отпечаток и сеть — по порядку, только массивами; снимок clean позже, после первого запуска', async () => {
  const fake = new FakeVBoxRunner();
  await orchestrator(fake).createProfileVm(options, 'workbay-template', 'D:\\workbay\\vms');
  const lines = fake.lines;
  assert.match(lines[0]!, /^clonevm workbay-template --snapshot base --options link --name workbay-abc123 /);
  assert.ok(lines.some((l) => l.startsWith('modifyvm workbay-abc123 --memory 8192 --cpus 4 --nic1 intnet --intnet1 workbay-abc123')));
  assert.ok(lines.some((l) => l.startsWith('setextradata workbay-abc123 VBoxInternal/Devices/pcbios/0/Config/DmiSystemVendor')));
  assert.ok(!lines.some((l) => l.startsWith('snapshot')), 'снимок не берётся до первого запуска Windows');
  assert.ok(fake.calls.every((c) => Array.isArray(c)));
});

test('создание профиля: плохие данные отвергаются до первого вызова VirtualBox', async () => {
  const fake = new FakeVBoxRunner();
  await assert.rejects(orchestrator(fake).createProfileVm({ ...options, id: '..\\x' }, 'workbay-template', 'D:\\x'), ProfileError);
  await assert.rejects(orchestrator(fake).createProfileVm({ ...options, memoryMb: -1 }, 'workbay-template', 'D:\\x'), ProfileError);
  await assert.rejects(orchestrator(fake).createProfileVm(options, '--help', 'D:\\x'), ProfileError);
  assert.equal(fake.calls.length, 0);
});

test('шаблон: создание ВМ, диска и контроллера', async () => {
  const fake = new FakeVBoxRunner();
  await orchestrator(fake).createTemplateVm('D:\\workbay\\vms', { memoryMb: 4096, cpus: 2 }, 'D:\\workbay\\tpl.log');
  const lines = fake.lines;
  assert.match(lines[0]!, /^createvm --name workbay-template --ostype Windows10_64 --register --basefolder /);
  assert.ok(lines.some((l) => l.startsWith('modifyvm workbay-template --memory 4096 --cpus 2')));
  assert.ok(lines.some((l) => l.startsWith('createmedium disk --filename ')));
  assert.ok(lines.some((l) => l.startsWith('storagectl workbay-template ')));
  assert.ok(lines.some((l) => l.startsWith('storageattach workbay-template ')));
  // у шаблона сети нет; BIOS, не EFI (DMI-отпечатки действуют только на BIOS); без TPM
  assert.ok(lines.some((l) => l.includes('--nic1 none') && l.includes('--firmware bios')));
  assert.ok(!lines.some((l) => /tpm|efi/i.test(l)));
});

test('снимок clean берётся отдельной командой (после первого запуска Windows)', async () => {
  const fake = new FakeVBoxRunner();
  await orchestrator(fake).takeCleanSnapshot('abc123');
  assert.deepEqual(fake.calls, [['snapshot', 'workbay-abc123', 'take', 'clean']]);
});

test('список ВМ и работающих', async () => {
  const fake = new FakeVBoxRunner({
    'list vms': '"workbay-a" {11111111-2222-3333-4444-555555555555}\n"other" {aaaaaaaa-2222-3333-4444-555555555555}\n',
    'list runningvms': '"workbay-a" {11111111-2222-3333-4444-555555555555}\n',
  });
  const o = orchestrator(fake);
  assert.deepEqual(await o.listVmNames(), ['workbay-a', 'other']);
  assert.deepEqual(await o.listRunningVmNames(), ['workbay-a']);
  assert.deepEqual(fake.lines, ['list vms', 'list runningvms']);
});

test('состояние ВМ из showvminfo --machinereadable', async () => {
  const states: Array<[string, string]> = [['running', 'running'], ['poweroff', 'stopped'], ['saved', 'saved'], ['aborted', 'stopped'], ['paused', 'other']];
  for (const [raw, expected] of states) {
    const fake = new FakeVBoxRunner({ 'showvminfo workbay-a': showVmInfo('workbay-a', raw) });
    const info = await orchestrator(fake).getVmInfo('workbay-a');
    assert.equal(info.state, expected, raw);
    assert.equal(info.rawState, raw);
    assert.deepEqual(fake.calls[0], ['showvminfo', 'workbay-a', '--machinereadable']);
  }
});

test('showvminfo без состояния — понятная ошибка, а не молчаливое «выключен»', async () => {
  const fake = new FakeVBoxRunner({ 'showvminfo workbay-a': 'name="workbay-a"\n' });
  await assert.rejects(orchestrator(fake).getVmInfo('workbay-a'), ProfileError);
});

test('старт: gui и headless; запущенная ВМ второй раз не стартует', async () => {
  const fake = new FakeVBoxRunner({ 'showvminfo workbay-a': showVmInfo('workbay-a', 'poweroff') });
  const o = orchestrator(fake);
  assert.equal(await o.start('workbay-a', 'gui'), 'started');
  assert.equal(await o.start('workbay-a', 'headless'), 'started');
  assert.deepEqual(fake.calls.filter((c) => c[0] === 'startvm'), [['startvm', 'workbay-a', '--type', 'gui'], ['startvm', 'workbay-a', '--type', 'headless']]);

  const running = new FakeVBoxRunner({ 'showvminfo workbay-a': showVmInfo('workbay-a', 'running') });
  assert.equal(await orchestrator(running).start('workbay-a', 'gui'), 'already-running');
  assert.equal(running.calls.filter((c) => c[0] === 'startvm').length, 0);
});

test('discardSavedState: discardstate по безопасному имени ВМ', async () => {
  const fake = new FakeVBoxRunner();
  const o = orchestrator(fake);
  await o.discardSavedState('workbay-gw-a');
  assert.deepEqual(fake.calls, [['discardstate', 'workbay-gw-a']]);
  await assert.rejects(o.discardSavedState('--bad'), ProfileError);
});

test('остановка: savestate и poweroff', async () => {
  const fake = new FakeVBoxRunner();
  const o = orchestrator(fake);
  await o.stop('workbay-a', 'save');
  await o.stop('workbay-a', 'poweroff');
  assert.deepEqual(fake.calls, [['controlvm', 'workbay-a', 'savestate'], ['controlvm', 'workbay-a', 'poweroff']]);
});

test('сброс: работающий профиль сначала выключается, потом откат на clean', async () => {
  const fake = new FakeVBoxRunner({ 'showvminfo workbay-abc123': showVmInfo('workbay-abc123', 'running') });
  await orchestrator(fake).resetProfile('abc123');
  assert.deepEqual(fake.calls.filter((c) => c[0] !== 'showvminfo'), [['controlvm', 'workbay-abc123', 'poweroff'], ['snapshot', 'workbay-abc123', 'restore', 'clean']]);
});

test('сброс выключенного профиля — только откат', async () => {
  const fake = new FakeVBoxRunner({ 'showvminfo workbay-abc123': showVmInfo('workbay-abc123', 'poweroff') });
  await orchestrator(fake).resetProfile('abc123');
  assert.deepEqual(fake.calls.filter((c) => c[0] !== 'showvminfo'), [['snapshot', 'workbay-abc123', 'restore', 'clean']]);
});

test('удаление: обе ВМ, работающая сначала выключается', async () => {
  const fake = new FakeVBoxRunner({
    'list vms': '"workbay-abc123" {11111111-2222-3333-4444-555555555555}\n"workbay-gw-abc123" {aaaaaaaa-2222-3333-4444-555555555555}\n',
    'list runningvms': '"workbay-gw-abc123" {aaaaaaaa-2222-3333-4444-555555555555}\n',
  });
  await orchestrator(fake).deleteProfileVms('abc123');
  assert.deepEqual(fake.calls.filter((c) => c[0] !== 'list'), [
    ['unregistervm', 'workbay-abc123', '--delete'],
    ['controlvm', 'workbay-gw-abc123', 'poweroff'],
    ['unregistervm', 'workbay-gw-abc123', '--delete'],
  ]);
});

test('удаление: ВМ, которой нет в VirtualBox, пропускается без ошибки', async () => {
  const fake = new FakeVBoxRunner({ 'list vms': '"workbay-abc123" {11111111-2222-3333-4444-555555555555}\n' });
  await orchestrator(fake).deleteProfileVms('abc123');
  assert.deepEqual(fake.calls.filter((c) => c[0] === 'unregistervm'), [['unregistervm', 'workbay-abc123', '--delete']]);
});

test('проверка сети профиля: только внутренняя сеть своего шлюза', async () => {
  const good = new FakeVBoxRunner({ 'showvminfo workbay-abc123': showVmInfo('workbay-abc123', 'poweroff', [['intnet', 'workbay-abc123']]) });
  await orchestrator(good).verifyProfileIsolation('abc123');

  const nat = new FakeVBoxRunner({ 'showvminfo workbay-abc123': showVmInfo('workbay-abc123', 'poweroff', [['nat']]) });
  await assert.rejects(orchestrator(nat).verifyProfileIsolation('abc123'), /сет/i);

  const second = new FakeVBoxRunner({ 'showvminfo workbay-abc123': showVmInfo('workbay-abc123', 'poweroff', [['intnet', 'workbay-abc123'], ['bridged']]) });
  await assert.rejects(orchestrator(second).verifyProfileIsolation('abc123'), ProfileError);

  const foreign = new FakeVBoxRunner({ 'showvminfo workbay-abc123': showVmInfo('workbay-abc123', 'poweroff', [['intnet', 'workbay-zzz']]) });
  await assert.rejects(orchestrator(foreign).verifyProfileIsolation('abc123'), ProfileError);
});

test('имя ВМ с кавычками, пробелом-опцией или дефисом в начале отвергается до вызова', async () => {
  const fake = new FakeVBoxRunner();
  const o = orchestrator(fake);
  for (const bad of ['--help', '-x', 'a" & calc', 'a\nb', '', '..\\x']) {
    await assert.rejects(o.start(bad, 'gui'), ProfileError, bad);
    await assert.rejects(o.stop(bad, 'poweroff'), ProfileError, bad);
    await assert.rejects(o.getVmInfo(bad), ProfileError, bad);
  }
  assert.equal(fake.calls.length, 0);
});

test('ошибка VirtualBox наружу уходит русским текстом без аргументов', async () => {
  const fake = new FakeVBoxRunner({}, ['controlvm']);
  await assert.rejects(orchestrator(fake).stop('workbay-a', 'poweroff'), (e: unknown) => e instanceof ProfileError && /VirtualBox/.test(e.message) && !e.message.includes('workbay-a'));
});
