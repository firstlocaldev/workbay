import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripAuthenticode } from '../build/build-exe.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'src');
const sources = readdirSync(srcDir).filter((name) => name.endsWith('.ts'));

/** Минимальный PE32+ с таблицей сертификатов в конце файла. */
function fakePe(options: { certSize: number; certAtEnd?: boolean }): Buffer {
  const pe = 0x80;
  const optional = pe + 24;
  const body = Buffer.alloc(0x400);
  body.writeUInt32LE(pe, 0x3c);
  body.writeUInt16LE(0x20b, optional);
  const entry = optional + 112 + 4 * 8;
  const certOffset = options.certAtEnd === false ? 0x200 : body.length;
  body.writeUInt32LE(options.certSize === 0 ? 0 : certOffset, entry);
  body.writeUInt32LE(options.certSize, entry + 4);
  return Buffer.concat([body, Buffer.alloc(options.certSize, 0xab)]);
}

test('сборка exe: подпись в конце файла убирается и запись в заголовке обнуляется', () => {
  const signed = fakePe({ certSize: 64 });
  const stripped = stripAuthenticode(Buffer.from(signed));
  assert.equal(stripped.length, 0x400);
  const entry = 0x80 + 24 + 112 + 32;
  assert.equal(stripped.readUInt32LE(entry), 0);
  assert.equal(stripped.readUInt32LE(entry + 4), 0);
});

test('сборка exe: нет подписи — файл не меняется; подпись не в конце — отказ, а не порча файла', () => {
  const unsigned = fakePe({ certSize: 0 });
  assert.equal(stripAuthenticode(Buffer.from(unsigned)).length, unsigned.length);
  assert.throws(() => stripAuthenticode(fakePe({ certSize: 64, certAtEnd: false })));
});

test('сборка exe: все исходники освобождаются от типов, а внутренние импорты указывают на существующие файлы', () => {
  const importPattern = /(?:from|import)\s+['"](\.{1,2}\/[^'"]+)['"]/g;
  for (const name of sources) {
    const code = stripTypeScriptTypes(readFileSync(path.join(srcDir, name), 'utf8'), { mode: 'strip' });
    assert.ok(code.length > 0, name);
    for (const match of code.matchAll(importPattern)) {
      const target = match[1]!;
      // Загрузчик exe знает только плоскую папку src/: подпапки и родительские пути в него не попадают.
      assert.match(target, /^\.\/[a-z0-9-]+\.ts$/, `${name}: ${target}`);
      assert.ok(sources.includes(target.slice(2)), `${name}: нет файла ${target}`);
    }
  }
});

test('сборка exe: точка входа и загрузчик на месте, а в загрузчике нет записи на диск и чужих адресов', () => {
  assert.ok(sources.includes('exe-main.ts'));
  const boot = readFileSync(path.join(root, 'build', 'sea-boot.cjs'), 'utf8');
  assert.match(boot, /src\/exe-main\.ts/);
  assert.doesNotMatch(boot, /writeFile|child_process|https?:\/\//);
});

test('сборка exe: в файл попадают и страница, и общая оболочка (ui/shell), иначе окно без стилей и шрифтов', async () => {
  const { listUiFiles } = await import('../build/build-exe.ts');
  const files = listUiFiles(path.join(root, 'ui'));
  for (const name of ['index.html', 'app.js', 'app.css', 'dict.json', 'workbay.ico', 'shell/tokens.css', 'shell/glass.css', 'shell/inter-latin.woff2', 'shell/exo2-cyrillic.woff2']) {
    assert.ok(files.includes(name), name);
  }
  const server = readFileSync(path.join(srcDir, 'app-server.ts'), 'utf8');
  for (const match of server.matchAll(/file: '([^']+)'/g)) assert.ok(files.includes(match[1]!), `сервер отдаёт ${match[1]}, а в exe его нет`);
});
