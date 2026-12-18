import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// @ts-expect-error: чистый JS-модуль страницы без типов
import { cookieStorage } from '../ui/page-i18n.js';

/** Cookie браузера: присвоение добавляет одну запись, чтение отдаёт все. */
function cookieJar() {
  const jar = new Map<string, string>();
  return {
    get cookie() { return [...jar].map(([key, value]) => `${key}=${value}`).join('; '); },
    set cookie(line: string) { const [pair = ''] = line.split(';'); const at = pair.indexOf('='); jar.set(pair.slice(0, at), pair.slice(at + 1)); },
  };
}

test('язык окна: выбор в cookie читается обратно и не путается с чужими cookie', () => {
  const doc = cookieJar();
  doc.cookie = 'other.lang=ru';
  const storage = cookieStorage(doc);
  assert.equal(storage.getItem('lang'), null);
  storage.setItem('lang', 'en');
  assert.equal(cookieStorage(doc).getItem('lang'), 'en');
});

test('язык окна: страница помнит выбор в cookie — порт у окна каждый раз новый', () => {
  assert.match(readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8'), /data-storage="cookie"/);
});

test('язык окна: свой перевод уже есть — браузер не предлагает переводчик поверх окна', () => {
  assert.match(readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8'), /<meta name="google" content="notranslate">/);
});
