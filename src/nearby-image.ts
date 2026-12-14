import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { NEARBY_IMAGES_MAX, TEMPLATE_IMPORT_MIN_BYTES } from './constants.ts';

const IMAGE_FILE = /\.(ova|zip)$/i;

/**
 * Файлы готового Windows (.ova/.zip) в папке рядом с программой: человек распаковал архив, не выбирая путь вручную.
 * Папка задаётся кодом (не человеком); берутся только обычные файлы крупнее порога — мелкие архивы не образы. Нет папки — пусто.
 */
export async function findNearbyImages(dir: string, minBytes = TEMPLATE_IMPORT_MIN_BYTES): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const name of names.filter((n) => IMAGE_FILE.test(n)).sort()) {
    const full = path.join(dir, name);
    try {
      const info = await stat(full);
      if (info.isFile() && info.size >= minBytes) found.push(full);
    } catch {
      // файл исчез между чтением папки и проверкой — пропускаем
    }
    if (found.length >= NEARBY_IMAGES_MAX) break;
  }
  return found;
}
