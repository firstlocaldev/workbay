import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VBoxRunner, vboxErrorDetail, type ExecFileFn } from '../src/vbox-runner.ts';
import { ProfileError } from '../src/errors.ts';

test('аргументы уходят в execFile массивом, без shell, как есть', async () => {
  const calls: Array<{ file: string; args: readonly string[]; opts: { shell?: unknown } }> = [];
  const fake: ExecFileFn = async (file, args, opts) => {
    calls.push({ file, args, opts });
    return { stdout: 'ok', stderr: '' };
  };
  const runner = new VBoxRunner('C:\\VBox\\VBoxManage.exe', fake);
  const evil = 'x" & calc.exe ; | del /q * \n--nic1 nat';
  const out = await runner.run(['setextradata', 'workbay-a', 'k', evil]);
  assert.equal(out, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.file, 'C:\\VBox\\VBoxManage.exe');
  assert.deepEqual(calls[0]!.args, ['setextradata', 'workbay-a', 'k', evil]);
  assert.notEqual(calls[0]!.opts.shell, true);
});

test('ошибка запуска превращается в понятное сообщение', async () => {
  const fake: ExecFileFn = async () => {
    throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
  };
  const runner = new VBoxRunner('C:\\nope.exe', fake);
  await assert.rejects(runner.run(['list', 'vms']), (e: unknown) => e instanceof ProfileError && /VirtualBox/.test(e.message));
});

test('пустой список аргументов отвергается', async () => {
  const runner = new VBoxRunner('x', async () => ({ stdout: '', stderr: '' }));
  await assert.rejects(runner.run([]), ProfileError);
});

test('vboxErrorDetail: причина из ответа VirtualBox, значения аргументов вырезаны', () => {
  const stderr = 'VBoxManage.exe: error: Failed to open session for VM secret-pass-123\r\nVBoxManage.exe: error: Details: code E_FAIL\r\nContext: "x"';
  const detail = vboxErrorDetail(stderr, ['startvm', 'secret-pass-123', '--type', 'headless']);
  assert.equal(detail, 'Failed to open session for VM … Details: code E_FAIL');
  assert.equal(vboxErrorDetail('', ['startvm']), '');
  assert.ok(vboxErrorDetail(`error: ${'x'.repeat(500)}`, ['a']).length <= 301);
});

test('VBoxRunner: текст ошибки содержит ответ VirtualBox', async () => {
  const runner = new VBoxRunner('vbox', async () => { throw Object.assign(new Error('fail'), { stderr: 'VBoxManage.exe: error: VT-x is not available' }); });
  await assert.rejects(runner.run(['startvm', 'vm1']), /Ответ VirtualBox: VT-x is not available/);
});
