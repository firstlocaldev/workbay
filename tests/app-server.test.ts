import { appCatalogView } from '../src/template-apps.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppServer, MAX_BODY_BYTES, TOKEN_HEADER, type AppApi } from '../src/app-server.ts';
import { ProfileError } from '../src/errors.ts';

const TOKEN = 'a'.repeat(64);
const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const SECRET_IN_STUB_ERROR = 'internal-secret-detail-4711';

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

const calls: string[] = [];
const stub: AppApi = {
  busy: false,
  state: async () => ({ version: '1.2.3', fatal: null, fatalCode: null, template: true, warnings: [], hyperV: 'none', images: [], defaultImage: null, keyboardLayouts: [], defaultKeyboardLayouts: [], appCatalog: appCatalogView(), windowsLanguages: [], profiles: [], job: null, lastJob: null }),
  splitProxy: (raw) => { calls.push('splitProxy'); return { host: 'h', port: '1', username: '', password: '', echoed: raw } as never; },
  probe: async (raw) => { calls.push('probe'); return { ok: true, echoed: raw } as never; },
  checkProfile: async () => { calls.push('checkProfile'); return { ok: true } as never; },
  create: async (raw) => {
    calls.push('create');
    const body = raw as { name?: string };
    if (body.name === 'busy') throw new ProfileError('busy', 'Сейчас уже идёт другая операция.');
    if (body.name === 'boom') throw new Error(SECRET_IN_STUB_ERROR);
    return { id: 'job1' } as never;
  },
  start: async () => { calls.push('start'); return { id: 'job2' } as never; },
  stop: async () => ({ id: 'job3' }) as never,
  reset: async () => ({ id: 'job4' }) as never,
  remove: async () => ({ id: 'job5' }) as never,
  buildTemplate: async () => ({ id: 'job6' }) as never,
  buildWindows: async (raw) => { calls.push('buildWindows'); return { id: 'job6w', raw } as never; },
  disableHyperV: async (raw) => { calls.push('disableHyperV'); return { id: 'job6h', raw } as never; },
  downloadIso: async (raw) => { calls.push('downloadIso'); return { id: 'job6i', raw } as never; },
  isoDownloaded: async () => ({ path: null }),
  openLink: (raw) => { calls.push(`openLink:${JSON.stringify(raw)}`); return { ok: true }; },
  pickIso: async () => ({ path: null }),
  pickFolder: async () => ({ path: null }),
  pickImage: async () => ({ path: null }),
  nearbyImages: async () => ({ files: [] }),
  importImage: async () => ({ id: 'job8' }) as never,
  importTemplate: async (raw) => { calls.push('importTemplate'); return { id: 'job8t', raw } as never; },
  installVirtualBox: async (raw) => { calls.push('installVirtualBox'); return { id: 'job9', raw } as never; },
  sendFiles: async () => ({}) as never,
  removeFiles: async () => ({}) as never,
  pasteText: async (raw) => { calls.push('pasteText'); return { echoed: raw } as never; },
  setResources: async () => ({ id: 'job7' }) as never,
  drives: async () => ({ drives: [{ letter: 'D', freeGb: 291, usable: true }], defaultLetter: 'D' }),
};

let server: AppServer;
let port: number;
let clock = 1_000_000;

before(async () => {
  server = new AppServer({ api: stub, token: TOKEN, uiDir: UI_DIR, now: () => clock });
  port = await server.start();
});
after(async () => {
  await server.stop();
});

interface Options {
  method?: string;
  path: string;
  headers?: Record<string, string | undefined>;
  body?: string | Buffer;
  /** По умолчанию — как настоящее окно: свой Host и (у POST) свой Origin. */
  plain?: boolean;
}

function request(options: Options, targetPort = port): Promise<Reply> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (!options.plain && method === 'POST') headers['Origin'] = `http://127.0.0.1:${targetPort}`;
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    if (value === undefined) delete headers[key];
    else headers[key] = value;
  }
  if (options.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(options.body));
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: targetPort, method, path: options.path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

