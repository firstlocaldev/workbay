import { createInterface } from 'node:readline/promises';
import { PROXY_URL_ENV } from './constants.ts';
import { ProfileError } from './errors.ts';
import type { ProxyPromptIo } from './proxy-prompt.ts';

/** Часть process.stdin, нужная для скрытого ввода (в тестах подменяется). */
export interface HiddenInputSource {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

const ENTER = new Set(['\r', '\n']);
const CTRL_C = '\u0003';
const BACKSPACE = new Set(['\u007f', '\b']);
const ESCAPE = '\u001b';

/**
 * Читает строку без эха (сырой режим консоли): ничего не показывает, Backspace стирает, Ctrl+C отменяет.
 * Без консоли (ввод из файла/трубы) отказывается: пароль не должен идти через историю или аргументы.
 */
export function readHiddenLine(input: HiddenInputSource, output: { write(text: string): unknown }, question: string): Promise<string> {
  if (!input.isTTY || !input.setRawMode) {
    return Promise.reject(new ProfileError('no-console', `Пароль вводится только в окне консоли. Запустите команду в терминале или задайте переменную ${PROXY_URL_ENV}.`));
  }
  const setRawMode = input.setRawMode.bind(input);
  return new Promise<string>((resolve, reject) => {
    let typed: string[] = [];
    let escape: 'none' | 'start' | 'sequence' = 'none';
    const finish = (settle: () => void): void => {
      input.off('data', onData);
      setRawMode(false);
      input.pause();
      output.write('\n');
      settle();
    };
    const onData = (chunk: Buffer | string): void => {
      for (const char of chunk.toString('utf8')) {
        // Стрелки и подобное («ESC [ A») — не часть пароля: пропускаем всю последовательность.
        if (escape === 'start') {
          escape = char === '[' || char === 'O' ? 'sequence' : 'none';
          continue;
        }
        if (escape === 'sequence') {
          if (char >= '@' && char <= '~') escape = 'none';
          continue;
        }
        if (ENTER.has(char)) return finish(() => resolve(typed.join('')));
        if (char === CTRL_C) return finish(() => reject(new ProfileError('cancelled', 'Ввод отменён.')));
        if (char === ESCAPE) escape = 'start';
        else if (BACKSPACE.has(char)) typed = typed.slice(0, -1);
        else if (char >= ' ') typed.push(char);
      }
    };
    output.write(question);
    setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

/** Обычный вопрос в консоли. */
async function askLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** Ввод и вывод диалога о прокси в настоящей консоли. */
export const consoleProxyPromptIo: ProxyPromptIo = {
  ask: askLine,
  askSecret: (question) => readHiddenLine(process.stdin, process.stdout, question),
  print: (line) => console.log(line),
};
