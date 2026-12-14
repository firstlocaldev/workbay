import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProfileError } from '../src/errors.ts';
import { VBoxOrchestrator } from '../src/vbox.ts';
import { importApplianceArgs } from '../src/vbox-commands.ts';
import { FakeVBoxRunner } from './helpers/fake-vbox.ts';

const OVA = 'D:\\Images\\Ubuntu 24.ova';

test('import: аргументы массивом, имя ВМ и папка заданы, путь с пробелом не режется', () => {
  assert.deepEqual(importApplianceArgs(OVA, 'workbay-template-abc12345', 'D:\\workbay\\vms'),
    ['import', OVA, '--vsys', '0', '--vmname', 'workbay-template-abc12345', '--basefolder', 'D:\\workbay\\vms']);
});

test('import: путь не .ova, не полный, опция, управляющие знаки; имя ВМ не образ — отказ', () => {
  const bad = (fn: () => unknown) => assert.throws(fn, (e: unknown) => e instanceof ProfileError);
  for (const ova of ['D:\\a.zip', 'a.ova', '-evil.ova', '--vsys.ova', 'D:\\a\u0000.ova', 'D:\\a.ova\n', '']) bad(() => importApplianceArgs(ova, 'workbay-template-x1', 'D:\\vms'));
  for (const name of ['my-vm', 'workbay-abc1234567', '--x', 'workbay-template-', 'workbay-template-A']) bad(() => importApplianceArgs(OVA, name, 'D:\\vms'));
  bad(() => importApplianceArgs(OVA, 'workbay-template-x1', '-folder'));
});

test('оркестратор: импорт, настройки скрытия гипервизора, снимок base; удаление только своего образа', async () => {
  const runner = new FakeVBoxRunner();
  const vbox = new VBoxOrchestrator(runner, { vboxManagePath: 'x', version: '7.1.4', warnings: [] });
  await vbox.importAppliance(OVA, 'workbay-template-lin1', 'D:\\vms');
  await vbox.takeBaseSnapshot('workbay-template-lin1');
  await vbox.deleteImageVm('workbay-template-lin1');
  assert.deepEqual(runner.lines, [
    `import ${OVA} --vsys 0 --vmname workbay-template-lin1 --basefolder D:\\vms`,
    'modifyvm workbay-template-lin1 --paravirt-provider none --rtc-use-utc on',
    'snapshot workbay-template-lin1 take base',
    'unregistervm workbay-template-lin1 --delete',
  ]);
  const before = runner.calls.length;
  for (const name of ['my-vm', 'workbay-abc1234567', '--x']) {
    await assert.rejects(vbox.deleteImageVm(name), (e: unknown) => e instanceof ProfileError);
  }
  assert.equal(runner.calls.length, before);
});
