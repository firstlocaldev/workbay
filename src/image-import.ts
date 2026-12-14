import { randomBytes, randomInt } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  IMAGE_ID_GENERATED_SUFFIX_LENGTH, IMAGE_ID_PREFIX, IMAGE_IMPORT_DIR_NAME, IMAGE_IMPORT_FILE_NAME, IMAGE_IMPORT_MAX_BYTES, IMAGE_PATH_MAX_LENGTH,
  PROFILE_ID_ALPHABET,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import { cleanImageTitle, imageOsFromOsType, type ImageCatalog, type ImageInfo } from './image-catalog.ts';
import type { VBoxOrchestrator } from './vbox.ts';
import { extractSingleEntry } from './zip-extract.ts';

export interface ImageImporterDeps {
  vbox: Pick<VBoxOrchestrator, 'listVmNames' | 'importAppliance' | 'takeBaseSnapshot' | 'getVmInfo' | 'deleteImageVm'>;
  images: Pick<ImageCatalog, 'register'>;
  /** Папка данных (WORKBAY_HOME): временная распаковка идёт в <home>/image-import. */
  home: string;
  /** Папка ВМ Workbay: туда VirtualBox кладёт импортированную ВМ. */
  vmsFolder: string;
  progress?: (line: string) => void;
  maxBytes?: number;
  randomSuffix?: () => string;
  now?: () => Date;
}

const MAX_ID_ATTEMPTS = 10;
const TEMP_DIR_BYTES = 6;
const IMAGE_EXTENSIONS = /\.(ova|zip)$/i;

function randomSuffix(): string {
  let out = '';
  for (let i = 0; i < IMAGE_ID_GENERATED_SUFFIX_LENGTH; i++) out += PROFILE_ID_ALPHABET[randomInt(PROFILE_ID_ALPHABET.length)];
  return out;
}

/**
 * Путь к .ova/.zip, который дал человек, — до всего остального: непустой, не опция, не сетевой, полный, нужное расширение,
 * существующий обычный файл. Возвращает путь и вид файла.
 */
export async function checkedImageSource(raw: unknown): Promise<{ file: string; kind: 'ova' | 'zip' }> {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const bad = (message: string) => new ProfileError('bad-image-file', message);
  if (trimmed === '' || trimmed.length > IMAGE_PATH_MAX_LENGTH || trimmed.startsWith('-') || /[\u0000-\u001f]/.test(trimmed)) {
    throw bad('Укажите полный путь к файлу образа (.ova или .zip с одним .ova внутри).');
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) throw bad('Сетевые пути не поддерживаются: скопируйте образ на этот компьютер.');
  if (!path.win32.isAbsolute(trimmed)) throw bad('Нужен полный путь к файлу, например D:\\Images\\Ubuntu.ova.');
  const extension = IMAGE_EXTENSIONS.exec(trimmed)?.[1]?.toLowerCase();
  if (extension !== 'ova' && extension !== 'zip') throw bad('Нужен файл образа с расширением .ova или .zip.');
  const full = path.resolve(trimmed);
  let info;
  try {
    info = await stat(full);
  } catch {
    throw bad('Файл образа не найден. Проверьте путь.');
  }
  if (!info.isFile()) throw bad('Указанный путь — не файл образа.');
  return { file: full, kind: extension };
}

/**
 * «Добавить образ»: .ova (или .zip с одним .ova) → ВМ VirtualBox `workbay-template-<суффикс>` + снимок «base» + запись в каталог.
 * Любой сбой убирает всё созданное (ВМ, временную распаковку); запись в каталог появляется только в конце.
 */
export class ImageImporter {
  private readonly deps: ImageImporterDeps;

  constructor(deps: ImageImporterDeps) {
    this.deps = deps;
  }

  async import(rawPath: string, rawTitle: string): Promise<ImageInfo> {
    const source = await checkedImageSource(rawPath);
    const title = cleanImageTitle(rawTitle);
    const id = await this.freeId();
    // Задача одна за раз: всё, что осталось в папке распаковки, — след прерванного импорта.
    await rm(path.join(this.deps.home, IMAGE_IMPORT_DIR_NAME), { recursive: true, force: true }).catch(() => undefined);
    const tempDir = path.join(this.deps.home, IMAGE_IMPORT_DIR_NAME, randomBytes(TEMP_DIR_BYTES).toString('hex'));
    try {
      let ova = source.file;
      if (source.kind === 'zip') {
        this.say('Распаковываю архив с образом (большой файл — несколько минут)…');
        ova = path.join(tempDir, IMAGE_IMPORT_FILE_NAME);
        await mkdir(tempDir, { recursive: true });
        await extractSingleEntry(source.file, { extension: '.ova', destFile: ova, maxBytes: this.deps.maxBytes ?? IMAGE_IMPORT_MAX_BYTES });
      }
      return await this.importAndRegister(ova, id, title);
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async importAndRegister(ova: string, id: string, title: string): Promise<ImageInfo> {
    const { vbox, images } = this.deps;
    try {
      this.say('Импортирую образ в VirtualBox (может занять много минут)…');
      await vbox.importAppliance(ova, id, this.deps.vmsFolder);
      this.say('Делаю снимок образа…');
      await vbox.takeBaseSnapshot(id);
      const info: ImageInfo = {
        id, title,
        os: imageOsFromOsType((await vbox.getVmInfo(id)).settings.get('ostype')),
        createdAt: (this.deps.now ?? (() => new Date()))().toISOString(),
      };
      await images.register(info);
      this.say('Образ добавлен.');
      return info;
    } catch (error) {
      await vbox.deleteImageVm(id).catch(() => undefined);
      throw error;
    }
  }

  /** Имя ВМ образа, которого в VirtualBox ещё нет. */
  private async freeId(): Promise<string> {
    const taken = new Set(await this.deps.vbox.listVmNames());
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
      const id = `${IMAGE_ID_PREFIX}${(this.deps.randomSuffix ?? randomSuffix)()}`;
      if (!taken.has(id)) return id;
    }
    throw new ProfileError('id-exhausted', 'Не удалось подобрать имя для нового образа. Повторите.');
  }

  private say(line: string): void {
    this.deps.progress?.(line);
  }
}
