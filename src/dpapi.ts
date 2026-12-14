import { execFile } from 'node:child_process';
import { ProfileError } from './errors.ts';

/** Запускает PowerShell: скрипт — аргументом (без секретов), данные — через stdin. Возвращает stdout. */
export type PowerShellRunner = (script: string, stdin: string) => Promise<string>;

const POWERSHELL_TIMEOUT_MS = 30_000;

const PROTECT_SCRIPT =
  "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
  '$plain=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
  '[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($plain,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))';

const UNPROTECT_SCRIPT =
  "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
  '$cipher=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
  '[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($cipher,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))';

export const runPowerShell: PowerShellRunner = (script, stdin) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { shell: false, windowsHide: true, timeout: POWERSHELL_TIMEOUT_MS },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.end(stdin);
  });

/**
 * Шифрование секретов DPAPI текущего пользователя Windows.
 * Пароль передаётся в PowerShell только через stdin (в base64), не в аргументах и не в логах;
 * при ошибке текст исходной ошибки наружу не отдаётся.
 */
export class DpapiProtector {
  private readonly run: PowerShellRunner;

  constructor(run: PowerShellRunner = runPowerShell) {
    this.run = run;
  }

  async protect(plain: string): Promise<string> {
    const stdin = Buffer.from(plain, 'utf8').toString('base64');
    const cipher = (await this.call(PROTECT_SCRIPT, stdin)).trim();
    if (!cipher) throw new ProfileError('dpapi', 'Не удалось зашифровать пароль прокси средствами Windows.');
    return cipher;
  }

  async unprotect(cipher: string): Promise<string> {
    const out = (await this.call(UNPROTECT_SCRIPT, cipher)).trim();
    if (!out) throw new ProfileError('dpapi', 'Не удалось расшифровать пароль прокси (профиль создан другим пользователем Windows?).');
    return Buffer.from(out, 'base64').toString('utf8');
  }

  private async call(script: string, stdin: string): Promise<string> {
    try {
      return await this.run(script, stdin);
    } catch {
      throw new ProfileError('dpapi', 'Шифрование Windows (DPAPI) недоступно или данные повреждены.');
    }
  }
}
