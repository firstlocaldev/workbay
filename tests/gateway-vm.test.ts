import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VBoxOrchestrator } from '../src/vbox.ts';
import { ProfileError } from '../src/errors.ts';
import type { VBoxCommandRunner } from '../src/vbox-runner.ts';
import { FakeVBoxRunner } from './helpers/fake-vbox.ts';

const environment = { vboxManagePath: 'C:\\VBox\\VBoxManage.exe', version: '7.1.4', warnings: [] as string[] };
const orchestrator = (runner: VBoxCommandRunner) => new VBoxOrchestrator(runner, environment);

const options = {
  id: 'abc123',
  alpineIso: 'D:\\workbay\\cache\\alpine.iso',
  baseIso: 'D:\\workbay\\cache\\base.iso',
  baseFolder: 'D:\\workbay\\vms',
  logFile: 'D:\\workbay\\profiles\\abc123\\gateway-console.log',
};
const seed = 'D:\\workbay\\profiles\\abc123\\workbay-gw-seed.iso';

test('шлюз: ровно те команды, что проверены вживую (NAT, intnet, COM1 в файл, два ISO, seed не подключён)', async () => {
  const fake = new FakeVBoxRunner();
  await orchestrator(fake).createGatewayVm(options);
  assert.deepEqual(fake.calls, [
    ['createvm', '--name', 'workbay-gw-abc123', '--ostype', 'Linux26_64', '--register', '--basefolder', 'D:\\workbay\\vms'],
    [
      'modifyvm', 'workbay-gw-abc123', '--memory', '256', '--cpus', '1', '--boot1', 'dvd', '--boot2', 'none', '--boot3', 'none', '--boot4', 'none',
      '--nic1', 'nat', '--cable-connected1', 'on', '--nic2', 'intnet', '--intnet2', 'workbay-abc123', '--cable-connected2', 'on',
      '--uart1', '0x3F8', '4', '--uart-mode1', 'file', options.logFile,
      '--audio-enabled', 'off', '--usb-ohci', 'off', '--usb-ehci', 'off', '--usb-xhci', 'off',
    ],
    ['storagectl', 'workbay-gw-abc123', '--name', 'IDE', '--add', 'ide'],
    ['storageattach', 'workbay-gw-abc123', '--storagectl', 'IDE', '--port', '0', '--device', '0', '--type', 'dvddrive', '--medium', options.alpineIso],
    ['storageattach', 'workbay-gw-abc123', '--storagectl', 'IDE', '--port', '0', '--device', '1', '--type', 'dvddrive', '--medium', options.baseIso],
  ]);
  assert.ok(!fake.lines.some((l) => l.includes('nat-localhostreachable')), 'доступ из NAT к localhost хоста не открываем');
});

test('сбой при создании шлюза: ВМ снимается с регистрации, ошибка пробрасывается', async () => {
  const fake = new FakeVBoxRunner({}, ['storagectl']);
  await assert.rejects(orchestrator(fake).createGatewayVm(options), ProfileError);
  assert.deepEqual(fake.calls.at(-1), ['unregistervm', 'workbay-gw-abc123', '--delete']);
});

test('ISO шлюза: опция, относительный путь и не-.iso отвергаются до первого вызова VirtualBox', async () => {
  for (const bad of ['--evil', 'alpine.iso', 'D:\\x\\alpine.vdi', '-D:\\x.iso']) {
    const fake = new FakeVBoxRunner();
    await assert.rejects(orchestrator(fake).createGatewayVm({ ...options, alpineIso: bad }), ProfileError, bad);
    await assert.rejects(orchestrator(fake).createGatewayVm({ ...options, baseIso: bad }), ProfileError, bad);
    assert.equal(fake.calls.length, 0, bad);
  }
});

test('seed подключается в IDE 1:0, отдельным слотом от Alpine и базы', async () => {
  const fake = new FakeVBoxRunner();
  await orchestrator(fake).attachGatewaySeed('abc123', seed);
  assert.deepEqual(fake.calls, [['storageattach', 'workbay-gw-abc123', '--storagectl', 'IDE', '--port', '1', '--device', '0', '--type', 'dvddrive', '--medium', seed]]);
});

test('seed извлекается без force; ISO закрывается в реестре VirtualBox', async () => {
  const fake = new FakeVBoxRunner();
  assert.equal(await orchestrator(fake).detachGatewaySeed('abc123', seed), 'plain');
  assert.deepEqual(fake.calls, [
    ['storageattach', 'workbay-gw-abc123', '--storagectl', 'IDE', '--port', '1', '--device', '0', '--type', 'dvddrive', '--medium', 'emptydrive'],
    ['closemedium', 'dvd', seed],
  ]);
});

test('seed: VirtualBox отказал извлечь — повтор с --forceunmount, результат «forced»', async () => {
  const calls: string[][] = [];
  const runner: VBoxCommandRunner = {
    run: async (args) => {
      calls.push([...args]);
      if (args[0] === 'storageattach' && !args.includes('--forceunmount')) throw new ProfileError('vbox-failed', 'отказ');
      return '';
    },
  };
  assert.equal(await orchestrator(runner).detachGatewaySeed('abc123', seed), 'forced');
  assert.ok(calls[1]!.includes('--forceunmount'));
});

test('seed: извлечь не удалось вовсе — ошибка (хост остановит шлюз и удалит файл)', async () => {
  const runner: VBoxCommandRunner = {
    run: async () => {
      throw new ProfileError('vbox-failed', 'отказ');
    },
  };
  await assert.rejects(orchestrator(runner).detachGatewaySeed('abc123', seed), ProfileError);
});

test('seed: опция вместо пути и чужой id отвергаются до вызова VirtualBox', async () => {
  const fake = new FakeVBoxRunner();
  await assert.rejects(orchestrator(fake).attachGatewaySeed('abc123', '--medium'), ProfileError);
  await assert.rejects(orchestrator(fake).attachGatewaySeed('..\\x', seed), ProfileError);
  await assert.rejects(orchestrator(fake).detachGatewaySeed('abc123', 'seed.txt'), ProfileError);
  assert.equal(fake.calls.length, 0);
});
