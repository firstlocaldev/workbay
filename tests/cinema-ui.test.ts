// Кино-стиль окна (tests/spec/cinema-ui.md): проверяем то, что видно из файлов; вид — по снимкам.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppServer, type AppApi } from '../src/app-server.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const html = read('ui/index.html');
const css = read('ui/app.css');
const js = read('ui/app.js');
const cinema = read('ui/shell/cinema.css');

test('страница подключает tokens, cinema, app по порядку и без стекла', () => {
  const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(links, ['/shell/tokens.css', '/shell/cinema.css', '/app.css']);
  assert.doesNotMatch(html, /glass\.css/);
  assert.doesNotMatch(html, /class="space"|class="neb/, 'туманностей нет');
  assert.doesNotMatch(html, /\sstyle="/, 'CSP: стили только из файлов');
  assert.match(html, /<html[^>]*data-app="workbay"/);
});

test('общий cinema.css лежит в ui/shell, пути шрифтов на /shell/', () => {
  assert.match(cinema, /\.cn-field/);
  assert.match(cinema, /#050507/);
  assert.doesNotMatch(cinema, /url\(\/ui\//);
  assert.match(cinema, /url\(\/shell\/inter-latin\.woff2\)/);
});

test('акцент Workbay — фиолетовый --vi, фокус виден, есть «меньше движения»', () => {
  assert.match(css, /html\[data-app="workbay"\]\s*\{[^}]*--acc:\s*var\(--vi\)/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[^{]*\{[^}]*animation:\s*none/);
});

test('в простое ничего не крутится и не размывается', () => {
  for (const bad of ['backdrop-filter', 'blur(', 'mix-blend-mode', 'will-change', 'drop-shadow']) {
    assert.ok(!css.includes(bad), `в app.css не должно быть ${bad}`);
  }
  const infinite = css.split('\n').filter((line) => /infinite/.test(line));
  for (const line of infinite) assert.match(line, /\.spinner/, 'бесконечно крутится только кружок шага');
  const keyframes = [...css.matchAll(/@keyframes\s+([\w-]+)/g)].map((match) => match[1]);
  assert.deepEqual(keyframes, ['spin']);
});

test('строки не обрезаются: перенос, min-width:0, узкая колонка', () => {
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /\.profile\s*>\s*\*\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /@media \(max-width: 760px\)/);
});

test('каждый id, который трогает app.js, есть в index.html', () => {
  const ids = new Set([...js.matchAll(/\$\('([\w-]+)'\)/g)].map((match) => match[1]!));
  for (const id of ids) assert.match(html, new RegExp(`id="${id}"`), id);
});

test('версия 1.0.5', () => {
  assert.equal((JSON.parse(read('package.json')) as { version: string }).version, '1.0.5');
});

test('сервер отдаёт cinema.css, а чужие имена в /shell/ по-прежнему 404', async () => {
  const server = new AppServer({ api: {} as AppApi, token: 'a'.repeat(64), uiDir: path.join(root, 'ui') });
  const port = await server.start();
  const get = (url: string) => new Promise<{ status: number; type: string; text: string }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url, headers: { 'x-workbay-token': 'a'.repeat(64) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), text: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
  try {
    const reply = await get('/shell/cinema.css');
    assert.equal(reply.status, 200);
    assert.match(reply.type, /text\/css/);
    assert.doesNotMatch(reply.text, /url\(\/ui\//);
    for (const url of ['/shell/', '/shell/cinema.js', '/shell/..%2fapp.js']) assert.equal((await get(url)).status, 404, url);
  } finally {
    await server.stop();
  }
});
