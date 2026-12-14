import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ResEdit from 'resedit';
import { AUTHOR } from '../src/brand.ts';

/**
 * Сборка dist/Workbay.exe (Node SEA): копия node.exe, внутри — исходники программы (без типов), страница окна и загрузчик.
 * Запуск: npm run build:exe. Вложение кладётся в ресурсы exe средствами Windows; свойства файла (автор, версия, значок) пишет resedit.
 * Рядом с exe лежит Workbay.exe.sha256 — отпечаток для проверки скачанного файла.
 */

const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const stage = path.join(dist, '.stage');
const exePath = path.join(dist, 'Workbay.exe');
const EXE_NAME = 'Workbay.exe';
const LANG_EN_US = 1033;
const CODEPAGE_UNICODE = 1200;
const RT_VERSION = 16;
const ICON_GROUP_ID = 1;

const PE_SIGNATURE_OFFSET_FIELD = 0x3c;
const PE32_PLUS_MAGIC = 0x20b;
const DATA_DIR_OFFSET_PE32_PLUS = 112;
const SECURITY_DIR_INDEX = 4;

/** Подпись Authenticode у node.exe после изменений недействительна: убираем её целиком (без неё Windows просто считает файл неподписанным). */
export function stripAuthenticode(exe: Buffer): Buffer {
  const pe = exe.readUInt32LE(PE_SIGNATURE_OFFSET_FIELD);
  const optional = pe + 24;
  if (exe.readUInt16LE(optional) !== PE32_PLUS_MAGIC) throw new Error('Ожидался 64-битный node.exe.');
  const entry = optional + DATA_DIR_OFFSET_PE32_PLUS + SECURITY_DIR_INDEX * 8;
  const offset = exe.readUInt32LE(entry);
  const size = exe.readUInt32LE(entry + 4);
  if (offset === 0 || size === 0) return exe;
  if (offset + size !== exe.length) throw new Error('Подпись node.exe лежит не в конце файла: убрать её безопасно нельзя.');
  exe.writeUInt32LE(0, entry);
  exe.writeUInt32LE(0, entry + 4);
  return exe.subarray(0, offset);
}

/** «1.0.1» → [1, 0, 1, 0]: четыре числа версии Windows. */
export function windowsVersion(version: string): [number, number, number, number] {
  const match = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(version);
  if (!match) throw new Error(`Версия в package.json не вида X.Y.Z: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3]), 0];
}

/** Свойства exe (вкладка «Подробно»): название, автор, версия, оригинальное имя файла. */
export function brandStrings(version: string): Record<string, string> {
  const full = windowsVersion(version).join('.');
  return {
    ProductName: 'Workbay',
    FileDescription: 'Workbay',
    CompanyName: AUTHOR,
    LegalCopyright: `© 2026 ${AUTHOR}`,
    ProductVersion: full,
    FileVersion: full,
    OriginalFilename: EXE_NAME,
    InternalName: 'Workbay',
  };
}

/** Заменяет в exe сведения о версии (были от node.exe) и значок на свои. Подпись к этому моменту уже снята. */
export function brandExe(exe: Buffer, version: string, icon: Buffer): Buffer {
  const image = ResEdit.NtExecutable.from(exe);
  const resources = ResEdit.NtExecutableResource.from(image);
  resources.entries = resources.entries.filter((entry) => entry.type !== RT_VERSION);
  const info = ResEdit.Resource.VersionInfo.createEmpty();
  const [major, minor, patch, build] = windowsVersion(version);
  info.setFileVersion(major, minor, patch, build, LANG_EN_US);
  info.setProductVersion(major, minor, patch, build, LANG_EN_US);
  info.setStringValues({ lang: LANG_EN_US, codepage: CODEPAGE_UNICODE }, brandStrings(version));
  info.outputToResourceEntries(resources.entries);
  const iconFile = ResEdit.Data.IconFile.from(icon);
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(resources.entries, ICON_GROUP_ID, LANG_EN_US, iconFile.icons.map((item) => item.data));
  resources.outputResource(image);
  return Buffer.from(image.generate());
}

/** Строка файла отпечатка: «<sha256>  Workbay.exe» (формат sha256sum). */
export function fingerprintLine(sha256: string): string {
  return `${sha256}  ${EXE_NAME}\n`;
}

function listFiles(dir: string, extension?: RegExp): string[] {
  return readdirSync(dir).filter((name) => statSync(path.join(dir, name)).isFile() && (extension === undefined || extension.test(name))).sort();
}

/** Файлы страницы окна, включая вложенные папки (ui/shell: стили и шрифты общей оболочки): пути относительно ui, через «/». */
export function listUiFiles(dir: string, prefix = ''): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) found.push(...listUiFiles(full, `${prefix}${name}/`));
    else found.push(`${prefix}${name}`);
  }
  return found;
}

function main(): void {
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(path.join(stage, 'src'), { recursive: true });

  const assets: Record<string, string> = {};
  // Исходники: типы вырезаются заранее (внутри exe запускается обычный JavaScript), имена остаются «.ts» — так зовут друг друга модули.
  for (const name of listFiles(path.join(root, 'src'), /\.ts$/)) {
    const out = path.join(stage, 'src', name);
    writeFileSync(out, stripTypeScriptTypes(readFileSync(path.join(root, 'src', name), 'utf8'), { mode: 'strip' }));
    assets[`src/${name}`] = out;
  }
  for (const name of listUiFiles(path.join(root, 'ui'))) assets[`ui/${name}`] = path.join(root, 'ui', name);
  // package.json внутри exe: оттуда окно берёт версию для подписи.
  assets['package.json'] = path.join(root, 'package.json');

  const bootFile = path.join(stage, 'sea-boot.cjs');
  copyFileSync(path.join(root, 'build', 'sea-boot.cjs'), bootFile);
  const blob = path.join(stage, 'workbay.blob');
  const config = path.join(stage, 'sea-config.json');
  writeFileSync(config, JSON.stringify({ main: bootFile, output: blob, disableExperimentalSEAWarning: true, assets }, null, 2));
  execFileSync(process.execPath, ['--experimental-sea-config', config], { stdio: 'inherit' });

  // Копия node.exe → Workbay.exe: включаем «предохранитель» SEA (…:0 → …:1), убираем подпись, кладём blob в ресурсы.
  copyFileSync(process.execPath, exePath);
  const exe = readFileSync(exePath);
  const sentinel = Buffer.from(`${FUSE}:0`);
  const at = exe.indexOf(sentinel);
  if (at < 0) throw new Error('В node.exe нет места для вложения (нужен Node 24 с поддержкой SEA).');
  exe[at + sentinel.length - 1] = 0x31;
  writeFileSync(exePath, stripAuthenticode(exe));
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'build', 'inject-sea-blob.ps1'), '-Exe', exePath, '-Blob', blob], { stdio: 'inherit' });

  // Автор, версия и значок: после вложения (оно уже в ресурсах), до отпечатка.
  const version = (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;
  writeFileSync(exePath, brandExe(readFileSync(exePath), version, readFileSync(path.join(root, 'ui', 'workbay.ico'))));

  const sha256 = createHash('sha256').update(readFileSync(exePath)).digest('hex');
  writeFileSync(`${exePath}.sha256`, fingerprintLine(sha256));

  rmSync(stage, { recursive: true, force: true });
  console.log(`Готово: ${exePath} (${Math.round(statSync(exePath).size / 1024 / 1024)} МБ)`);
  console.log(`SHA256: ${sha256}`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
