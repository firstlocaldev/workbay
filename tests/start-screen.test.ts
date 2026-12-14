import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Экран «Нужна Windows для профилей»: одна кнопка «Начать», остальное в «Настройках»; ход сборки и Hyper-V в окне.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const html = read('ui/index.html');
const js = read('ui/app.js');
const dict = JSON.parse(read('ui/dict.json')) as Record<string, string>;

const templateScreen = html.slice(html.indexOf('<section id="screen-template"'), html.indexOf('<!-- Список профилей -->'));
const [mainPart = '', settingsPart = ''] = templateScreen.split('<details id="tpl-settings">');
const buttons = (part: string) => [...part.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);

test('экран «Нужна Windows»: заголовок, одна строка пояснения, язык и одна главная кнопка «Начать»', () => {
  assert.match(mainPart, /<h2>Нужна Windows для профилей<\/h2>/);
  assert.match(mainPart, /<p>Делается один раз, около 40 минут\.<\/p>/);
  assert.match(mainPart, /<select id="win-language">/);
  const primary = buttons(mainPart).filter((tag) => !/class="[^"]*secondary/.test(tag));
  assert.equal(primary.length, 1, 'вне «Настроек» ровно одна главная кнопка');
  assert.match(primary[0]!, /id="build-start"/);
  assert.match(mainPart, /<button id="build-start"[^>]*>Начать<\/button>/);
  assert.doesNotMatch(mainPart, /<ol|<li/, 'длинной инструкции нет');
  assert.equal((mainPart.match(/<p\b/g) ?? []).length - (mainPart.match(/class="(hint|error)/g) ?? []).length, 1, 'на экране одна строка пояснения (остальное — подсказки по условию)');
});

test('«Настройки»: сворачиваются (details, закрыты по умолчанию), внутри всё прежнее: вариант, программы, свой ISO, готовый zip, другой образ', () => {
  assert.match(templateScreen, /<details id="tpl-settings">\s*<summary>Настройки<\/summary>/);
  assert.doesNotMatch(templateScreen, /<details id="tpl-settings"[^>]*\sopen/);
  for (const id of ['win-variant', 'app-presets', 'app-groups', 'iso-path', 'iso-pick', 'iso-fetch', 'iso-download', 'ready-path', 'ready-pick', 'import-start', 'image-open-first']) {
    assert.ok(settingsPart.includes(id), `в «Настройках» нет ${id}`);
  }
  assert.equal((settingsPart.match(/name="win-variant" type="radio" value="lite" checked/g) ?? []).length, 1, 'умолчание — облегчённая');
  for (const tag of buttons(settingsPart)) assert.match(tag, /secondary/, `в «Настройках» нет главных кнопок: ${tag}`);
});

test('«Начать» шлёт язык, программы и вариант; свой ISO — только если человек его указал; один запрос template/auto', () => {
  const handler = js.slice(js.indexOf("$('build-start').addEventListener"), js.indexOf('// Вариант Windows и язык образа'));
  assert.match(handler, /api\('template\/auto', body\)/);
  assert.match(handler, /language: \$\('win-language'\)\.value/);
  assert.match(handler, /apps: pickedApps/);
  assert.match(handler, /variant: selectedVariant\(\)/);
  assert.match(handler, /if \(iso\) body\.iso = iso/);
  const check = js.slice(js.indexOf('async function checkDownloadedIso'), js.indexOf('function fillDownloadedIso'));
  assert.ok(check.length > 50 && !/iso-path/.test(check), 'скачанный путь не подставляется в поле: «Начать» берёт его сам на сервере');
});

test('ход сборки: «осталось ~N мин» из job-eta.js вместо «обычно N–M мин · прошло»; скрипт подключён до app.js', () => {
  assert.match(js, /workbayEta\.remainingMinutes\(/);
  assert.match(js, /`Осталось ~\$\{left\} мин`/);
  assert.doesNotMatch(js, /прошло/);
  assert.ok(html.indexOf('/job-eta.js') > 0 && html.indexOf('/job-eta.js') < html.indexOf('/app.js'));
  assert.match(html, /<details id="job-details">\s*<summary>Подробнее<\/summary>/);
  for (const text of ['Осталось ~{n} мин', 'Идёт дольше обычного — подождите ещё.', 'Скачиваю Windows', 'Ставлю Windows и программы', 'Готово']) assert.ok(dict[text], text);
});

test('Hyper-V: предупреждение и кнопка в разметке; кнопка сначала спрашивает подтверждение (что сделает, защита слабее, перезагрузка), и только потом шлёт confirm', () => {
  for (const id of ['hyperv-notice', 'hyperv-on', 'hyperv-restart', 'hyperv-off']) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(html, /Включён Hyper-V: VirtualBox может работать медленно или ронять компьютер\./);
  assert.match(html, /<button id="hyperv-off"[^>]*>Выключить Hyper-V<\/button>/);
  const click = js.slice(js.indexOf("$('hyperv-off').addEventListener"), js.indexOf("for (const button of document.querySelectorAll('button[data-link]')"));
  assert.match(click, /confirmAction\('Выключить Hyper-V\?'/);
  assert.match(click, /защиту Windows/);
  assert.match(click, /станет слабее/);
  assert.match(click, /перезагрузить компьютер/);
  assert.match(click, /администратора/);
  assert.match(click, /act\('hyperv\/disable', \{ confirm: true \}\)/);
  assert.match(js, /'hyperv-off'\]\) \$\(id\)\.disabled = busy/, 'пока идёт другая задача, кнопка недоступна');
  assert.doesNotMatch(js.replace(click, ''), /hyperv\/disable/, 'других путей к выключению нет');
});

test('все новые тексты окна переведены на английский (словарь, без русских букв)', () => {
  for (const text of ['Нужна Windows для профилей', 'Делается один раз, около 40 минут.', 'Начать', 'Настройки', 'Выключить Hyper-V', 'Hyper-V выключен. Перезагрузите компьютер.',
    'Включён Hyper-V: VirtualBox может работать медленно или ронять компьютер.', 'Память: занято профилями']) {
    assert.ok(dict[text] && !/[Ѐ-ӿ]/.test(dict[text]), text);
  }
});
