import { execFile } from 'node:child_process';
import path from 'node:path';
import { DRIVE_ROOT_DIR_NAME, MB_PER_GB, MIN_FREE_DISK_GB, VMS_DIR_NAME } from './constants.ts';
import { ProfileError } from './errors.ts';

/** Локальный несъёмный диск и его свободное место. */
export interface DriveInfo {
  letter: string;
  freeGb: number;
}

/** Диск для показа: недоступный (мало места) остаётся в списке с пояснением. */
export interface DriveOption extends DriveInfo {
  usable: boolean;
  reason?: string;
}

export type ListDrives = () => Promise<DriveInfo[]>;

const LETTER_PATTERN = /^[A-Za-z]$/;
const LINE_PATTERN = /^([A-Z]): (\d{1,16})$/;
const POWERSHELL_TIMEOUT_MS = 15_000;
// Тип 3 — локальный диск (дисководы, флешки и сетевые диски в него не входят). Вывод: «D: <свободно, байт>».
const DRIVES_SCRIPT = "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { '{0} {1}' -f $_.DeviceID, [uint64]$_.FreeSpace }";
const VMS_FOLDER_PATTERN = new RegExp(`^[A-Z]:\\\\${DRIVE_ROOT_DIR_NAME}\\\\${VMS_DIR_NAME}$`);

/** Буква диска от человека или из окна: ровно одна латинская буква. Всё остальное (путь, «D:», сетевой адрес) — отказ. */
export function parseDriveLetter(raw: unknown): string {
  if (typeof raw !== 'string' || !LETTER_PATTERN.test(raw)) {
    throw new ProfileError('bad-drive', 'Диск указывается одной латинской буквой, например D.');
  }
  return raw.toUpperCase();
}

/** Папка виртуальных машин на диске: строится только из проверенной буквы и зашитых имён. */
export function vmsFolderForDrive(letter: string): string {
  return path.win32.join(`${parseDriveLetter(letter)}:\\`, DRIVE_ROOT_DIR_NAME, VMS_DIR_NAME);
}

/** Сохранённая в profile.json папка ВМ: только точный вид `<буква>:\Workbay\vms`. */
export function isValidVmsFolder(value: unknown): value is string {
  return typeof value === 'string' && VMS_FOLDER_PATTERN.test(value);
}

/** Разбор вывода PowerShell: строки другого вида пропускаются. */
export function parseDrives(output: string): DriveInfo[] {
  const drives: DriveInfo[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = LINE_PATTERN.exec(line.trim());
    if (match) drives.push({ letter: match[1]!, freeGb: Number(match[2]) / MB_PER_GB ** 3 });
  }
  return drives;
}

/** Настоящий список локальных дисков (Windows). */
export const listFixedDrives: ListDrives = () =>
  new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', DRIVES_SCRIPT],
      { shell: false, windowsHide: true, timeout: POWERSHELL_TIMEOUT_MS },
      (error, stdout) => (error ? reject(new ProfileError('drives-failed', 'Не удалось получить список дисков.')) : resolve(parseDrives(stdout))),
    );
  });

/** Диски для показа: хватает ли места, и пояснение, если нет. */
export function describeDrives(drives: readonly DriveInfo[]): DriveOption[] {
  return drives.map((drive) => {
    const usable = drive.freeGb >= MIN_FREE_DISK_GB;
    return {
      letter: drive.letter,
      freeGb: Math.floor(drive.freeGb),
      usable,
      ...(usable ? {} : { reason: `нужно не меньше ${MIN_FREE_DISK_GB} ГБ свободно` }),
    };
  });
}

/** Диск по умолчанию: доступный с наибольшим свободным местом. */
export function defaultDriveLetter(options: readonly DriveOption[]): string | null {
  const usable = options.filter((option) => option.usable).sort((a, b) => b.freeGb - a.freeGb);
  return usable[0]?.letter ?? null;
}
