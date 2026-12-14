import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkEnvironment, locateVBoxManage, parseVBoxVersion, HYPERV_WARNING } from '../src/vbox-environment.ts';
import { ProfileError } from '../src/errors.ts';
import { FakeVBoxRunner } from './helpers/fake-vbox.ts';

const existsOnly = (...paths: string[]) => async (p: string) => paths.includes(p);

test('VBoxManage ищется в Program Files из окружения', async () => {
  const found = await locateVBoxManage(existsOnly('D:\\Apps\\Oracle\\VirtualBox\\VBoxManage.exe'), { ProgramFiles: 'D:\\Apps' });
  assert.equal(found, 'D:\\Apps\\Oracle\\VirtualBox\\VBoxManage.exe');
});

test('VBoxManage ищется в стандартном месте и в PATH', async () => {
  const standard = await locateVBoxManage(existsOnly('C:\\Program Files\\Oracle\\VirtualBox\\VBoxManage.exe'), {});
  assert.equal(standard, 'C:\\Program Files\\Oracle\\VirtualBox\\VBoxManage.exe');
  const viaPath = await locateVBoxManage(existsOnly('E:\\tools\\VBoxManage.exe'), { PATH: 'C:\\Windows;E:\\tools' });
  assert.equal(viaPath, 'E:\\tools\\VBoxManage.exe');
});

test('нет VirtualBox — понятная ошибка с советом', async () => {
  await assert.rejects(locateVBoxManage(existsOnly(), { PATH: 'C:\\Windows' }), (e: unknown) => e instanceof ProfileError && e.code === 'no-virtualbox' && /Установите/.test(e.message));
});

test('версия: 7.x принимается, остальное — отказ', () => {
  assert.equal(parseVBoxVersion('7.1.4r165100\n'), '7.1.4');
  assert.equal(parseVBoxVersion('7.0.20_Ubuntur163906'), '7.0.20');
  assert.throws(() => parseVBoxVersion('6.1.50r161033'), (e: unknown) => e instanceof ProfileError && /7/.test(e.message));
  assert.throws(() => parseVBoxVersion('8.0.0'), ProfileError);
  assert.throws(() => parseVBoxVersion('мусор'), ProfileError);
});

test('Hyper-V включён — предупреждение, не ошибка', async () => {
  const fake = new FakeVBoxRunner({ '--version': '7.1.4r165100\n' });
  const report = await checkEnvironment(fake, 'C:\\VBox\\VBoxManage.exe', async () => true);
  assert.equal(report.version, '7.1.4');
  assert.deepEqual(report.warnings, [HYPERV_WARNING]);
  assert.match(HYPERV_WARNING, /медленно или ронять компьютер/);
});

test('Hyper-V выключен или не определился — без предупреждений', async () => {
  const fake = new FakeVBoxRunner({ '--version': '7.1.4r165100\n' });
  assert.deepEqual((await checkEnvironment(fake, 'x', async () => false)).warnings, []);
  assert.deepEqual((await checkEnvironment(fake, 'x', async () => { throw new Error('нет powershell'); })).warnings, []);
});

test('старая версия VirtualBox — ошибка при проверке окружения', async () => {
  const fake = new FakeVBoxRunner({ '--version': '6.1.50r161033\n' });
  await assert.rejects(checkEnvironment(fake, 'x', async () => false), ProfileError);
});
