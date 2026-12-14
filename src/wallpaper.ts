import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { WALLPAPER_FILE_NAMES, WALLPAPER_MAX_BYTES } from './constants.ts';
import { ProfileError } from './errors.ts';

const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Обои, готовые лечь на ISO: имя файла на диске и содержимое. */
export interface WallpaperFile {
  isoName: string;
  content: Buffer;
}

/** Откуда брать обои (нет — undefined). */
export type WallpaperLoader = () => Promise<WallpaperFile | undefined>;

/** Имя файла обоев на ISO — только эти два (оно попадает в скрипт гостя). */
export const WALLPAPER_ISO_NAME = /^wallpaper\.(jpg|png)$/;

export interface Wallpaper {
  /** Исходный файл в папке данных. */
  filePath: string;
  /** Имя на ISO и в госте: wallpaper.jpg или wallpaper.png — по настоящему типу картинки. */
  isoName: string;
}

/**
 * Обои по умолчанию: файл wallpaper.jpg / wallpaper.png в папке данных. Нет файла — стандартные обои Windows (undefined).
 * Файл должен быть настоящей картинкой JPEG или PNG (тип — по сигнатуре, а не по имени: PNG под именем .jpg принимается, в госте получает верное расширение) и не больше лимита.
 */
export async function findWallpaper(home: string): Promise<Wallpaper | undefined> {
  for (const name of WALLPAPER_FILE_NAMES) {
    const filePath = path.join(home, name);
    let info;
    try {
      info = await stat(filePath);
    } catch {
      continue;
    }
    if (!info.isFile()) throw new ProfileError('bad-wallpaper', `«${name}» — не файл картинки.`);
    if (info.size === 0 || info.size > WALLPAPER_MAX_BYTES) {
      throw new ProfileError('bad-wallpaper', `Файл обоев «${name}» должен быть не больше ${WALLPAPER_MAX_BYTES / 1048576} МБ и не пустым.`);
    }
    const handle = await open(filePath, 'r');
    let isoName: string;
    try {
      const head = Buffer.alloc(PNG_SIGNATURE.length);
      await handle.read(head, 0, head.length, 0);
      if (head.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) isoName = 'wallpaper.jpg';
      else if (head.equals(PNG_SIGNATURE)) isoName = 'wallpaper.png';
      else throw new ProfileError('bad-wallpaper', `Файл «${name}» не является настоящей картинкой JPEG или PNG.`);
    } finally {
      await handle.close();
    }
    return { filePath, isoName };
  }
  return undefined;
}

/**
 * Обои для ISO: свой файл из папки данных, иначе обои из программы (bundled; нет — стандартные обои Windows).
 * Свой файл важнее: человек может положить любую картинку, не пересобирая шаблон.
 */
export async function loadWallpaper(home: string, bundled?: () => Promise<Buffer | undefined>): Promise<WallpaperFile | undefined> {
  const own = await findWallpaper(home);
  if (own) return { isoName: own.isoName, content: await readFile(own.filePath) };
  const content = await bundled?.();
  return content ? { isoName: 'wallpaper.jpg', content } : undefined;
}
