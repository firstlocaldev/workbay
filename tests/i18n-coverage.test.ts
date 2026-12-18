import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIALOG_TEXT } from '../src/app-window.ts';
import { TEMPLATE_STEPS } from '../src/template-steps.ts';
// @ts-expect-error: чистый JS-модуль страницы без типов
import { Translator } from '../ui/page-i18n-text.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CYRILLIC = /[Ѐ-ӿ]/;
const dict = JSON.parse(readFileSync(path.join(root, 'ui', 'dict.json'), 'utf8')) as Record<string, string>;
const translator = new Translator(dict, CYRILLIC) as { translate(text: string): string | undefined };

/** Файлы, текст которых человек видит только в консоли (командная строка), не в окне. */
const CONSOLE_ONLY = new Set(['cli.ts', 'console-input.ts', 'app-main.ts']);
/** Остальные исключения: внутренние сообщения и таблица системных окон (у неё свои ru/en, см. ниже). */
const NOT_SHOWN = new Set(['app-window.ts', 'app-server.ts', 'paste-text.ts:alphabet']);

/** Допустимо, когда русские буквы нужны по смыслу (в тексте про русскую раскладку). */
const ALLOWED_RUSSIAN_IN_ENGLISH = ['русские буквы', 'Русский', 'русск'];

const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

