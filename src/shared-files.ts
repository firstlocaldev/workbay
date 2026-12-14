import { lstat, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  MB_PER_GB, SHARED_FILES_ISO_LABEL, SHARED_FILES_MAX_BYTES, SHARED_FILES_MAX_ENTRIES, SHARED_FILES_PATH_MAX_LENGTH,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import { writeIsoFromDirectory } from './iso.ts';
import { profilePaths } from './paths.ts';
import type { Profile } from './profile.ts';
import type { VBoxOrchestrator } from './vbox.ts';

/** Проверенная папка для передачи: путь после раскрытия ссылок, общий размер и число записей. */
export interface SharedFolder {
  path: string;
  bytes: number;
  entries: number;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const EXTENDED_DRIVE_PREFIX = /^\\\\\?\\(?=[A-Za-z]:\\)/;

const bad = (message: string): ProfileError => new ProfileError('bad-folder', message);
const gbText = (bytes: number): string => (bytes / MB_PER_GB ** 3).toFixed(1).replace(/\.0$/, '');

/** Сетевые пути не принимаем: Windows при обращении к ним отправляет сети данные для входа. */
const isNetworkPath = (value: string): boolean => value.startsWith('\\\\') || value.startsWith('//');

/**
 * Папка от человека: полный локальный путь к настоящей папке без ссылок внутри, не пустая, не больше лимитов.
 * Диск, подключённый по сети, ловится по реальному пути (realpath раскрывает его в адрес сервера).
 */
export async function checkSharedFolder(raw: unknown, resolveReal: (p: string) => Promise<string> = (p) => realpath(p)): Promise<SharedFolder> {
  if (typeof raw !== 'string' || raw.trim() === '') throw bad('Выберите папку с файлами.');
  const given = raw.trim();
  if (given.length > SHARED_FILES_PATH_MAX_LENGTH || CONTROL_CHARS.test(given)) throw bad('Недопустимый путь к папке.');
  if (isNetworkPath(given)) throw bad('Сетевые папки не поддерживаются: скопируйте файлы на этот компьютер.');
  if (!DRIVE_PATH.test(given)) throw bad('Нужен полный путь к папке на диске этого компьютера, например D:\\Files.');

  let real: string;
  try {
    real = (await resolveReal(given)).replace(EXTENDED_DRIVE_PREFIX, '');
  } catch {
    throw bad('Папка не найдена.');
  }
  if (isNetworkPath(real) || !DRIVE_PATH.test(real)) throw bad('Сетевые папки не поддерживаются: скопируйте файлы на этот компьютер.');
  if (!(await lstat(real)).isDirectory()) throw bad('Выберите папку, а не файл.');

  let bytes = 0;
  let entries = 0;
  const pending = [real];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isSymbolicLink()) throw bad('В папке есть ссылки на другие места (ярлыки-ссылки Windows). Уберите их или выберите другую папку.');
      entries++;
      if (entries > SHARED_FILES_MAX_ENTRIES) throw new ProfileError('files-too-large', `В папке больше ${SHARED_FILES_MAX_ENTRIES} файлов и папок: выберите папку поменьше.`);
      if (item.isDirectory()) pending.push(full);
      else if (item.isFile()) bytes += (await lstat(full)).size;
      else throw bad('В папке есть особые файлы, которые нельзя передать. Выберите другую папку.');
      if (bytes > SHARED_FILES_MAX_BYTES) {
        throw new ProfileError('files-too-large', `Файлов больше, чем помещается на диск: можно не больше ${gbText(SHARED_FILES_MAX_BYTES)} ГБ. Выберите папку поменьше.`);
      }
    }
  }
  if (entries === 0) throw bad('Папка пуста: нечего передавать.');
  return { path: real, bytes, entries };
}

export interface SharedFilesDeps {
  vbox: Pick<VBoxOrchestrator, 'assertStopped' | 'attachSharedDisc' | 'detachSharedDisc'>;
  /** Папка данных (WORKBAY_HOME). */
  home: string;
  checkFolder?: typeof checkSharedFolder;
  writeIso?: (folder: string, outPath: string, label: string) => Promise<void>;
}

const STOPPED_MESSAGE = 'Выключите профиль, чтобы передать файлы.';

/**
 * «Передать файлы в профиль»: ISO из папки ПК подключается к выключенному профилю как DVD (без прав администратора).
 * Повторная передача заменяет прошлый образ, «Убрать диск» снимает его вместе с приводом.
 */
export class SharedFilesDisc {
  private readonly deps: SharedFilesDeps;

  constructor(deps: SharedFilesDeps) {
    this.deps = deps;
  }

  async send(profile: Profile, rawFolder: unknown): Promise<string> {
    const { sharedFilesIsoFile: iso, sharedFilesTempIsoFile: temp } = profilePaths(this.deps.home, profile.id);
    // Состояние — до сборки: на работающем профиле образ собирать незачем.
    await this.deps.vbox.assertStopped(profile.id, STOPPED_MESSAGE);
    const folder = await (this.deps.checkFolder ?? checkSharedFolder)(rawFolder);
    try {
      await (this.deps.writeIso ?? writeIsoFromDirectory)(folder.path, temp, SHARED_FILES_ISO_LABEL);
      // Старый образ снимается и забывается VirtualBox до подмены файла: иначе реестр помнил бы прежний размер и номер.
      await this.deps.vbox.detachSharedDisc(profile.id);
      await rm(iso, { force: true });
      await rename(temp, iso);
      await this.deps.vbox.attachSharedDisc(profile.id, iso);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return `Диск «${SHARED_FILES_ISO_LABEL}» подключён к профилю «${profile.name}» (файлов: ${folder.entries}, ${gbText(folder.bytes)} ГБ). Он появится в Windows профиля при запуске.`;
  }

  async remove(profile: Profile): Promise<string> {
    const { sharedFilesIsoFile: iso, sharedFilesTempIsoFile: temp } = profilePaths(this.deps.home, profile.id);
    const detached = await this.deps.vbox.detachSharedDisc(profile.id);
    await rm(iso, { force: true });
    await rm(temp, { force: true });
    return detached ? `Диск с файлами убран из профиля «${profile.name}».` : `Диск с файлами не подключён к профилю «${profile.name}».`;
  }
}