const authed = (extra: Record<string, string | undefined> = {}) => ({ [TOKEN_HEADER]: TOKEN, ...extra });
const postJson = (route: string, body: unknown, extra: Record<string, string | undefined> = {}) =>
  request({ method: 'POST', path: `/api/${route}`, headers: authed({ 'Content-Type': 'application/json', ...extra }), body: JSON.stringify(body) });

// ---- где слушает ----

test('сервер слушает только 127.0.0.1 на случайном порту', async () => {
  assert.ok(port > 1024);
  const other = new AppServer({ api: stub, token: TOKEN, uiDir: UI_DIR });
  const otherPort = await other.start();
  try {
    assert.notEqual(otherPort, port);
  } finally {
    await other.stop();
  }
  // По IPv6 (::1) сервер недоступен: он привязан только к IPv4 127.0.0.1.
  const refused = await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: '::1', port });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(true));
  });
  assert.ok(refused);
});

// ---- токен ----

test('страница отдаётся только с правильным токеном в адресе', async () => {
  const good = await request({ path: `/?t=${TOKEN}` });
  assert.equal(good.status, 200);
  assert.match(good.text, /<title>Workbay<\/title>/);
  for (const url of ['/', '/?t=', `/?t=${'b'.repeat(64)}`, `/?t=${TOKEN}x`, `/?x=${TOKEN}`]) {
    const bad = await request({ path: url });
    assert.equal(bad.status, 403, url);
    assert.doesNotMatch(bad.text, /<html/);
  }
});

test('каждая ручка /api без токена или с чужим токеном — 403, действие не выполняется', async () => {
  calls.length = 0;
  const attempts: Array<[string, string]> = [['GET', 'state'], ['GET', 'ping'], ['POST', 'probe'], ['POST', 'proxy/split'], ['POST', 'profiles'], ['POST', 'profiles/start'], ['POST', 'profiles/delete'], ['POST', 'template'], ['POST', 'pick-iso'], ['POST', 'profiles/resources'], ['POST', 'profiles/files'], ['POST', 'profiles/files-remove'], ['POST', 'profiles/paste'], ['POST', 'pick-folder'], ['POST', 'pick-image'], ['POST', 'images']];
  for (const [method, route] of attempts) {
    for (const headers of [{}, { [TOKEN_HEADER]: 'b'.repeat(64) }, { [TOKEN_HEADER]: TOKEN.slice(0, 10) }, { [TOKEN_HEADER]: '' }]) {
      const reply = await request({ method, path: `/api/${route}`, headers: { 'Content-Type': 'application/json', ...headers }, body: method === 'POST' ? '{}' : undefined });
      assert.equal(reply.status, 403, `${method} ${route}`);
    }
  }
  assert.deepEqual(calls, []);
  // токен в адресе API не принимается (он только в заголовке)
  assert.equal((await request({ path: `/api/state?t=${TOKEN}` })).status, 403);
});

test('с токеном: ping и состояние отвечают JSON', async () => {
  const ping = await request({ path: '/api/ping', headers: authed() });
  assert.equal(ping.status, 200);
  assert.deepEqual(JSON.parse(ping.text), { app: 'workbay' });
  const state = await request({ path: '/api/state', headers: authed() });
  assert.equal(state.status, 200);
  assert.equal(JSON.parse(state.text).template, true);
});

// ---- Host / Origin ----

