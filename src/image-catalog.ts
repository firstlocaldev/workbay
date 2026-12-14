import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  IMAGES_FILE_MAX_BYTES, IMAGES_FILE_NAME, IMAGES_FORMAT_VERSION, IMAGE_TITLE_MAX_LENGTH, IMAGE_WINDOWS_OS_TYPE_PREFIX,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import type { VBoxOrchestrator } from './vbox.ts';

export type ImageOs = 'windows' | 'other';

export interface ImageInfo {
  /** Имя ВМ-образа в VirtualBox (всегда безопасное, см. isImageId). */
  id: string;
  /** Название для людей (по-русски): из images.json; у ВМ без записи — «Windows (импортирован)». */
  title: string;
  /** То же для английского окна; нет — окно показывает title. */
  titleEn?: string;
  os: ImageOs;
  /** ISO-время добавления; у образов без записи пусто. */
  createdAt: string;
}

/** Только `workbay-template` и `workbay-template-<a-z0-9->`: чужие ВМ, ВМ профилей и всё похожее на опцию в каталог не попадают. */
const IMAGE_ID_PATTERN = /^workbay-template(?:-[a-z0-9][a-z0-9-]{0,39})?$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const ISO_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T[\d:.]{5,16}Z$/;
const TEMP_FILE_SUFFIX = '.tmp';
/** Название Windows-образа, о котором в images.json ничего нет (например, ВМ, добавленная вручную). */
const UNRECORDED_WINDOWS_TITLE = { ru: 'Windows (импортирован)', en: 'Windows (imported)' } as const;

export function isImageId(id: unknown): id is string {
  return typeof id === 'string' && IMAGE_ID_PATTERN.test(id);
}

/** Название образа: без управляющих знаков, не пустое, не длиннее IMAGE_TITLE_MAX_LENGTH. */
export function cleanImageTitle(raw: unknown): string {
  const title = typeof raw === 'string' ? raw.replace(CONTROL_CHARS, ' ').trim().slice(0, IMAGE_TITLE_MAX_LENGTH).trim() : '';
  if (!title) throw new ProfileError('bad-title', 'Укажите название образа.');
  return title;
}

/** ОС по типу ВМ из VirtualBox: «Windows 10 (64-bit)» → windows, остальное — other. */
export function imageOsFromOsType(osType: string | undefined): ImageOs {
  return osType === undefined || osType.startsWith(IMAGE_WINDOWS_OS_TYPE_PREFIX) ? 'windows' : 'other';
}

interface StoredImage {
  title: string;
  titleEn?: string;
  os: ImageOs;
  createdAt: string;
}

export interface ImageCatalogDeps {
  vbox: Pick<VBoxOrchestrator, 'listVmNames' | 'getVmInfo'>;
  /** Папка данных (WORKBAY_HOME): там лежит images.json. */
  home: string;
}

/**
 * Каталог образов: ВМ VirtualBox с безопасными именами + описания в images.json (название, ОС, дата).
 * Битый или подложенный файл приложение не роняет: такие записи считаются отсутствующими.
 */
export class ImageCatalog {
  private readonly deps: ImageCatalogDeps;

  constructor(deps: ImageCatalogDeps) {
    this.deps = deps;
  }

  private get file(): string {
    return path.join(this.deps.home, IMAGES_FILE_NAME);
  }

  /** Образы от нового к старому; самый новый — образ по умолчанию. */
  async list(): Promise<ImageInfo[]> {
    const stored = await this.readStored();
    const ids = (await this.deps.vbox.listVmNames()).filter(isImageId);
    const images: ImageInfo[] = [];
    for (const id of ids) {
      const known = stored.get(id);
      if (known) {
        images.push({ id, ...known });
        continue;
      }
      const os = await this.detectOs(id);
      images.push(os === 'windows' ? { id, title: UNRECORDED_WINDOWS_TITLE.ru, titleEn: UNRECORDED_WINDOWS_TITLE.en, os, createdAt: '' } : { id, title: id, os, createdAt: '' });
    }
    return images.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  /** Образ по имени из запроса: только из каталога, любое другое имя — отказ. */
  async get(id: unknown): Promise<ImageInfo> {
    const found = isImageId(id) ? (await this.list()).find((image) => image.id === id) : undefined;
    if (!found) throw new ProfileError('bad-image', 'Такого образа нет. Выберите образ из списка.');
    return found;
  }

  /** Записывает описание образа (атомарно: файл во временный, затем переименование). */
  async register(entry: ImageInfo): Promise<void> {
    if (!isImageId(entry.id)) throw new ProfileError('bad-image', 'Недопустимое имя образа.');
    const stored = await this.readStored();
    stored.set(entry.id, {
      title: cleanImageTitle(entry.title),
      ...(entry.titleEn !== undefined ? { titleEn: cleanImageTitle(entry.titleEn) } : {}),
      os: entry.os === 'other' ? 'other' : 'windows',
      createdAt: ISO_TIME_PATTERN.test(entry.createdAt) ? entry.createdAt : '',
    });
    await mkdir(this.deps.home, { recursive: true });
    const temporary = `${this.file}.${process.pid}${TEMP_FILE_SUFFIX}`;
    const body = { version: IMAGES_FORMAT_VERSION, images: Object.fromEntries(stored) };
    try {
      await writeFile(temporary, JSON.stringify(body, null, 2), { flag: 'w' });
      await rename(temporary, this.file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  private async detectOs(id: string): Promise<ImageOs> {
    try {
      return imageOsFromOsType((await this.deps.vbox.getVmInfo(id)).settings.get('ostype'));
    } catch {
      return 'windows';
    }
  }

  /** Читаемые записи images.json; всё остальное (битый файл, чужая версия, неверные поля) — как будто записи нет. */
  private async readStored(): Promise<Map<string, StoredImage>> {
    const result = new Map<string, StoredImage>();
    let data: unknown;
    try {
      if ((await stat(this.file)).size > IMAGES_FILE_MAX_BYTES) return result;
      data = JSON.parse(await readFile(this.file, 'utf8'));
    } catch {
      return result;
    }
    const images = (data as { version?: unknown; images?: unknown } | null)?.images;
    if ((data as { version?: unknown } | null)?.version !== IMAGES_FORMAT_VERSION || images === null || typeof images !== 'object' || Array.isArray(images)) return result;
    for (const [id, raw] of Object.entries(images)) {
      const record = readRecord(raw);
      if (isImageId(id) && record) result.set(id, record);
    }
    return result;
  }
}

function readRecord(raw: unknown): StoredImage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const { title, titleEn, os, createdAt } = raw as Record<string, unknown>;
  if ((os !== 'windows' && os !== 'other') || typeof createdAt !== 'string') return undefined;
  try {
    return { title: cleanImageTitle(title), ...(titleEn !== undefined ? { titleEn: cleanImageTitle(titleEn) } : {}), os, createdAt: ISO_TIME_PATTERN.test(createdAt) ? createdAt : '' };
  } catch {
    return undefined;
  }
}
