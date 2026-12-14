import { access, rm } from 'node:fs/promises';
import path from 'node:path';
import { PROFILE_NAME_MAX_LENGTH } from './constants.ts';
import { runPowerShell, type PowerShellRunner } from './dpapi.ts';
import { ProfileError } from './errors.ts';
import { assertValidProfileId } from './profile-id.ts';

/** Что нужно знать о профиле для ярлыка. */
export interface ShortcutProfile {
  id: string;
  name: string;
}

export interface ShortcutLauncher {
  /** Программа, которая запускает CLI: node.exe или сам Workbay.exe. */
  nodePath: string;
  /** Файл cli.ts; у Workbay.exe его нет (команды идут самому exe). */
  cliPath?: string | undefined;
  /**
   * Скрытый запуск без чёрного окна: скрипт .vbs принимает id профиля, ярлык указывает на wscript.exe.
   * Не задан — ярлык запускает node напрямую (окно консоли свёрнуто, но есть).
   */
  hidden?: { wscriptPath: string; scriptPath: string };
  /** Файл значка (.ico) для ярлыка. */
  iconPath?: string;
}

/** Произвольный ярлык (не профиля): например, «Workbay» для запуска окна приложения. */
export interface LinkSpec {
  /** Имя на рабочем столе без «.lnk». */
  name: string;
  target: string;
  arguments: string;
  workingDirectory: string;
  description: string;
  /** Файл значка (.ico). */
  icon?: string;
}

const FALLBACK_SHORTCUT_NAME = 'Профиль';
const SHORTCUT_EXTENSION = '.lnk';
const WINDOW_STYLE_MINIMIZED = 7;
const INVALID_FILE_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g;
const TRAILING_DOTS_AND_SPACES = /[. ]+$/;
const RESERVED_FILE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const READ_STDIN = '[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))|ConvertFrom-Json';

// Значения (путь, цель, аргументы) приходят в скрипт только через stdin (JSON в base64), в текст скрипта они не вставляются.
const CREATE_SCRIPT =
  `$ErrorActionPreference='Stop'; $d=${READ_STDIN}; ` +
  '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($d.path); ' +
  '$s.TargetPath=$d.target; $s.Arguments=$d.arguments; $s.WorkingDirectory=$d.workingDirectory; ' +
  `$s.Description=$d.description; if ($d.icon) { $s.IconLocation=$d.icon }; $s.WindowStyle=${WINDOW_STYLE_MINIMIZED}; $s.Save()`;

const READ_ARGUMENTS_SCRIPT =
  `$ErrorActionPreference='Stop'; $d=${READ_STDIN}; ` +
  '(New-Object -ComObject WScript.Shell).CreateShortcut($d.path).Arguments';

// Путь выводится в base64: PowerShell пишет в консольной кодировке, русские буквы в имени пользователя иначе портятся.
const DESKTOP_SCRIPT =
  "$ErrorActionPreference='Stop'; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetFolderPath('Desktop')))";

/** Безопасное имя файла из человеческого имени профиля. */
export function shortcutFileName(name: string): string {
  let clean = name.replace(INVALID_FILE_NAME_CHARS, '_').replace(TRAILING_DOTS_AND_SPACES, '').trimStart();
  clean = clean.slice(0, PROFILE_NAME_MAX_LENGTH).replace(TRAILING_DOTS_AND_SPACES, '');
  if (!clean) return FALLBACK_SHORTCUT_NAME;
  return RESERVED_FILE_NAME.test(clean) ? `_${clean}` : clean;
}

/** Настоящая папка рабочего стола пользователя (может быть перенесена, например в OneDrive). */
export async function resolveDesktopDir(run: PowerShellRunner = runPowerShell): Promise<string> {
  let output: string;
  try {
    output = Buffer.from((await run(DESKTOP_SCRIPT, '')).trim(), 'base64').toString('utf8');
  } catch {
    output = '';
  }
  if (!output) throw new ProfileError('shortcut', 'Не удалось определить папку рабочего стола.');
  return output;
}

/** Ярлыки профилей на рабочем столе: клик по ярлыку = запуск профиля. */
export class ShortcutManager {
  private readonly desktopDir: string;
  private readonly launcher: ShortcutLauncher;
  private readonly run: PowerShellRunner;