test('чужой или неточный Host — 403 (защита от подмены DNS)', async () => {
  for (const host of ['evil.example', `evil.example:${port}`, `localhost:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `127.0.0.1:${port}.evil.example`]) {
    for (const route of [`/?t=${TOKEN}`, '/api/state', '/app.js']) {
      const reply = await request({ path: route, headers: authed({ Host: host }) });
      assert.equal(reply.status, 403, `${host} ${route}`);
    }
  }
});

test('чужой Origin, POST без Origin и чужой Sec-Fetch-Site — 403', async () => {
  calls.length = 0;
  const evil = await postJson('probe', {}, { Origin: 'http://evil.example' });
  assert.equal(evil.status, 403);
  const nullOrigin = await postJson('probe', {}, { Origin: 'null' });
  assert.equal(nullOrigin.status, 403);
  const sameHostOtherPort = await postJson('probe', {}, { Origin: `http://127.0.0.1:${port + 1}` });
  assert.equal(sameHostOtherPort.status, 403);
  const missing = await postJson('probe', {}, { Origin: undefined });
  assert.equal(missing.status, 403);
  const crossSite = await postJson('probe', {}, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(crossSite.status, 403);
  const sameSite = await postJson('probe', {}, { 'Sec-Fetch-Site': 'same-site' });
  assert.equal(sameSite.status, 403);
  const getEvil = await request({ path: '/api/state', headers: authed({ Origin: 'http://evil.example' }) });
  assert.equal(getEvil.status, 403);
  assert.deepEqual(calls, []);
  const ok = await postJson('probe', { a: 1 }, { 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(ok.status, 200);
});

test('CORS не включён: ни у одного ответа нет Access-Control-*, предзапрос (OPTIONS) отклонён', async () => {
  const replies = [
    await request({ path: `/?t=${TOKEN}` }),
    await request({ path: '/api/state', headers: authed() }),
    await request({ path: '/api/state' }),
    await postJson('probe', {}),
    await request({ method: 'OPTIONS', path: '/api/profiles', headers: authed({ Origin: `http://127.0.0.1:${port}`, 'Access-Control-Request-Method': 'POST' }) }),
    await request({ method: 'OPTIONS', path: '/api/profiles', headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' } }),
  ];
  for (const reply of replies) {
    assert.deepEqual(Object.keys(reply.headers).filter((name) => name.startsWith('access-control-')), []);
  }
  assert.equal(replies[4]!.status, 405);
  assert.equal(replies[5]!.status, 403);
});

test('заголовки защиты: CSP без внешних источников и inline-скриптов, nosniff, no-store', async () => {
  const page = await request({ path: `/?t=${TOKEN}` });
  const csp = String(page.headers['content-security-policy']);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.doesNotMatch(page.text, /<script(?![^>]*src=)/i, 'в странице нет встроенных скриптов');
});

// ---- POST: тип, размер, JSON ----

test('POST: только application/json (415), плохой JSON — 400, пустое тело — 400', async () => {
  const plainText = await request({ method: 'POST', path: '/api/probe', headers: authed({ 'Content-Type': 'text/plain' }), body: '{}' });
  assert.equal(plainText.status, 415);
  const form = await request({ method: 'POST', path: '/api/probe', headers: authed({ 'Content-Type': 'application/x-www-form-urlencoded' }), body: 'a=1' });
  assert.equal(form.status, 415);
  const noType = await request({ method: 'POST', path: '/api/probe', headers: authed(), body: '{}' });
  assert.equal(noType.status, 415);
  const broken = await request({ method: 'POST', path: '/api/probe', headers: authed({ 'Content-Type': 'application/json' }), body: '{"a":' });
  assert.equal(broken.status, 400);
  const empty = await request({ method: 'POST', path: '/api/probe', headers: authed({ 'Content-Type': 'application/json' }), body: '' });
  assert.equal(empty.status, 400);
  const withCharset = await request({ method: 'POST', path: '/api/probe', headers: authed({ 'Content-Type': 'application/json; charset=utf-8' }), body: '{}' });
  assert.equal(withCharset.status, 200);
});

test('тело больше 64 КБ — 413 и действие не выполняется', async () => {
  calls.length = 0;
  const huge = JSON.stringify({ name: 'x'.repeat(MAX_BODY_BYTES + 10) });
  const reply = await request({ method: 'POST', path: '/api/profiles', headers: authed({ 'Content-Type': 'application/json' }), body: huge });
  assert.equal(reply.status, 413);
  assert.deepEqual(calls, []);
  // тело на границе проходит
  const edge = JSON.stringify({ pad: 'y'.repeat(MAX_BODY_BYTES - 20) });
  assert.ok(Buffer.byteLength(edge) <= MAX_BODY_BYTES);
  const ok = await request({ method: 'POST', path: '/api/probe', headers: authed({ 'Content-Type': 'application/json' }), body: edge });
  assert.equal(ok.status, 200);
});

test('действия — только POST, чтение — только GET', async () => {
  assert.equal((await request({ path: '/api/probe', headers: authed() })).status, 404);
  assert.equal((await request({ path: '/api/profiles/start', headers: authed() })).status, 404);
  assert.equal((await postJson('state', {})).status, 404);
  assert.equal((await postJson('ping', {})).status, 404);
  assert.equal((await request({ method: 'PUT', path: '/api/state', headers: authed() })).status, 405);
  assert.equal((await request({ method: 'DELETE', path: '/api/profiles', headers: authed() })).status, 405);
  assert.equal((await request({ method: 'POST', path: '/app.js', headers: {}, body: '{}' })).status, 405);
});

test('«Начать» и «Выключить Hyper-V»: только POST с токеном и своим Origin; без токена и по GET действие не запускается; скрипт job-eta.js отдаётся', async () => {
  calls.length = 0;
  const own = { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' };
  for (const [name, call] of [['template/auto', 'buildWindows'], ['hyperv/disable', 'disableHyperV']] as const) {
    assert.equal((await postJson(name, { language: 'ru-RU', confirm: true })).status, 202, name);
    assert.deepEqual(calls.splice(0), [call]);
    assert.equal((await request({ method: 'POST', path: `/api/${name}`, headers: { ...own }, body: '{}' })).status, 403, `${name}: без токена`);
    assert.equal((await request({ method: 'POST', path: `/api/${name}`, headers: authed({ 'Content-Type': 'application/json', Origin: 'http://evil.example' }), body: '{}' })).status, 403, `${name}: чужой Origin`);
    assert.equal((await request({ path: `/api/${name}`, headers: authed() })).status, 404, `${name}: GET`);
    assert.deepEqual(calls, [], `${name}: ничего не запущено`);
  }
  const script = await request({ path: '/job-eta.js' });
  assert.equal(script.status, 200);
  assert.match(String(script.headers['content-type']), /javascript/);
});

// ---- ошибки ----

test('ошибки: понятный текст у ProfileError, у остальных — общая фраза без подробностей', async () => {
  const busy = await postJson('profiles', { name: 'busy' });
  assert.equal(busy.status, 409);
  assert.match(JSON.parse(busy.text).error, /другая операция/);
  const boom = await postJson('profiles', { name: 'boom' });
  assert.equal(boom.status, 500);
  assert.doesNotMatch(boom.text, new RegExp(SECRET_IN_STUB_ERROR));
  assert.match(JSON.parse(boom.text).error, /Не получилось/);
});

// ---- файлы страницы ----

test('файлы страницы: только из белого списка, путь из адреса на диск не попадает', async () => {
  for (const file of ['/app.js', '/app.css']) assert.equal((await request({ path: file })).status, 200);
  for (const url of ['/index.html', '/../package.json', '/..%2fpackage.json', '/%2e%2e/package.json', '/app.js/../../package.json', '/ui/app.js', '/app.js%00.png']) {
    const reply = await request({ path: url });
    assert.ok(reply.status === 404 || reply.status === 403 || reply.status === 400, `${url} -> ${reply.status}`);
    assert.doesNotMatch(reply.text, /"name": "workbay"/);
  }
});

// ---- лимиты частоты ----

test('проверки прокси (запрос через прокси) ограничены: 7-я за минуту — 429', async () => {
  const fresh = new AppServer({ api: stub, token: TOKEN, uiDir: UI_DIR });
  const freshPort = await fresh.start();
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      const reply = await request({ method: 'POST', path: '/api/probe', headers: authed({ 'Content-Type': 'application/json' }), body: '{}' }, freshPort);
      statuses.push(reply.status);
    }
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 429, 429]);
  } finally {
    await fresh.stop();
  }
});

test('общий лимит запросов: всплеск → 429', async () => {
  const fresh = new AppServer({ api: stub, token: TOKEN, uiDir: UI_DIR, now: () => 5 });
  const freshPort = await fresh.start();
  try {
    let limited = 0;
    for (let i = 0; i < 230; i++) {
      const reply = await request({ path: '/api/ping', headers: authed() }, freshPort);
      if (reply.status === 429) limited++;
    }
    assert.ok(limited >= 25, `ограничено ${limited}`);
  } finally {
    await fresh.stop();
  }
});

// ---- простой окна ----

test('idleMs растёт, пока окно ничего не спрашивает, и обнуляется запросом с токеном', async () => {
  await request({ path: '/api/ping', headers: authed() });
  clock += 60_000;
  assert.equal(server.idleMs(), 60_000);
  await request({ path: '/api/ping' });                       // без токена — не считается активностью
  assert.equal(server.idleMs(), 60_000);
  await request({ path: '/api/ping', headers: authed() });
  assert.equal(server.idleMs(), 0);
});

// ---- диски ----

test('список дисков: только с токеном, только GET, ответ — буквы и числа без путей', async () => {
  assert.equal((await request({ path: '/api/drives' })).status, 403);
  assert.equal((await request({ path: '/api/drives', headers: { [TOKEN_HEADER]: 'b'.repeat(64) } })).status, 403);
  const ok = await request({ path: '/api/drives', headers: authed() });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.text), { drives: [{ letter: 'D', freeGb: 291, usable: true }], defaultLetter: 'D' });
  assert.ok(!ok.text.includes('\\'));
  assert.equal((await postJson('drives', {})).status, 404);
});

test('список дисков ограничен (каждый запрос запускает PowerShell): 13-й за минуту — 429', async () => {
  const fresh = new AppServer({ api: stub, token: TOKEN, uiDir: UI_DIR });
  const freshPort = await fresh.start();
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++) statuses.push((await request({ path: '/api/drives', headers: authed() }, freshPort)).status);
    assert.deepEqual(statuses, [...Array(12).fill(200), 429, 429]);
  } finally {
    await fresh.stop();
  }
});

