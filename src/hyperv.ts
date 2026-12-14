import path from 'node:path';
import { ProfileError } from './errors.ts';
import { EXIT_CANCELLED } from './virtualbox-installer.ts';

/** Запуск файла от администратора (окно Windows «Разрешить внесение изменений?»); hidden — без видимого окна запущенной программы. */
export type RunElevated = (file: string, args: readonly string[], options?: { hidden?: boolean }) => Promise<number>;

const HVCI_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\DeviceGuard\\Scenarios\\HypervisorEnforcedCodeIntegrity';

/** Что выполняется от администратора. Скрипт целиком постоянный: ни одно значение от окна в него не попадает. */
export const HYPERV_OFF_SCRIPT = [
  'bcdedit /set hypervisorlaunchtype off',
  'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
  `reg add "${HVCI_KEY}" /v Enabled /t REG_DWORD /d 0 /f`,
  'exit $LASTEXITCODE',
].join('; ');

export const HYPERV_OFF_DONE = 'Hyper-V выключен. Перезагрузите компьютер, чтобы изменение вступило в силу.';
export const HYPERV_CANCELLED = 'Вы не разрешили изменение в окне Windows, поэтому Hyper-V остался включён. Нажмите кнопку ещё раз и выберите «Да».';

/** Команда для запуска: PowerShell Windows, скрытое окно, скрипт одной строкой в кодировке base64 (без кавычек и экранирования). */
export function hyperVOffInvocation(systemRoot: string = process.env['SystemRoot'] ?? 'C:\\Windows'): { file: string; args: string[] } {
  return {
    file: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(HYPERV_OFF_SCRIPT, 'utf16le').toString('base64')],
  };
}

/** «Выключить Hyper-V»: вызывать только после явного подтверждения человека (проверяет AppController). */
export class HyperVSwitch {
  private readonly runElevated: RunElevated;
  private readonly systemRoot: string | undefined;

  constructor(runElevated: RunElevated, systemRoot?: string) {
    this.runElevated = runElevated;
    this.systemRoot = systemRoot;
  }

  /** Выключает Hyper-V и защиту Windows на его основе; вступает в силу после перезагрузки. Итог — сообщение для человека. */
  async turnOff(): Promise<string> {
    const { file, args } = hyperVOffInvocation(this.systemRoot);
    let code: number;
    try {
      code = await this.runElevated(file, args, { hidden: true });
    } catch {
      throw new ProfileError('hyperv-failed', 'Не удалось выключить Hyper-V. Выключите его вручную: «Включение или отключение компонентов Windows».');
    }
    if (code === EXIT_CANCELLED) throw new ProfileError('hyperv-cancelled', HYPERV_CANCELLED);
    if (code !== 0) throw new ProfileError('hyperv-failed', `Не удалось выключить Hyper-V (код ${code}). Выключите его вручную: «Включение или отключение компонентов Windows».`);
    return HYPERV_OFF_DONE;
  }
}
