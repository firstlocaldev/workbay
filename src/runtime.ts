import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getAsset, isSea } from 'node:sea';
import { fileURLToPath } from 'node:url';
import { DEFAULT_WALLPAPER_ASSET } from './constants.ts';
import type { ShortcutLauncher } from './shortcut.ts';

/**
 * Откуда запущена программа: из исходников (node src/cli.ts) или из одного файла Workbay.exe (Node SEA).
 * В exe исходников на диске нет: страница окна лежит внутри файла, а ярлыки запускают сам exe.
 */
export const IS_EXE = isSea();

/** Префикс страницы окна среди вложений exe (build/build-exe.ts кладёт файлы ui/ под такими именами). */
export const UI_ASSET_PREFIX = 'ui/';

const sourceDir = IS_EXE ? undefined : path.dirname(fileURLToPath(import.meta.url));

/** Файл cli.ts: его запускают ярлыки (только при запуске из исходников). */
export const CLI_PATH: string | undefined = sourceDir === undefined ? undefined : path.join(sourceDir, 'cli.ts');

/** Папка со страницей окна на диске (только при запуске из исходников). */
export const UI_DIR: string | undefined = sourceDir === undefined ? undefined : path.join(sourceDir, '..', 'ui');

/** Чем ярлыки запускают Workbay: node + cli.ts или сам exe. */
export function appLauncher(): ShortcutLauncher {
  return CLI_PATH === undefined ? { nodePath: process.execPath } : { nodePath: process.execPath, cliPath: CLI_PATH };
}

/** Чтение файла страницы окна из вложений exe. */
export async function readUiAssetFromExe(file: string): Promise<Buffer> {
  return Buffer.from(getAsset(`${UI_ASSET_PREFIX}${file}`));
}

/** Обои «река» из состава программы; нет файла — undefined (будут стандартные обои Windows). */
export async function readBundledWallpaper(): Promise<Buffer | undefined> {
  try {
    return IS_EXE ? await readUiAssetFromExe(DEFAULT_WALLPAPER_ASSET) : await readFile(path.join(UI_DIR as string, DEFAULT_WALLPAPER_ASSET));
  } catch {
    return undefined;
  }
}

/** Версия программы из package.json (в exe он лежит среди вложений; нет или не похоже на версию — пустая строка). */
export function readAppVersion(): string {
  try {
    const raw = IS_EXE ? getAsset('package.json', 'utf8') : readFileSync(path.join(sourceDir as string, '..', 'package.json'), 'utf8');
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : '';
  } catch {
    return '';
  }
}
