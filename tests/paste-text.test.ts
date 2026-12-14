import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readHostClipboard } from '../src/clipboard.ts';
import { ProfileError } from '../src/errors.ts';
import { PASTE_MAX_CHARS, ProfilePaster, planPaste, type PasteStep } from '../src/paste-text.ts';
import { keyboardScancodesArgs, keyboardStringArgs } from '../src/vbox-commands.ts';

const EN = ['1d', '2a', '3b', 'bb', 'aa', '9d'];
const RU = ['1d', '2a', '3c', 'bc', 'aa', '9d'];
const keys = (codes: string[]): PasteStep => ({ kind: 'keys', codes });
const text = (value: string): PasteStep => ({ kind: 'text', text: value });
const BOTH = ['en-US', 'ru'];
const errorCode = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return error instanceof ProfileError ? error.code : 'other';
  }
  return 'none';
};

test('латиница: переключение на английскую, печать, возврат не нужен (она первая)', () => {
  assert.deepEqual(planPaste('Hello, World 123!', BOTH), [keys(EN), text('Hello, World 123!')]);
});

test('русский текст: переключение на русскую, буквы ЙЦУКЕН → клавиши QWERTY, возврат на первую', () => {
  assert.deepEqual(planPaste('привет', BOTH), [keys(RU), text('ghbdtn'), keys(EN)]);
  assert.deepEqual(planPaste('Ёё Жж Э', BOTH), [keys(RU), text('~` :; "'), keys(EN)]);
});

test('смешанный текст режется по алфавиту; пробелы и цифры остаются в текущем куске', () => {
  assert.deepEqual(planPaste('Привет world', BOTH), [keys(RU), text('Ghbdtn '), keys(EN), text('world')]);
  assert.deepEqual(planPaste('abc привет abc', BOTH), [keys(EN), text('abc '), keys(RU), text('ghbdtn '), keys(EN), text('abc')]);
});

test('знаки: русские «.,;:?"№» из клавиш US; знак, которого нет в русской раскладке (@ #), уходит в латинский кусок', () => {
  assert.deepEqual(planPaste('да, нет.', BOTH), [keys(RU), text('lf? ytn/'), keys(EN)]);
  assert.deepEqual(planPaste('а@б', BOTH), [keys(RU), text('f'), keys(EN), text('@'), keys(RU), text(',') , keys(EN)]);
  assert.deepEqual(planPaste('№1', BOTH), [keys(RU), text('#1'), keys(EN)]);
});

test('перевод строки и табуляция — сканкодами Enter/Tab, CRLF как один перевод; текст разбивается вокруг', () => {
  assert.deepEqual(planPaste('a\r\nb\tc', BOTH), [keys(EN), text('a'), keys(['1c', '9c']), text('b'), keys(['0f', '8f']), text('c')]);
});

test('русская первая в списке (без английской): печатается её горячей клавишей F1, возврат не нужен', () => {
  assert.deepEqual(planPaste('привет', ['ru', 'de']), [keys(EN), text('ghbdtn')]);
});

test('ошибки до начала печати: пусто, пробелы, слишком длинно, недоступный знак', () => {
  assert.equal(errorCode(() => planPaste('', BOTH)), 'paste-empty');
  assert.equal(errorCode(() => planPaste('  \r\n\t ', BOTH)), 'paste-empty');
  assert.equal(errorCode(() => planPaste('a'.repeat(PASTE_MAX_CHARS + 1), BOTH)), 'paste-too-long');
  assert.doesNotThrow(() => planPaste('a'.repeat(PASTE_MAX_CHARS), BOTH));
  for (const bad of ['aéb', 'emoji 🚀', 'ґ', 'a\u0000b', '日本語']) assert.equal(errorCode(() => planPaste(bad, BOTH)), 'paste-unsupported', bad);
});

test('сообщение об ошибке не содержит сам текст (там может быть пароль)', () => {
  try {
    planPaste('secret-пароль-é', BOTH);
    assert.fail('должна быть ошибка');
  } catch (error) {
    assert.ok(error instanceof ProfileError);
    assert.ok(!error.message.includes('secret') && !error.message.includes('é'));
  }
});

test('нет нужной раскладки в профиле — понятная ошибка, ничего не печатается', () => {
  assert.equal(errorCode(() => planPaste('привет', ['en-US'])), 'paste-unsupported');
  assert.equal(errorCode(() => planPaste('hello', ['ru'])), 'paste-unsupported');
  assert.deepEqual(planPaste('123 .', ['ru']), [keys(EN), text('123 /')]);
});

