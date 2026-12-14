import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePickInput } from '../src/app-input.ts';
import { pickTemplateBuildResources } from '../src/host-resources.ts';
import { ProfileError } from '../src/errors.ts';
import { buildTemplateRestoreCommands, buildTemplateVmCommands } from '../src/vbox-commands.ts';
import { TEMPLATE_CPUS, TEMPLATE_MEMORY_MB } from '../src/constants.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('ресурсы сборки: слабый ПК — прежний минимум 2 ядра / 4 ГБ', () => {
  assert.deepEqual(pickTemplateBuildResources(2, 2000), { cpus: 2, memoryMb: 4096 });
  assert.deepEqual(pickTemplateBuildResources(4, 6000), { cpus: 2, memoryMb: 4096 });
});

test('ресурсы сборки: средний ПК — ядра минус 2, память — половина свободной', () => {
  assert.deepEqual(pickTemplateBuildResources(8, 14000), { cpus: 6, memoryMb: 6912 });
});

test('ресурсы сборки: мощный ПК упирается в потолок 8 ядер / 8 ГБ', () => {
  assert.deepEqual(pickTemplateBuildResources(32, 65000), { cpus: 8, memoryMb: 8192 });
});

test('ресурсы сборки: мусор от системы (NaN, минус, ноль) — минимум, а не поломка', () => {
  for (const [cpus, mem] of [[Number.NaN, Number.NaN], [-4, -1], [0, 0], [Infinity, Infinity]] as const) {
    const result = pickTemplateBuildResources(cpus, mem);
    assert.ok(result.cpus >= 2 && result.cpus <= 8 && result.memoryMb >= 4096 && result.memoryMb <= 8192, `${cpus}/${mem}`);
  }
});

test('команды ВМ сборки: кэш диска хоста включён на время сборки; ресурсы — как переданы', () => {
  const commands = buildTemplateVmCommands('D:\\vms', 8192, 6, 'D:\\log.txt');
  const storagectl = commands.find((c) => c[0] === 'storagectl') ?? [];
  assert.deepEqual(storagectl.slice(-2), ['--hostiocache', 'on']);
  const modify = commands.find((c) => c[0] === 'modifyvm') ?? [];
  assert.equal(modify[modify.indexOf('--memory') + 1], '8192');
  assert.equal(modify[modify.indexOf('--cpus') + 1], '6');
});

test('после сборки: 2 ядра / 4 ГБ и кэш хоста выключен (клоны профилей не наследуют ни того, ни другого)', () => {
  const [resources, cache] = buildTemplateRestoreCommands();
  assert.deepEqual(resources?.slice(-4), ['--memory', String(TEMPLATE_MEMORY_MB), '--cpus', String(TEMPLATE_CPUS)]);
  assert.deepEqual(cache?.slice(-2), ['--hostiocache', 'off']);
});

test('профили ставят свои ресурсы сами, не полагаясь на шаблон', () => {
  assert.match(readFileSync(path.join(root, 'src', 'vbox.ts'), 'utf8'), /setResourcesArgs\(vmName, profile\.memoryMb, profile\.cpus\)/);
});

test('окна выбора файла: язык только ru или en, лишние поля и чужие значения — отказ; без языка — en', () => {
  assert.equal(parsePickInput({ lang: 'ru' }), 'ru');
  assert.equal(parsePickInput({ lang: 'en' }), 'en');
  assert.equal(parsePickInput({}), 'en');
  for (const raw of [{ lang: 'de' }, { lang: "ru'; calc" }, { lang: 5 }, { lang: 'ru', path: 'x' }, null, 'ru', ['ru']]) {
    assert.throws(() => parsePickInput(raw), ProfileError, JSON.stringify(raw));
  }
});

test('мастер: кнопка официальной страницы Windows 10 без адреса в разметке (в «Настройках»), одна строка про время', () => {
  const html = readFileSync(path.join(root, 'ui', 'index.html'), 'utf8');
  assert.match(html, /id="iso-download"[^>]*data-link="windows10"/);
  assert.doesNotMatch(html, /microsoft\.com/);
  assert.match(html, /Делается один раз, около 40 минут\./);
  assert.doesNotMatch(html, /<ol class="hint how">/, 'длинной инструкции из шагов больше нет');
});
