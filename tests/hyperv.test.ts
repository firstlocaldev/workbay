import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HYPERV_CANCELLED, HYPERV_OFF_DONE, HYPERV_OFF_SCRIPT, HyperVSwitch, hyperVOffInvocation, type RunElevated } from '../src/hyperv.ts';
import { ProfileError } from '../src/errors.ts';
import { checkEnvironment, HYPERV_WARNING } from '../src/vbox-environment.ts';
import { EXIT_CANCELLED } from '../src/virtualbox-installer.ts';
import { FakeVBoxRunner } from './helpers/fake-vbox.ts';

// Кнопка «Выключить Hyper-V»: какие команды формируются (живьём не запускается) и как обрабатывается отказ Windows.

const ROOT = 'C:\\Windows';

function decode(args: readonly string[]): string {
  const index = args.indexOf('-EncodedCommand');
  assert.ok(index >= 0 && index === args.length - 1 - 0 || index === args.length - 2, 'закодированная команда есть');
  return Buffer.from(args[index + 1]!, 'base64').toString('utf16le');
}

test('команда: PowerShell Windows из System32, скрытое окно, без запроса ввода; скрипт закодирован и совпадает с постоянным', () => {
  const { file, args } = hyperVOffInvocation(ROOT);
  assert.equal(file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  for (const flag of ['-NoProfile', '-NonInteractive']) assert.ok(args.includes(flag), flag);
  const style = args.indexOf('-WindowStyle');
  assert.ok(style >= 0 && args[style + 1] === 'Hidden', 'окно скрыто');
  assert.equal(decode(args), HYPERV_OFF_SCRIPT);
  assert.ok(!args.includes('-Command'), 'скрипт не передаётся открытым текстом');
  assert.ok(args.every((arg) => !/[\s"']/.test(arg)), 'ни пробелов, ни кавычек в аргументах: нечего экранировать');
});

test('скрипт: bcdedit выключает запуск гипервизора, затем реестр HypervisorEnforcedCodeIntegrity Enabled=0; сбой первого шага — выход с его кодом', () => {
  assert.match(HYPERV_OFF_SCRIPT, /^bcdedit \/set hypervisorlaunchtype off; /);
  assert.match(HYPERV_OFF_SCRIPT, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/);
  assert.match(HYPERV_OFF_SCRIPT, /reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\DeviceGuard\\Scenarios\\HypervisorEnforcedCodeIntegrity" \/v Enabled \/t REG_DWORD \/d 0 \/f/);
  assert.match(HYPERV_OFF_SCRIPT, /exit \$LASTEXITCODE$/);
  // Ничего лишнего: ни сети, ни чужих программ.
  assert.doesNotMatch(HYPERV_OFF_SCRIPT, /Invoke-|http|curl|Start-Process|cmd/i);
});

test('команда не зависит от чужих значений: у функции один необязательный параметр — папка Windows', () => {
  assert.equal(hyperVOffInvocation.length, 0, 'параметр с умолчанием не считается');
  assert.deepEqual(hyperVOffInvocation(ROOT).args.slice(0, 7), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
});

function switchWith(result: number | Error) {
  const calls: Array<{ file: string; args: readonly string[]; hidden: boolean | undefined }> = [];
  const run: RunElevated = async (file, args, options) => {
    calls.push({ file, args, hidden: options?.hidden });
    if (result instanceof Error) throw result;
    return result;
  };
  return { sw: new HyperVSwitch(run, ROOT), calls };
}

test('успех: запуск от администратора один раз, скрыто (hidden), итог — «Перезагрузите компьютер»', async () => {
  const { sw, calls } = switchWith(0);
  assert.equal(await sw.turnOff(), HYPERV_OFF_DONE);
  assert.match(HYPERV_OFF_DONE, /Перезагрузите компьютер/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.hidden, true);
  assert.equal(calls[0]!.file, hyperVOffInvocation(ROOT).file);
  assert.deepEqual(calls[0]!.args, hyperVOffInvocation(ROOT).args);
});

test('отказ в окне Windows (код 1223) — понятная ошибка «не разрешили, нажмите ещё раз», без технических слов', async () => {
  const { sw } = switchWith(EXIT_CANCELLED);
  await assert.rejects(sw.turnOff(), (e: unknown) => e instanceof ProfileError && e.code === 'hyperv-cancelled' && e.message === HYPERV_CANCELLED && /не разрешили/.test(e.message) && !/1223/.test(e.message));
});

test('другой код выхода — ошибка с кодом и советом выключить вручную; запуск не удался совсем — то же без кода', async () => {
  await assert.rejects(switchWith(5).sw.turnOff(), (e: unknown) => e instanceof ProfileError && e.code === 'hyperv-failed' && /код 5/.test(e.message) && /вручную/.test(e.message));
  await assert.rejects(switchWith(new ProfileError('vbox-install-failed', 'Не удалось запустить установщик VirtualBox.')).sw.turnOff(),
    (e: unknown) => e instanceof ProfileError && e.code === 'hyperv-failed' && !/установщик/.test(e.message) && /вручную/.test(e.message));
});

test('окружение: Hyper-V определён — флаг hyperV и новое понятное предупреждение; нет — флаг false; не определился — тоже false', async () => {
  const fake = new FakeVBoxRunner({ '--version': '7.1.4r165100\n' });
  const on = await checkEnvironment(fake, 'x', async () => true);
  assert.equal(on.hyperV, true);
  assert.deepEqual(on.warnings, [HYPERV_WARNING]);
  assert.match(HYPERV_WARNING, /Hyper-V/);
  assert.match(HYPERV_WARNING, /медленно или ронять компьютер/);
  assert.equal((await checkEnvironment(fake, 'x', async () => false)).hyperV, false);
  assert.equal((await checkEnvironment(fake, 'x', async () => { throw new Error('нет powershell'); })).hyperV, false);
});
