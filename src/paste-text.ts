import { ProfileError } from './errors.ts';
import { layoutsFor, layoutSwitchScancodes } from './keyboard-layouts.ts';
import type { Profile } from './profile.ts';

/**
 * «Вставить текст»: буфер обмена хоста печатается в гостя через VBoxManage (сканкоды US-клавиатуры).
 * Гостю подходит любая раскладка: перед каждым куском Workbay переключает её прямой горячей клавишей (см. keyboard-layouts),
 * а русские буквы печатает клавишами US-раскладки на тех же местах. Текст нигде не логируется (в нём могут быть пароли).
 */
export const PASTE_MAX_CHARS = 4000;
/** Пауза после переключения раскладки: Windows меняет её не мгновенно. */
export const PASTE_SWITCH_DELAY_MS = 300;

export type PasteStep = { kind: 'keys'; codes: string[] } | { kind: 'text'; text: string };

const ENTER_SCANCODES = ['1c', '9c'];
const TAB_SCANCODES = ['0f', '8f'];

const RU_LETTERS_LOWER = 'йцукенгшщзхъфывапролджэячсмитьбюё';
const US_KEYS_LOWER = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
const RU_LETTERS_UPPER = RU_LETTERS_LOWER.toUpperCase();
const US_KEYS_UPPER = 'QWERTYUIOP{}ASDFGHJKL:"ZXCVBNM<>~';

/** Русская буква → символ US-клавиши на том же месте (ЙЦУКЕН ↔ QWERTY). */
const RU_LETTER_TO_US: ReadonlyMap<string, string> = new Map([
  ...[...RU_LETTERS_LOWER].map((ch, i): [string, string] => [ch, US_KEYS_LOWER[i]!]),
  ...[...RU_LETTERS_UPPER].map((ch, i): [string, string] => [ch, US_KEYS_UPPER[i]!]),
]);

/** Знаки, которые русская раскладка даёт сама: что нажать на US-клавиатуре, чтобы получить этот знак. Остальные ASCII — только латиницей. */
const RU_PUNCTUATION_TO_US: ReadonlyMap<string, string> = new Map([
  ['.', '/'], [',', '?'], ['/', '|'], ['"', '@'], ['№', '#'], [';', '$'], [':', '^'], ['?', '&'],
  ...[...' 0123456789!%*()-_=+\\'].map((ch): [string, string] => [ch, ch]),
]);

type Script = 'en' | 'ru';
const FIRST_PRINTABLE = 0x20;
const LAST_PRINTABLE = 0x7e;

/** Какими раскладками набирается знак: [] — не набрать никак. */
function scriptsFor(ch: string): Script[] {
  if (RU_LETTER_TO_US.has(ch) || ch === '№') return ['ru'];
  const code = ch.charCodeAt(0);
  if (ch.length !== 1 || code < FIRST_PRINTABLE || code > LAST_PRINTABLE) return [];
  return RU_PUNCTUATION_TO_US.has(ch) ? ['en', 'ru'] : ['en'];
}

const isKeyChar = (ch: string): boolean => ch === '\n' || ch === '\t';

/**
 * Разбирает текст на шаги: переключение раскладки, печать, Enter/Tab сканкодами. Ничего не печатает: любая ошибка — до начала.
 * layoutIds нет — профиль старый, без горячих клавиш: печатается только латиница и знаки (раскладку не переключаем).
 */