test('переключатель языка: модуль и словарь отдаются без токена, типы верные, строгая CSP не ослаблена', async () => {
  const files: Array<[string, RegExp]> = [
    ['/page-i18n-boot.js', /javascript/], ['/page-i18n.js', /javascript/], ['/page-i18n-dom.js', /javascript/],
    ['/page-i18n-text.js', /javascript/], ['/page-i18n-toggle.js', /javascript/], ['/dict.json', /application\/json/],
  ];
  for (const [file, type] of files) {
    const reply = await request({ path: file });
    assert.equal(reply.status, 200, file);
    assert.match(String(reply.headers['content-type']), type, file);
    assert.doesNotMatch(String(reply.headers['content-security-policy']), /unsafe-inline|unsafe-eval|\*/, file);
  }
  const dict = JSON.parse((await request({ path: '/dict.json' })).text) as Record<string, string>;
  assert.ok(Object.keys(dict).length > 50);
  // API по-прежнему только с токеном, а чужие имена файлов не открываются.
  assert.equal((await request({ path: '/api/state' })).status, 403);
  for (const url of ['/page-i18n.d.ts', '/page-i18n-boot.ts', '/Dict.json']) assert.equal((await request({ path: url })).status, 404, url);
});

test('страница: кнопка языка в шапке, подключение модуля без inline-скриптов и стилей', async () => {
  const page = (await request({ path: `/?t=${TOKEN}` })).text;
  assert.match(page, /id="top"/);
  assert.match(page, /data-default-lang="auto"/);
  assert.match(page, /data-inject-style="false"/);
  assert.doesNotMatch(page, /<script(?![^>]*\bsrc=)[^>]*>/);
  assert.doesNotMatch(page, /<style|\sstyle="/);
});

test('«Передать файлы»: действия — не больше 20 в минуту, выбор папки — не больше 5 (открывает системное окно)', async () => {
  const fresh = new AppServer({ api: stub, token: TOKEN, uiDir: UI_DIR });
  const freshPort = await fresh.start();
  const post = async (route: string) =>
    (await request({ method: 'POST', path: `/api/${route}`, headers: authed({ 'Content-Type': 'application/json' }), body: '{}' }, freshPort)).status;
  try {
    const picks: number[] = [];
    for (let i = 0; i < 7; i++) picks.push(await post('pick-folder'));
    assert.deepEqual(picks, [200, 200, 200, 200, 200, 429, 429]);
    const sends: number[] = [];
    for (let i = 0; i < 22; i++) sends.push(await post(i % 2 ? 'profiles/files' : 'profiles/files-remove'));
    assert.equal(sends.filter((status) => status === 202).length, 20);
    assert.equal(sends.filter((status) => status === 429).length, 2);
  } finally {
    await fresh.stop();
  }
});

test('«Добавить образ»: задача — не больше 20 в минуту вместе с остальными действиями, выбор файла — не больше 5; без токена 403', async () => {
  const fresh = new AppServer({ api: stub, token: TOKEN, uiDir: UI_DIR });
  const freshPort = await fresh.start();
  const post = async (route: string) =>
    (await request({ method: 'POST', path: `/api/${route}`, headers: authed({ 'Content-Type': 'application/json' }), body: '{}' }, freshPort)).status;
  try {
    const picks: number[] = [];
    for (let i = 0; i < 7; i++) picks.push(await post('pick-image'));
    assert.deepEqual(picks, [200, 200, 200, 200, 200, 429, 429]);
    const adds: number[] = [];
    for (let i = 0; i < 22; i++) adds.push(await post('images'));
    assert.equal(adds.filter((status) => status === 202).length, 20);
    assert.equal(adds.filter((status) => status === 429).length, 2);
    // действие — только POST
    assert.equal((await request({ path: '/api/images', headers: authed() }, freshPort)).status, 404);
  } finally {
    await fresh.stop();
  }
});

test('proxy/split: с токеном отвечает, без токена нет; лишние поля и чужой Origin отклоняются', async () => {
  calls.length = 0;
  const ok = await postJson('proxy/split', { line: '1.2.3.4:1080' });
  assert.equal(ok.status, 200);
  assert.deepEqual(calls, ['splitProxy']);
  const noToken = await request({ method: 'POST', path: '/api/proxy/split', headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` }, body: '{"line":"1.2.3.4:1080"}' });
  assert.equal(noToken.status, 403);
  const evil = await postJson('proxy/split', { line: '1.2.3.4:1080' }, { Origin: 'http://evil.example' });
  assert.equal(evil.status, 403);
});

test('оболочка: токены, стекло и шрифты отдаются со своими типами, шрифты разрешены только со своего адреса, чужие имена закрыты', async () => {
  const files: Array<[string, RegExp]> = [
    ['/shell/tokens.css', /text\/css/], ['/shell/glass.css', /text\/css/],
    ['/shell/inter-latin.woff2', /font\/woff2/], ['/shell/exo2-cyrillic.woff2', /font\/woff2/],
  ];
  for (const [file, type] of files) {
    const reply = await request({ path: file });
    assert.equal(reply.status, 200, file);
    assert.match(String(reply.headers['content-type']), type, file);
  }
  const tokens = (await request({ path: '/shell/tokens.css' })).text;
  assert.doesNotMatch(tokens, /url\(\/ui\//, 'пути шрифтов переписаны на /shell/');
  assert.doesNotMatch(tokens, /https?:/, 'в оболочке нет внешних адресов');
  const csp = String((await request({ path: '/shell/tokens.css' })).headers['content-security-policy']);
  assert.match(csp, /font-src 'self'(;|$)/);
  for (const url of ['/shell/', '/shell/OFL-inter.txt', '/shell/..%2fapp.js']) assert.equal((await request({ path: url })).status, 404, url);
});

test('значок окна и сводка: отдаются со своими типами', async () => {
  const ico = await request({ path: '/workbay.ico' });
  assert.equal(ico.status, 200);
  assert.match(String(ico.headers['content-type']), /image\/x-icon/);
  const summary = await request({ path: '/summary.js' });
  assert.equal(summary.status, 200);
  assert.match(String(summary.headers['content-type']), /javascript/);
  const tokens = (await request({ path: '/shell/tokens.css' })).text;
  assert.match(tokens, /html\[data-app="workbay"\]/, 'в оболочке есть цвет Workbay');
});