test('старый профиль (без горячих клавиш): латиница печатается без переключений, русское — отдельная ошибка', () => {
  assert.deepEqual(planPaste('Hello\nWorld', undefined), [text('Hello'), keys(['1c', '9c']), text('World')]);
  assert.equal(errorCode(() => planPaste('привет', undefined)), 'paste-legacy');
});

test('команды VBoxManage: строка и сканкоды отдельными аргументами, без оболочки; плохие значения отклоняются', () => {
  assert.deepEqual(keyboardStringArgs('workbay-abc123', 'a b"; calc & $(x)'), ['controlvm', 'workbay-abc123', 'keyboardputstring', 'a b"; calc & $(x)']);
  assert.deepEqual(keyboardScancodesArgs('workbay-abc123', EN), ['controlvm', 'workbay-abc123', 'keyboardputscancode', ...EN]);
  for (const bad of ['', 'é', 'a\nb', 'привет']) assert.throws(() => keyboardStringArgs('workbay-abc123', bad), ProfileError);
  for (const bad of [[], ['zz'], ['1d;calc'], ['1d2a']]) assert.throws(() => keyboardScancodesArgs('workbay-abc123', bad), ProfileError);
  assert.throws(() => keyboardStringArgs('-bad', 'a'), ProfileError);
  assert.throws(() => keyboardStringArgs('vm; calc', 'a'), ProfileError);
});

function paster(clip: string, state = 'running') {
  const calls: string[] = [];
  const instance = new ProfilePaster({
    vbox: {
      getVmInfo: async (vm) => { calls.push(`info ${vm}`); return { state }; },
      typeScancodes: async (vm, codes) => { calls.push(`keys ${vm} ${codes.join(' ')}`); },
      typeString: async (vm, value) => { calls.push(`text ${vm} ${value}`); },
    },
    readClipboard: async () => clip,
    sleep: async () => undefined,
  });
  return { instance, calls };
}

test('вставка: команды идут только к ВМ этого профиля, по порядку; итог не содержит текста', async () => {
  const { instance, calls } = paster('Привет, test');
  const message = await instance.paste({ keyboardLayouts: BOTH }, 'workbay-abc123');
  assert.deepEqual(calls, ['info workbay-abc123', `keys workbay-abc123 ${RU.join(' ')}`, 'text workbay-abc123 Ghbdtn? ', `keys workbay-abc123 ${EN.join(' ')}`, 'text workbay-abc123 test']);
  assert.ok(!message.includes('test') && !message.includes('Привет'));
});

test('вставка: профиль не запущен или ошибка в тексте — ни одной команды печати', async () => {
  const stopped = paster('abc', 'stopped');
  await assert.rejects(stopped.instance.paste({ keyboardLayouts: BOTH }, 'workbay-abc123'), (e) => e instanceof ProfileError && e.code === 'paste-not-running');
  assert.deepEqual(stopped.calls, ['info workbay-abc123']);
  const bad = paster('abc é');
  await assert.rejects(bad.instance.paste({ keyboardLayouts: BOTH }, 'workbay-abc123'), ProfileError);
  assert.deepEqual(bad.calls, ['info workbay-abc123']);
  const empty = paster('');
  await assert.rejects(empty.instance.paste({ keyboardLayouts: BOTH }, 'workbay-abc123'), (e) => e instanceof ProfileError && e.code === 'paste-empty');
});

test('буфер обмена читается скрытым PowerShell, ответ base64, скрипт фиксированный', async () => {
  const seen: string[] = [];
  const result = await readHostClipboard(async (script) => {
    seen.push(script);
    return `${Buffer.from('Привет a', 'utf8').toString('base64')}\r\n`;
  });
  assert.equal(result, 'Привет a');
  assert.match(seen[0]!, /Get-Clipboard -Raw/);
  assert.match(seen[0]!, new RegExp(`${PASTE_MAX_CHARS + 1}`));
});

test('запрос «Вставить текст» несёт только id профиля: текст из запроса не принимается, плохой id — отказ', async () => {
  const { parseProfileAction } = await import('../src/app-input.ts');
  assert.deepEqual(parseProfileAction({ id: 'abc123' }, false), { id: 'abc123' });
  for (const bad of [{ id: 'abc123', text: 'x' }, { id: '..\\x' }, { id: '' }, {}, null, 'abc123']) assert.throws(() => parseProfileAction(bad, false), ProfileError);
});
