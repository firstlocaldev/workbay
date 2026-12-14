import { execFile, spawn, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { UiLang } from './app-input.ts';
import { ProfileError } from './errors.ts';

const WINDOW_SIZE = '1120,780';
const BROWSER_PROFILE_DIR = 'app-browser';
const PICK_TIMEOUT_MS = 10 * 60_000;

/** Хром или Эдж (Эдж есть в Windows 10 всегда): окно без вкладок и адресной строки, как отдельное приложение. */
export function findBrowser(env: Record<string, string | undefined> = process.env, exists: (file: string) => boolean = existsSync): string | undefined {
  const bases = [env['ProgramFiles'], env['ProgramFiles(x86)'], env['LOCALAPPDATA']].filter((base): base is string => Boolean(base));
  const relatives = [
    ['Google', 'Chrome', 'Application', 'chrome.exe'],
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ];
  for (const relative of relatives) {
    for (const base of bases) {
      const candidate = path.join(base, ...relative);
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}

type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => { unref(): void };

/** Открывает адрес окна приложения. Свой профиль браузера: окно не мешается с обычным браузером владельца. */
export function openAppWindow(url: string, home: string, find: () => string | undefined = findBrowser, spawnImpl: Spawn = spawn as unknown as Spawn): void {
  const browser = find();
  if (!browser) throw new ProfileError('no-browser', 'Не найден Chrome или Edge: окно Workbay открыть нечем.');
  const args = [`--app=${url}`, `--user-data-dir=${path.join(path.resolve(home), BROWSER_PROFILE_DIR)}`, '--no-first-run', '--no-default-browser-check', `--window-size=${WINDOW_SIZE}`];
  spawnImpl(browser, args, { detached: true, stdio: 'ignore' }).unref();
}

/** Открывает адрес в браузере по умолчанию (без окна консоли). Вызывается только с адресами из белого списка brand.ts. */
export function openInBrowser(url: string, spawnImpl: Spawn = spawn as unknown as Spawn): void {
  spawnImpl('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

/** Скрипт окна «Выбрать файл: заголовок и фильтр зашиты в код, от человека в скрипт ничего не попадает. */
function pickScript(title: string, filter: string): string {
  return (
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms; " +
    '$top=New-Object System.Windows.Forms.Form; $top.TopMost=$true; ' +
    '$d=New-Object System.Windows.Forms.OpenFileDialog; ' +
    `$d.Title='${title}'; $d.Filter='${filter}'; $d.CheckFileExists=$true; $d.Multiselect=$false; ` +
    'if ($d.ShowDialog($top) -eq [System.Windows.Forms.DialogResult]::OK) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($d.FileName)) }'
  );
}

/** Тексты системных окон. В них нет апострофов: они попадают в одинарные кавычки PowerShell. */
export const DIALOG_TEXT: Record<UiLang, { iso: string; isoFilter: string; image: string; imageFilter: string; folder: string; failIso: string; failImage: string; failFolder: string }> = {
  ru: {
    iso: 'Выберите ISO-образ Windows 10', isoFilter: 'Образ диска (*.iso)|*.iso',
    image: 'Выберите образ виртуальной машины', imageFilter: 'Образ (*.ova;*.zip)|*.ova;*.zip',
    folder: 'Выберите папку с файлами для профиля',
    failIso: 'Не удалось открыть окно выбора файла. Введите путь к ISO вручную.',
    failImage: 'Не удалось открыть окно выбора файла. Введите путь к образу вручную.', failFolder: 'Не удалось открыть окно выбора папки. Попробуйте ещё раз.',
  },
  en: {
    iso: 'Select a Windows 10 ISO image', isoFilter: 'Disk image (*.iso)|*.iso',
    image: 'Select a virtual machine image', imageFilter: 'Image (*.ova;*.zip)|*.ova;*.zip',
    folder: 'Select a folder with files for the profile',
    failIso: 'Could not open the file picker. Type the path to the ISO by hand.',
    failImage: 'Could not open the file picker. Type the path to the image by hand.', failFolder: 'Could not open the folder picker. Try again.',
  },
};

function pickFolderScript(title: string): string {
  return (
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms; " +
    "$top=New-Object System.Windows.Forms.Form; $top.TopMost=$true; " +
    `$d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='${title}'; $d.ShowNewFolderButton=$false; ` +
    "if ($d.ShowDialog($top) -eq [System.Windows.Forms.DialogResult]::OK) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($d.SelectedPath)) }"
  );
}

/** Системное окно «Выбрать файл» для ISO. Отмена — null. Путь приходит base64 (русские буквы в консольной кодировке ломаются). */
export const pickIsoFile = (lang: UiLang = 'en'): Promise<string | null> => pickPath(pickScript(DIALOG_TEXT[lang].iso, DIALOG_TEXT[lang].isoFilter), DIALOG_TEXT[lang].failIso);

/** Системное окно «Выбрать файл образа» (.ova или .zip; им же выбирают готовый Windows в мастере). Отмена — null. */
export const pickImageFile = (lang: UiLang = 'en'): Promise<string | null> => pickPath(pickScript(DIALOG_TEXT[lang].image, DIALOG_TEXT[lang].imageFilter), DIALOG_TEXT[lang].failImage);

/** Системное окно «Выбрать папку» (для «Передать файлы»). Отмена — null. */
export const pickFolderPath = (lang: UiLang = 'en'): Promise<string | null> => pickPath(pickFolderScript(DIALOG_TEXT[lang].folder), DIALOG_TEXT[lang].failFolder);

function pickPath(script: string, failMessage: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { shell: false, windowsHide: true, timeout: PICK_TIMEOUT_MS }, (error, stdout) => {
        if (error) {
          reject(new ProfileError('pick-failed', failMessage));
          return;
        }
        const encoded = stdout.trim();
        resolve(encoded ? Buffer.from(encoded, 'base64').toString('utf8') : null);
      });
  });
}
