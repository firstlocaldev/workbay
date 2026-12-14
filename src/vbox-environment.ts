import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_VBOXMANAGE_PATH, VBOX_EXECUTABLE_NAME, VBOX_INSTALL_SUBDIR, VBOX_REQUIRED_MAJOR_VERSION } from './constants.ts';
import { ProfileError } from './errors.ts';
import type { VBoxCommandRunner } from './vbox-runner.ts';

export interface EnvironmentReport {
  vboxManagePath: string;
  version: string;
  /** Не ошибки: работать можно, но человеку надо знать. */
  warnings: string[];
  /** Windows работает поверх Hyper-V: окно предлагает кнопку «Выключить Hyper-V». Нет поля — не определялось. */
  hyperV?: boolean;
}

export type FileExists = (filePath: string) => Promise<boolean>;
/** true — Windows запущена поверх гипервизора (Hyper-V и др.), VirtualBox тогда работает через него. */
export type HyperVProbe = () => Promise<boolean>;

export const HYPERV_WARNING = 'Включён Hyper-V: VirtualBox может работать медленно или ронять компьютер.';

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)/;
const POWERSHELL_TIMEOUT_MS = 15_000;
const HYPERVISOR_SCRIPT = '(Get-CimInstance Win32_ComputerSystem).HypervisorPresent';

const fileExists: FileExists = async (filePath) => {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
};

const probeHyperV: HyperVProbe = () =>
  new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', HYPERVISOR_SCRIPT],
      { shell: false, windowsHide: true, timeout: POWERSHELL_TIMEOUT_MS },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim().toLowerCase() === 'true')),
    );
  });

/** Ищет VBoxManage: стандартная папка, Program Files из окружения, затем PATH. */
export async function locateVBoxManage(exists: FileExists = fileExists, env: Record<string, string | undefined> = process.env): Promise<string> {
  const candidates = [DEFAULT_VBOXMANAGE_PATH];
  for (const programFiles of [env['ProgramFiles'], env['ProgramW6432']]) {
    if (programFiles) candidates.push(path.win32.join(programFiles, VBOX_INSTALL_SUBDIR, VBOX_EXECUTABLE_NAME));
  }
  for (const dir of (env['PATH'] ?? env['Path'] ?? '').split(path.win32.delimiter)) {
    if (dir) candidates.push(path.win32.join(dir, VBOX_EXECUTABLE_NAME));
  }
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  throw new ProfileError('no-virtualbox', 'VirtualBox не найден. Установите VirtualBox 7 и повторите.');
}

/** «7.1.4r165100» → «7.1.4». Нужна ветка 7.x. */
export function parseVBoxVersion(output: string): string {
  const match = VERSION_PATTERN.exec(output.trim());
  if (!match) throw new ProfileError('vbox-version', 'Не удалось определить версию VirtualBox.');
  if (Number(match[1]) !== VBOX_REQUIRED_MAJOR_VERSION) {
    throw new ProfileError('vbox-version', `Нужен VirtualBox ${VBOX_REQUIRED_MAJOR_VERSION}.x, найден ${match[1]}.${match[2]}. Обновите VirtualBox.`);
  }
  return `${match[1]}.${match[2]}.${match[3]}`;
}

/** Проверка окружения: версия 7.x (ошибка) и Hyper-V (только предупреждение; не определился — молчим). */
export async function checkEnvironment(runner: VBoxCommandRunner, vboxManagePath: string, hyperV: HyperVProbe = probeHyperV): Promise<EnvironmentReport> {
  const version = parseVBoxVersion(await runner.run(['--version']));
  const warnings: string[] = [];
  let hyperVOn = false;
  try {
    hyperVOn = await hyperV();
    if (hyperVOn) warnings.push(HYPERV_WARNING);
  } catch {
    // не смогли узнать — не пугаем человека
  }
  return { vboxManagePath, version, warnings, hyperV: hyperVOn };
}
