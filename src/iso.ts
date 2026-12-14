import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { ProfileError } from './errors.ts';
import { buildTar, type TarEntry } from './tar.ts';

const VOLUME_LABEL = /^[A-Z0-9_]{1,32}$/;

/** Системный bsdtar Windows (есть с Windows 10 1803); tar из Git не умеет ISO и путает «C:» с адресом. */
export function systemTarPath(env: Record<string, string | undefined> = process.env): string {
  return join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
}

/**
 * Собирает ISO 9660 (Rock Ridge: права и длинные имена сохраняются) из записей архива.
 * Данные идут в bsdtar через stdin — промежуточных файлов (например, с паролем прокси) на диске нет.
 */
export async function writeIso(entries: readonly TarEntry[], outPath: string, volumeLabel: string, tarPath = systemTarPath()): Promise<void> {
  if (!VOLUME_LABEL.test(volumeLabel)) throw new ProfileError('bad-iso-label', 'Недопустимая метка ISO.');
  const archive = buildTar(entries);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(tarPath, ['-c', '--format', 'iso9660', '--options', `iso9660:volume-id=${volumeLabel}`, '-f', outPath, '@-'], {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', () => reject(new ProfileError('iso-failed', 'Не найден системный tar Windows для сборки образа.')));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new ProfileError('iso-failed', `Не удалось собрать образ ISO${stderr ? `: ${stderr.trim().split('\n')[0]}` : ''}.`));
    });
    child.stdin.end(archive);
  });
}

/**
 * Собирает ISO из папки на диске (Joliet для длинных и русских имён; Windows читает именно его). Файлы не проходят через память:
 * bsdtar читает папку сам. Путь папки проверен вызывающим (полный путь, не опция).
 */
export async function writeIsoFromDirectory(folder: string, outPath: string, volumeLabel: string, tarPath = systemTarPath()): Promise<void> {
  if (!VOLUME_LABEL.test(volumeLabel)) throw new ProfileError('bad-iso-label', 'Недопустимая метка ISO.');
  if (folder.startsWith('-')) throw new ProfileError('bad-folder', 'Недопустимый путь к папке.');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(tarPath, ['-c', '--format', 'iso9660', '--options', `iso9660:volume-id=${volumeLabel}`, '-f', outPath, '-C', folder, '.'], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', () => reject(new ProfileError('iso-failed', 'Не найден системный tar Windows для сборки образа.')));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new ProfileError('iso-failed', `Не удалось собрать диск из папки${stderr ? `: ${stderr.trim().split('\n')[0]}` : ''}.`));
    });
  });
}
