import { execFile } from 'node:child_process';
import { access, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MARKER_FILE_NAME = '.acl-restricted';
const SAFE_ACCOUNT = /^[^\\/:*?"<>|\u0000-\u001f-][^\\/:*?"<>|\u0000-\u001f]{0,255}$/;

export type RunIcacls = (file: string, args: readonly string[]) => Promise<unknown>;

const runIcacls: RunIcacls = (file, args) => execFileAsync(file, args, { windowsHide: true });

/**
 * Папка данных (профили, логи, ISO настроек, диски) доступна только текущему пользователю Windows: наследование прав
 * родителя отключено, остаётся одна запись. Выполняется один раз (метка в папке). Только Windows; сбой не мешает работе —
 * возвращается false.
 */
export async function restrictToCurrentUser(dir: string, run: RunIcacls = runIcacls, platform: string = process.platform): Promise<boolean> {
  if (platform !== 'win32') return false;
  const marker = path.join(dir, MARKER_FILE_NAME);
  try {
    await access(marker);
    return true;
  } catch {
    // Метки нет — выставляем права.
  }
  const account = os.userInfo().username;
  if (!SAFE_ACCOUNT.test(account)) return false;
  try {
    await run('icacls.exe', [dir, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`]);
    await writeFile(marker, 'only the current Windows user has access to this folder\n');
    return true;
  } catch {
    return false;
  }
}