function literals(source: string): string[] {
  const found: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    if (!CYRILLIC.test(line) || /^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    for (const match of line.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
      const raw = match[1] ?? match[2] ?? match[3] ?? '';
      if (!CYRILLIC.test(raw)) continue;
      // Строки скриптов гостя (комментарии «# …», «rem …») и куски с недописанным ${…} — не подписи окна.
      if (/^(#|rem )/.test(raw) || (raw.match(/\$\{/g) ?? []).length !== (raw.match(/\}/g) ?? []).length) continue;
      found.push(raw.replace(/\\\\/g, '\\').replace(/\$\{[^}]*\}/g, '{x}'));
    }
  }
  return found;
}

test('словарь: у каждой строки есть английский перевод, и он не содержит русских букв', () => {
  const empty = Object.entries(dict).filter(([, value]) => typeof value !== 'string' || value.trim() === '');
  assert.deepEqual(empty, [], 'пустые переводы');
  const russianLeft = Object.entries(dict).filter(([key, value]) => CYRILLIC.test(value) && !/^[{}\w\s]*$/.test(key));
  // Допустимо только когда русские буквы нужны по смыслу (например, пример русской раскладки): перечислить явно.
  assert.deepEqual(russianLeft.map(([key]) => key).filter((key) => !ALLOWED_RUSSIAN_IN_ENGLISH.some((part) => key.includes(part))), [], 'в английском тексте остались русские буквы');
});
test('страница: весь видимый русский текст и подсказки в index.html переведены', () => {
  const html = read('ui/index.html').replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  const texts = [...html.matchAll(/>([^<>]+)</g)].map((m) => m[1] ?? '');
  const attrs = [...html.matchAll(/\s(?:placeholder|title|aria-label|alt)="([^"]*)"/g)].map((m) => m[1] ?? '');
  const missing = [...texts, ...attrs].filter((text) => CYRILLIC.test(text) && translator.translate(text) === undefined);
  assert.deepEqual(missing, []);
});

test('окно (app.js): целые русские фразы переведены; допустимы только куски, которые склеиваются из нескольких', () => {
  const missing = literals(read('ui/app.js')).filter((text) => translator.translate(text) === undefined)
    // «Проверка » + время, «Сбросить профиль «» + имя, «, пояс » — куски составных фраз: целиком они есть в словаре шаблонами.
    .filter((text) => !/(\s|«)$/.test(text) && !/^[,;:]/.test(text));
  assert.deepEqual(missing, []);
});

test('сообщения программы, которые видны в окне (ошибки, ход работы, итоги), переведены на английский', () => {
  const missing: string[] = [];
  for (const name of readdirSync(path.join(root, 'src'))) {
    if (!name.endsWith('.ts') || CONSOLE_ONLY.has(name) || NOT_SHOWN.has(name) || /-script\.ts$/.test(name)) continue;
    for (const text of literals(read(`src/${name}`))) {
      if (/^[а-яё]+$/.test(text) && text.length > 20) continue; // алфавит раскладки
      if (translator.translate(text) === undefined) missing.push(`${name}: ${text}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('составные сообщения: подставленные значения не ломают перевод (ответ VirtualBox, нет места на диске, установка)', () => {
  const samples: Array<[string, RegExp]> = [
    ['VirtualBox не выполнил команду «startvm». Ответ VirtualBox: VERR_NOT_FOUND', /^VirtualBox did not run the command “startvm”\. VirtualBox replied: VERR_NOT_FOUND$/],
    ['Мало места на диске C:\\: для сборки шаблона нужно не меньше 40 ГБ свободно, сейчас 12 ГБ. Освободите место и повторите.', /^Not enough space on drive C:\\: .*12 GB/],
    ['Мало места на диске: нужно не меньше 60 ГБ свободно, сейчас 10 ГБ.', /^Not enough disk space: .*10 GB/],
    ['Скачиваю VirtualBox 7.1.4 (около 110 МБ)…', /^Downloading VirtualBox 7\.1\.4 \(about 110 MB\)…$/],
    ['Firefox: скачиваю с официального сайта…', /^Firefox: downloading from the official site…$/],
    ['Нет связи с сервером скачивания. Проверьте подключение к интернету и повторите.', /Check your internet connection/],
    ['Включён Hyper-V: VirtualBox может работать медленно или ронять компьютер.', /^Hyper-V is on: VirtualBox may run slowly or crash the computer\.$/],
    ['Не удалось выключить Hyper-V (код 5). Выключите его вручную: «Включение или отключение компонентов Windows».', /^Could not turn off Hyper-V \(code 5\)\. Turn it off manually/],
    ['VirtualBox не найден. Установите VirtualBox 7 и повторите.', /^VirtualBox was not found/],
  ];
  for (const [ru, en] of samples) {
    const result = translator.translate(ru);
    assert.ok(result !== undefined && !CYRILLIC.test(result) && en.test(result), `${ru} → ${result}`);
  }
});

test('шаги сборки шаблона: заголовки и подсказки переведены, в заголовках есть примерное время', () => {
  for (const step of TEMPLATE_STEPS) {
    assert.ok(dict[step.title], step.title);
    assert.ok(dict[step.hint], step.hint);
    assert.match(step.title, /\d/, `в заголовке «${step.title}» нет времени`);
  }
});

test('системные окна выбора файла: одинаковый набор текстов на русском и английском, без русских букв и апострофов в английском', () => {
  assert.deepEqual(Object.keys(DIALOG_TEXT.ru).sort(), Object.keys(DIALOG_TEXT.en).sort());
  for (const value of Object.values(DIALOG_TEXT.en)) assert.ok(!CYRILLIC.test(value) && value.length > 5, value);
  for (const value of [...Object.values(DIALOG_TEXT.ru), ...Object.values(DIALOG_TEXT.en)]) assert.ok(!value.includes("'"), `апостроф ломает скрипт PowerShell: ${value}`);
});

test('язык окна: по системе (русский → ru, иначе en), выбранное переключателем запоминается', () => {
  const html = read('ui/index.html');
  assert.match(html, /data-default-lang="auto"/);
  const boot = read('ui/page-i18n-boot.js');
  assert.match(boot, /defaultLang === 'auto' \? systemLang\(\)/);
  assert.match(boot, /\^ru\\b/);
  assert.match(read('ui/page-i18n.js'), /localStorage/);
  assert.match(html, /data-toggle="#top"/);
});

test('подпись диска в форме нового профиля переводится и без причины отказа, и с ней', () => {
  assert.equal(translator.translate('D: — 221 ГБ свободно'), 'D: — 221 GB free');
  assert.equal(translator.translate('C: — 36 ГБ свободно (нужно не меньше 60 ГБ свободно)'), 'C: — 36 GB free (at least 60 GB of free space is needed)');
});