  constructor(desktopDir: string, launcher: ShortcutLauncher, run: PowerShellRunner = runPowerShell) {
    for (const value of [launcher.nodePath, launcher.cliPath, launcher.hidden?.wscriptPath, launcher.hidden?.scriptPath, launcher.iconPath]) {
      if (value?.includes('"')) throw new ProfileError('shortcut', 'Путь к программе содержит недопустимый символ.');
    }
    this.desktopDir = path.resolve(desktopDir);
    this.launcher = launcher;
    this.run = run;
  }

  /** Создаёт ярлык; если под этим именем лежит чужой файл — добавляет id к названию. Возвращает путь ярлыка. */
  async create(profile: ShortcutProfile): Promise<string> {
    assertValidProfileId(profile.id);
    const target = await this.pathForCreate(profile);
    const payload = {
      path: target,
      target: this.launcher.hidden?.wscriptPath ?? this.launcher.nodePath,
      arguments: this.launchArguments(profile.id),
      workingDirectory: path.dirname(this.launcher.cliPath ?? this.launcher.nodePath),
      description: `Профиль: ${profile.name}`,
      icon: this.launcher.iconPath ?? '',
    };
    await this.call(CREATE_SCRIPT, payload);
    return target;
  }

  /** Ярлык приложения: перезаписывает свой прежний (с теми же аргументами), чужой файл с таким именем не трогает. */
  async createLink(spec: LinkSpec): Promise<string> {
    for (const value of [spec.target, spec.arguments, spec.workingDirectory]) {
      if (/[\u0000-\u001f]/.test(value)) throw new ProfileError('shortcut', 'Путь или параметры ярлыка содержат недопустимый символ.');
    }
    const target = path.join(this.desktopDir, `${shortcutFileName(spec.name)}${SHORTCUT_EXTENSION}`);
    if ((await fileExists(target)) && !(await this.isOwnLink(target, spec.arguments))) {
      throw new ProfileError('shortcut', `На рабочем столе уже есть другой файл «${path.basename(target)}». Переименуйте или удалите его и повторите.`);
    }
    await this.call(CREATE_SCRIPT, { path: target, target: spec.target, arguments: spec.arguments, workingDirectory: spec.workingDirectory, description: spec.description, icon: spec.icon ?? '' });
    return target;
  }

  /** Удаляет только свой ярлык этого профиля (по аргументам запуска); чужой файл с таким именем не трогается. */
  async remove(profile: ShortcutProfile): Promise<boolean> {
    assertValidProfileId(profile.id);
    for (const candidate of this.candidatePaths(profile)) {
      if (await this.isOwnShortcut(candidate, profile.id)) {
        await rm(candidate, { force: true });
        return true;
      }
    }
    return false;
  }

  private launchArguments(id: string): string {
    return this.launcher.hidden ? `"${this.launcher.hidden.scriptPath}" ${id}` : this.directArguments(id);
  }

  /** Прежний вид ярлыка (программа напрямую): такие ярлыки тоже считаются своими, чтобы их можно было заменить и удалить. */
  private directArguments(id: string): string {
    return this.launcher.cliPath === undefined ? `start ${id}` : `"${this.launcher.cliPath}" start ${id}`;
  }

  private candidatePaths(profile: ShortcutProfile): string[] {
    const baseName = shortcutFileName(profile.name);
    return [`${baseName}${SHORTCUT_EXTENSION}`, `${baseName} (${profile.id})${SHORTCUT_EXTENSION}`].map((file) => path.join(this.desktopDir, file));
  }

  private async pathForCreate(profile: ShortcutProfile): Promise<string> {
    const [plain, withId] = this.candidatePaths(profile) as [string, string];
    if (!(await fileExists(plain)) || (await this.isOwnShortcut(plain, profile.id))) return plain;
    return withId;
  }

  private async isOwnShortcut(shortcutPath: string, id: string): Promise<boolean> {
    if (!(await fileExists(shortcutPath))) return false;
    return (await this.isOwnLink(shortcutPath, this.launchArguments(id))) || (await this.isOwnLink(shortcutPath, this.directArguments(id)));
  }

  private async isOwnLink(shortcutPath: string, expectedArguments: string): Promise<boolean> {
    return (await this.call(READ_ARGUMENTS_SCRIPT, { path: shortcutPath })).trim() === expectedArguments;
  }

  private async call(script: string, payload: Record<string, string>): Promise<string> {
    const stdin = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    try {
      return await this.run(script, stdin);
    } catch {
      throw new ProfileError('shortcut', 'Не удалось создать или прочитать ярлык на рабочем столе.');
    }
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
