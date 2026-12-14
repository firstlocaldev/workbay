import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ProfileError } from './errors.ts';
import { IS_EXE, readUiAssetFromExe } from './runtime.ts';
import { ShortcutManager, type ShortcutLauncher } from './shortcut.ts';

export const APP_SHORTCUT_NAME = 'Workbay';
export const APP_SHORTCUT_DESCRIPTION = 'Workbay: профили в изолированных виртуальных машинах';
const LAUNCHER_FILE_NAME = 'workbay-app.vbs';
const PROFILE_LAUNCHER_FILE_NAME = 'workbay-start.vbs';
const ICON_FILE_NAME = 'workbay.ico';
const DEFAULT_WINDIR = process.env['SystemRoot'] ?? 'C:\\Windows';

/** Пути в кавычках; кавычка и управляющие символы внутри пути не допускаются. */
function assertSafePaths(...values: (string | undefined)[]): void {
  for (const value of values) {
    if (value !== undefined && /["\u0000-\u001f]/.test(value)) throw new ProfileError('shortcut', 'Путь к программе содержит недопустимый символ.');
  }
}

/** Каталог запуска: рядом с cli.ts, а у Workbay.exe (cli.ts нет) — рядом с самим exe. */
function launcherDirectory(nodePath: string, cliPath: string | undefined): string {
  return path.dirname(cliPath ?? nodePath);
}

/** Команда запуска для строки VBScript: `"node" "cli.ts"` или (у Workbay.exe) только `"Workbay.exe"`; кавычки удвоены. */
function programCommand(nodePath: string, cliPath: string | undefined): string {
  return `""${nodePath}""${cliPath === undefined ? '' : ` ""${cliPath}""`}`;
}

/** Скрипт запуска без чёрного окна консоли: wscript запускает node (или Workbay.exe) скрыто (окно 0), не дожидаясь его. */
export function buildLauncherScript(nodePath: string, cliPath?: string): string {
  assertSafePaths(nodePath, cliPath);
  return [
    'Set shell = CreateObject("WScript.Shell")',
    `shell.CurrentDirectory = "${launcherDirectory(nodePath, cliPath)}"`,
    `shell.Run "${programCommand(nodePath, cliPath)} app", 0, False`,
    '',
  ].join('\r\n');
}

/** Скрытый запуск профиля: id приходит параметром ярлыка и проверяется (латиница, цифры, дефис), в команду попадает только он. */
export function buildProfileLauncherScript(nodePath: string, cliPath?: string): string {
  assertSafePaths(nodePath, cliPath);
  return [
    'Set shell = CreateObject("WScript.Shell")',
    `shell.CurrentDirectory = "${launcherDirectory(nodePath, cliPath)}"`,
    'Set check = CreateObject("VBScript.RegExp")',
    'check.Pattern = "^[a-z0-9][a-z0-9-]{0,31}$"',
    'If WScript.Arguments.Count = 1 Then',
    '  If check.Test(WScript.Arguments(0)) Then',
    `    shell.Run "${programCommand(nodePath, cliPath)} start " & WScript.Arguments(0), 0, False`,
    '  End If',
    'End If',
    '',
  ].join('\r\n');
}

/** UTF-16 с меткой: wscript так читает русские буквы в пути (например, в имени пользователя). */
async function writeUtf16(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
}

/**
 * Значок лежит рядом с проектом в ui/ (у Workbay.exe — среди вложений); копия — в папке данных, чтобы ярлыки не зависели от места
 * проекта. Нет файла — ярлык без значка.
 */
async function copyIcon(home: string, cliPath: string | undefined): Promise<string | undefined> {
  const target = path.join(path.resolve(home), ICON_FILE_NAME);
  try {
    if (cliPath !== undefined) await copyFile(path.join(path.dirname(cliPath), '..', 'ui', ICON_FILE_NAME), target);
    else if (IS_EXE) await writeFile(target, await readUiAssetFromExe(ICON_FILE_NAME));
    else return undefined;
    return target;
  } catch {
    return undefined;
  }
}

/** Пишет скрипт запуска в папку данных. */
export async function writeLauncherScript(home: string, nodePath: string, cliPath?: string): Promise<string> {
  const file = path.join(path.resolve(home), LAUNCHER_FILE_NAME);
  await writeUtf16(file, buildLauncherScript(nodePath, cliPath));
  return file;
}

/** Запуск ярлыков профилей без окна консоли: скрипт .vbs и значок в папке данных, цель ярлыка — wscript. */
export async function hiddenProfileLauncher(home: string, nodePath: string, cliPath: string | undefined, windir = DEFAULT_WINDIR): Promise<ShortcutLauncher> {
  const scriptPath = path.join(path.resolve(home), PROFILE_LAUNCHER_FILE_NAME);
  await writeUtf16(scriptPath, buildProfileLauncherScript(nodePath, cliPath));
  const iconPath = await copyIcon(home, cliPath);
  return { nodePath, cliPath, hidden: { wscriptPath: path.join(windir, 'System32', 'wscript.exe'), scriptPath }, ...(iconPath ? { iconPath } : {}) };
}

/** Ярлык «Workbay» на рабочем столе: двойной клик открывает окно приложения. */
export async function createAppShortcut(shortcuts: Pick<ShortcutManager, 'createLink'>, home: string, nodePath: string, cliPath: string | undefined, windir = DEFAULT_WINDIR): Promise<string> {
  const script = await writeLauncherScript(home, nodePath, cliPath);
  const icon = await copyIcon(home, cliPath);
  return shortcuts.createLink({
    name: APP_SHORTCUT_NAME,
    target: path.join(windir, 'System32', 'wscript.exe'),
    arguments: `"${script}"`,
    workingDirectory: launcherDirectory(nodePath, cliPath),
    description: APP_SHORTCUT_DESCRIPTION,
    ...(icon ? { icon } : {}),
  });
}