export function planPaste(rawText: string, layoutIds: readonly string[] | undefined): PasteStep[] {
  const text = rawText.replace(/\r\n?/g, '\n');
  if (text.trim() === '') throw new ProfileError('paste-empty', 'В буфере обмена нет текста. Скопируйте текст на этом компьютере и повторите.');
  if (text.length > PASTE_MAX_CHARS) throw new ProfileError('paste-too-long', `Текст слишком длинный: вставка принимает не больше ${PASTE_MAX_CHARS} знаков.`);

  const legacy = layoutIds === undefined;
  const layouts = layoutsFor(layoutIds);
  const position = (script: Script): number => layouts.findIndex((layout) => layout.id === (script === 'en' ? 'en-US' : 'ru'));
  const allowed: Script[] = legacy ? ['en'] : (['en', 'ru'] as const).filter((script) => position(script) >= 0);

  const chars = [...text];
  const steps: PasteStep[] = [];
  let current: Script | undefined;
  let buffer = '';
  let switched = false;
  const flush = (): void => {
    if (buffer) steps.push({ kind: 'text', text: buffer });
    buffer = '';
  };
  const switchTo = (script: Script): void => {
    flush();
    current = script;
    if (!legacy) {
      steps.push({ kind: 'keys', codes: layoutSwitchScancodes(position(script)) });
      switched = true;
    }
  };

  // Раскладка первого куска — у первого знака, который набирается только одной раскладкой; иначе первая доступная.
  const firstForced = chars
    .map((ch) => (isKeyChar(ch) ? [] : scriptsFor(ch).filter((script) => allowed.includes(script))))
    .find((options) => options.length === 1);

  chars.forEach((ch, index) => {
    if (isKeyChar(ch)) {
      flush();
      steps.push({ kind: 'keys', codes: ch === '\n' ? ENTER_SCANCODES : TAB_SCANCODES });
      return;
    }
    const options = scriptsFor(ch);
    const usable = options.filter((script) => allowed.includes(script));
    if (usable.length === 0) throw unsupported(options, legacy, index);
    if (current === undefined) switchTo(firstForced?.[0] ?? usable[0]!);
    else if (!usable.includes(current)) switchTo(usable[0]!);
    buffer += current === 'ru' ? (RU_LETTER_TO_US.get(ch) ?? RU_PUNCTUATION_TO_US.get(ch)!) : ch;
  });
  flush();
  // Вернуть раскладку по умолчанию (первую в списке профиля).
  if (switched && current !== undefined && position(current) !== 0) steps.push({ kind: 'keys', codes: layoutSwitchScancodes(0) });
  return steps;
}

/** Ошибка без самого текста: в нём может быть пароль, показывается только место знака. */
function unsupported(options: Script[], legacy: boolean, index: number): ProfileError {
  if (options.includes('ru')) {
    return legacy
      ? new ProfileError('paste-legacy', 'Русский текст в этот профиль вставить нельзя: он создан до появления горячих клавиш раскладок. Передайте текст файлом (кнопка «Передать файлы») или создайте профиль заново.')
      : new ProfileError('paste-unsupported', 'В тексте есть русские буквы, а русской раскладки в этом профиле нет. Передайте текст файлом (кнопка «Передать файлы»).');
  }
  if (options.includes('en')) return new ProfileError('paste-unsupported', 'В этом профиле нет английской раскладки: латиницу и знаки вставить нельзя.');
  return new ProfileError('paste-unsupported', `Вставка не умеет набирать знак № ${index + 1}: поддерживаются латиница, русские буквы, цифры, обычные знаки, перевод строки и табуляция. Остальное передайте файлом (кнопка «Передать файлы»).`);
}

export interface PasteDeps {
  vbox: {
    getVmInfo: (vmName: string) => Promise<{ state: string }>;
    typeScancodes: (vmName: string, codes: readonly string[]) => Promise<void>;
    typeString: (vmName: string, text: string) => Promise<void>;
  };
  /** Текст из буфера обмена хоста (пусто, если там не текст). */
  readClipboard: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

/** Печатает буфер хоста в ВМ профиля. Профиль берётся из хранилища по id, не из запроса. */
export class ProfilePaster {
  private readonly deps: PasteDeps;

  constructor(deps: PasteDeps) {
    this.deps = deps;
  }

  async paste(profile: Pick<Profile, 'keyboardLayouts'>, vmName: string): Promise<string> {
    if ((await this.deps.vbox.getVmInfo(vmName)).state !== 'running') throw new ProfileError('paste-not-running', 'Профиль не запущен: сначала запустите его и дождитесь рабочего стола.');
    const steps = planPaste(await this.deps.readClipboard(), profile.keyboardLayouts);
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let typed = 0;
    for (const step of steps) {
      if (step.kind === 'text') {
        await this.deps.vbox.typeString(vmName, step.text);
        typed += step.text.length;
      } else {
        await this.deps.vbox.typeScancodes(vmName, step.codes);
        await sleep(PASTE_SWITCH_DELAY_MS);
      }
    }
    return `Текст вставлен (${typed} зн.).`;
  }
}
