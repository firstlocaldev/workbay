import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_VBOXMANAGE_PATH } from './constants.ts';
import { ProfileError } from './errors.ts';

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { shell?: boolean; windowsHide?: boolean; timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

const execFileAsync = promisify(execFile) as unknown as ExecFileFn;
const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
/** Импорт готового Windows (несколько ГБ) идёт заметно дольше обычной команды. */
const IMPORT_TIMEOUT_MS = 90 * 60 * 1000;
/** Сколько строк и знаков ответа VirtualBox показать человеку в тексте ошибки. */
const ERROR_DETAIL_LINES = 2;
const ERROR_DETAIL_MAX_CHARS = 300;
/** Аргументы короче этого не прячем: это флаги и числа, а не данные профиля. */
const REDACT_MIN_ARG_LENGTH = 4;

/**
 * Причина отказа из ответа VirtualBox («VBoxManage.exe: error: …»), чтобы человек и мы видели, что случилось.
 * Значения аргументов команды вырезаются: среди них могут быть данные профиля.
 */
export function vboxErrorDetail(stderr: string, args: readonly string[]): string {
  let text = stderr
    .split(/\r?\n/)
    .filter((line) => /error:/i.test(line))
    .map((line) => line.replace(/^.*?error:\s*/i, '').trim())
    .filter(Boolean)
    .slice(0, ERROR_DETAIL_LINES)
    .join(' ');
  for (const arg of args.slice(1)) {
    if (arg.length >= REDACT_MIN_ARG_LENGTH) text = text.split(arg).join('…');
  }
  return text.length > ERROR_DETAIL_MAX_CHARS ? `${text.slice(0, ERROR_DETAIL_MAX_CHARS)}…` : text;
}

/** Всё, что умеет «запустить VBoxManage с аргументами»; в тестах подменяется записывающим объектом. */
export interface VBoxCommandRunner {
  run(args: readonly string[]): Promise<string>;
}

/** Единственное место, где запускается VBoxManage: только execFile с массивом аргументов, без оболочки. */
export class VBoxRunner implements VBoxCommandRunner {
  private readonly vboxManagePath: string;
  private readonly execFileFn: ExecFileFn;

  constructor(vboxManagePath: string = DEFAULT_VBOXMANAGE_PATH, exec: ExecFileFn = execFileAsync) {
    this.vboxManagePath = vboxManagePath;
    this.execFileFn = exec;
  }

  async run(args: readonly string[]): Promise<string> {
    if (args.length === 0) throw new ProfileError('empty-command', 'Пустая команда VirtualBox.');
    try {
      const { stdout } = await this.execFileFn(this.vboxManagePath, args, { shell: false, windowsHide: true, timeout: args[0] === 'import' ? IMPORT_TIMEOUT_MS : COMMAND_TIMEOUT_MS });
      return stdout;
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') {
        throw new ProfileError('no-virtualbox', 'VirtualBox не найден. Установите VirtualBox 7 и повторите.');
      }
      // В текст не кладём аргументы команды: среди них могут быть данные профиля.
      const detail = vboxErrorDetail(String((error as { stderr?: unknown }).stderr ?? ''), args);
      throw new ProfileError('vbox-failed', `VirtualBox не выполнил команду «${args[0]}».${detail ? ` Ответ VirtualBox: ${detail}` : ''}`);
    }
  }
}
