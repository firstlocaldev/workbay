import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// @ts-expect-error: чистый JS-модуль страницы без типов; кладёт функции в globalThis.workbayEta
await import('../ui/job-eta.js');
// @ts-expect-error: чистый JS-модуль страницы без типов; кладёт функции в globalThis.workbaySummary
await import('../ui/summary.js');
// @ts-expect-error: чистый JS-модуль страницы без типов
import { Translator } from '../ui/page-i18n-text.js';

const eta = (globalThis as unknown as { workbayEta: { remainingMinutes(elapsedMs: number, typical: { min: number; max: number } | null): number | null } }).workbayEta;
const plates = (globalThis as unknown as { workbaySummary: { memoryText(runningMb: number, budgetMb: number): string; countText(used: number, total: number): string } }).workbaySummary;
const MIN = 60_000;
const TYPICAL = { min: 30, max: 50 };

// ---- «осталось ~N мин» ----

test('осталось: сразу после старта — середина обычного времени (40 мин); дальше убывает', () => {
  assert.equal(eta.remainingMinutes(0, TYPICAL), 40);
  assert.equal(eta.remainingMinutes(1 * MIN, TYPICAL), 40, '39,2 округляется вверх: «около»');
  assert.equal(eta.remainingMinutes(10 * MIN + 30_000, TYPICAL), 32);
  assert.equal(eta.remainingMinutes(25 * MIN, TYPICAL), 20);
  assert.equal(eta.remainingMinutes(39 * MIN, TYPICAL), 9);
  assert.equal(eta.remainingMinutes(45 * MIN, TYPICAL), 4);
});

test('осталось: у верхней границы остаётся «1 мин», потом null; никогда 0', () => {
  assert.equal(eta.remainingMinutes(49 * MIN + 59_000, TYPICAL), 1);
  assert.equal(eta.remainingMinutes(50 * MIN, TYPICAL), null, 'дольше обычного: окно скажет «идёт дольше обычного», а не 0 и не отрицательное');
  assert.equal(eta.remainingMinutes(500 * MIN, TYPICAL), null);
});

test('осталось: целое число, не меньше 1 и не растёт со временем (перебор по секундам)', () => {
  let previous = Infinity;
  for (let seconds = 0; seconds < 50 * 60; seconds += 7) {
    const left = eta.remainingMinutes(seconds * 1000, TYPICAL);
    assert.ok(left !== null && Number.isInteger(left) && left >= 1, `${seconds} с → ${left}`);
    assert.ok(left <= previous, `${seconds} с: ${left} > ${previous}`);
    previous = left;
  }
});

test('осталось: мусор на входе не ломает — время <0, NaN, не число считаются началом; плохое «обычное время» — null', () => {
  assert.equal(eta.remainingMinutes(-5 * MIN, TYPICAL), 40);
  assert.equal(eta.remainingMinutes(Number.NaN, TYPICAL), 40);
  assert.equal(eta.remainingMinutes(undefined as unknown as number, TYPICAL), 40);
  for (const bad of [null, undefined, {}, { min: 0, max: 5 }, { min: 10, max: 5 }, { min: Number.NaN, max: 5 }, { min: 5, max: Infinity }, { min: -1, max: 5 }]) {
    assert.equal(eta.remainingMinutes(MIN, bad as never), null, JSON.stringify(bad));
  }
});

test('осталось: короткая задача (создание профиля 4–6 мин) тоже считается', () => {
  assert.equal(eta.remainingMinutes(0, { min: 4, max: 6 }), 5);
  assert.equal(eta.remainingMinutes(5 * MIN, { min: 4, max: 6 }), 1);
  assert.equal(eta.remainingMinutes(3 * MIN, { min: 4, max: 6 }), 3);
  assert.equal(eta.remainingMinutes(6 * MIN, { min: 4, max: 6 }), null);
});

// ---- плашки железа ----

test('плашка памяти: «0 из 24 ГБ», ГБ округляются до целых', () => {
  assert.equal(plates.memoryText(0, 24 * 1024), '0 из 24 ГБ');
  assert.equal(plates.memoryText(5 * 1024 + 512, 24 * 1024), '6 из 24 ГБ');
  assert.equal(plates.memoryText(5 * 1024 + 511, 24 * 1024 + 300), '5 из 24 ГБ');
  assert.equal(plates.memoryText(4608, 8704), '5 из 9 ГБ');
  assert.doesNotMatch(plates.memoryText(7 * 1024 + 700, 23 * 1024 + 900), /[.,]/);
});

test('плашки ядер и профилей: «0 из 14», «1 из 3»', () => {
  assert.equal(plates.countText(0, 14), '0 из 14');
  assert.equal(plates.countText(1, 3), '1 из 3');
});

test('плашки переведены: подпись и значения превращаются в английские без русских букв', () => {
  const dict = JSON.parse(readFileSync(fileURLToPath(new URL('../ui/dict.json', import.meta.url)), 'utf8')) as Record<string, string>;
  const translator = new Translator(dict, /[Ѐ-ӿ]/) as { translate(text: string): string | undefined };
  assert.equal(translator.translate('Память: занято профилями'), 'Memory: used by profiles');
  assert.equal(translator.translate('Ядра'), 'Cores');
  assert.equal(translator.translate(plates.memoryText(0, 24 * 1024)), '0 of 24 GB');
  assert.equal(translator.translate(plates.countText(0, 14)), '0 of 14');
  assert.equal(translator.translate('Осталось ~12 мин'), 'About 12 min left');
});
