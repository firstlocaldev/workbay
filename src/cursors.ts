import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { CURSORS_DIR_NAME, CURSORS_MAX_FILES, CURSORS_MAX_FILE_BYTES, CURSORS_SCHEME_FILE_NAME, CURSORS_SCHEME_MAX_BYTES } from './constants.ts';

/** Ключи раздела «Control Panel\Cursors», которые можно задавать схемой. */
export const CURSOR_ROLES: readonly string[] = [
  'Arrow', 'Help', 'AppStarting', 'Wait', 'Crosshair', 'IBeam', 'NWPen', 'No', 'SizeNS', 'SizeWE', 'SizeNWSE', 'SizeNESW', 'SizeAll', 'UpArrow', 'Hand', 'Pin', 'Person',
];

const CURSOR_FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}\.(cur|ani)$/i;
const CUR_SIGNATURE = Buffer.from([0x00, 0x00, 0x02, 0x00]);
const RIFF = Buffer.from('RIFF');
const ACON = Buffer.from('ACON');

export interface CursorFile {
  /** Имя на ISO (в подпапке cursors) и в госте. */
  name: string;
  content: Buffer;
}

export interface CursorScheme {
  files: CursorFile[];
  /** Роль (ключ реестра) → имя файла из files. */
  roles: Array<{ role: string; file: string }>;
}

function validContent(name: string, content: Buffer): boolean {
  if (content.length === 0 || content.length > CURSORS_MAX_FILE_BYTES) return false;
  if (name.toLowerCase().endsWith('.cur')) return content.subarray(0, 4).equals(CUR_SIGNATURE);
  return content.subarray(0, 4).equals(RIFF) && content.subarray(8, 12).equals(ACON);
}

/**
 * Курсоры по умолчанию: папка cursors в папке данных. Нет папки или схемы — undefined (стандартные курсоры).
 * Берутся только .cur/.ani с безопасным именем и настоящей сигнатурой, не больше лимитов; остальное молча отбрасывается.
 * Схема — scheme.txt, строки «Ключ=ИмяФайла»; неизвестные ключи и ссылки на отброшенные файлы пропускаются.
 */
export async function findCursors(home: string): Promise<CursorScheme | undefined> {
  const dir = path.join(home, CURSORS_DIR_NAME);
  let names: string[];
  let schemeText: string;
  try {
    names = await readdir(dir);
    const schemePath = path.join(dir, CURSORS_SCHEME_FILE_NAME);
    const info = await stat(schemePath);
    if (!info.isFile() || info.size > CURSORS_SCHEME_MAX_BYTES) return undefined;
    schemeText = await readFile(schemePath, 'utf8');
  } catch {
    return undefined;
  }
  const files: CursorFile[] = [];
  for (const name of names.filter((n) => CURSOR_FILE_NAME.test(n)).sort()) {
    if (files.length >= CURSORS_MAX_FILES) break;
    const filePath = path.join(dir, name);
    try {
      const info = await stat(filePath);
      if (!info.isFile() || info.size === 0 || info.size > CURSORS_MAX_FILE_BYTES) continue;
      const content = await readFile(filePath);
      if (validContent(name, content)) files.push({ name, content });
    } catch {
      continue;
    }
  }
  const byLowerName = new Map(files.map((f) => [f.name.toLowerCase(), f.name]));
  const roles: CursorScheme['roles'] = [];
  for (const line of schemeText.replace(/^﻿/, '').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const role = CURSOR_ROLES.find((r) => r.toLowerCase() === line.slice(0, eq).trim().toLowerCase());
    const file = byLowerName.get(line.slice(eq + 1).trim().toLowerCase());
    if (role && file && !roles.some((r) => r.role === role)) roles.push({ role, file });
  }
  if (roles.length === 0) return undefined;
  const used = new Set(roles.map((r) => r.file));
  return { files: files.filter((f) => used.has(f.name)), roles };
}
