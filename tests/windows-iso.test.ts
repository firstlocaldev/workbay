import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProfileError } from '../src/errors.ts';
import { WINDOWS_LANGUAGES, parseTemplateVariant, windowsLanguageById } from '../src/windows-choice.ts';
import { WindowsIsoSource, windowsIsoFileName } from '../src/windows-iso-download.ts';
import {
  ISO_BLOCKED_MESSAGE, MicrosoftIsoLinks, WINDOWS_ISO_API_HOSTS, WINDOWS_ISO_DOWNLOAD_HOSTS, findSku, findX64Link, isAllowedMicrosoftUrl, microsoftApiError, parseMdt,
} from '../src/windows-iso-links.ts';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-iso-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const code = (expected: string) => (e: unknown) => e instanceof ProfileError && e.code === expected;
const RU = windowsLanguageById('ru-RU');
const GOOD_LINK = 'https://software.download.prss.microsoft.com/dbazure/Win10_22H2_Russian_x64v1.iso?t=abc&P1=1';

// Фикстуры в форме настоящих ответов Microsoft (сняты 14.12.2026, значения сокращены).
const MDT_JS = 'var x = "https://ov-df.microsoft.com/mdt.js?w=ABC123DEF&session_id=s"; var y = { rticks="+987654321" };';
const SKUS = { Skus: [{ Id: '17441', Language: 'Arabic', LocalizedLanguage: 'العربية' }, { Id: '17454', Language: 'Russian', LocalizedLanguage: 'Русский' }, { Id: 17399, Language: 'English', LocalizedLanguage: 'English' }] };
const LINKS = { ProductDownloadOptions: [{ DownloadType: 0, Uri: 'https://software.download.prss.microsoft.com/dbazure/Win10_22H2_Russian_x32v1.iso?t=1' }, { DownloadType: 1, Uri: GOOD_LINK }] };
const BLOCKED = { Errors: [{ Key: 'ErrorSettings.SentinelReject', Value: 'Your IP address has been banned', Type: 9 }] };

// ---- таблицы и разбор ответов ----

test('языки: 11 обязательных, коды уникальны, язык из окна только из таблицы', () => {
  assert.equal(WINDOWS_LANGUAGES.length, 11);
  assert.equal(new Set(WINDOWS_LANGUAGES.map((l) => l.id)).size, 11);
  assert.equal(windowsLanguageById('ru-RU').microsoft, 'Russian');
  for (const bad of ['', 'ru', 'RU-ru', '../ru-RU', 'ru-RU\n', 5, null, undefined, {}, '__proto__']) assert.throws(() => windowsLanguageById(bad), code('bad-input'), JSON.stringify(bad));
  assert.equal(parseTemplateVariant(undefined), 'lite');
});

test('разбор mdt.js, выпусков и ссылок по фикстурам', () => {
  assert.deepEqual(parseMdt(MDT_JS), { w: 'ABC123DEF', rticks: '987654321' });
  assert.throws(() => parseMdt('<html>nothing</html>'), code('iso-microsoft'));
  assert.equal(findSku(SKUS, RU), '17454');
  assert.equal(findSku(SKUS, windowsLanguageById('en-US')), '17399');
  assert.equal(findSku(SKUS, windowsLanguageById('tr-TR')), undefined);
  assert.equal(findSku({ Skus: [{ Id: '1; drop', Language: 'Russian' }] }, RU), undefined, 'странный Id не принимается');
  assert.equal(findSku({}, RU), undefined);
  assert.equal(findX64Link(LINKS), GOOD_LINK);
  assert.throws(() => findX64Link({ ProductDownloadOptions: [LINKS.ProductDownloadOptions[0]] }), code('iso-microsoft'));
  assert.throws(() => findX64Link({}), code('iso-microsoft'));
});

test('белый список хостов: чужой хост, http, порт, логин в ссылке — отказ', () => {
  assert.ok(isAllowedMicrosoftUrl(GOOD_LINK, WINDOWS_ISO_DOWNLOAD_HOSTS));
  for (const bad of ['http://software.download.prss.microsoft.com/a.iso', 'https://evil.example/a.iso', 'https://software.download.prss.microsoft.com.evil.example/a.iso',
    'https://software.download.prss.microsoft.com:8443/a.iso', 'https://user:pw@software.download.prss.microsoft.com/a.iso', 'https://www.microsoft.com/a.iso', 'file:///C:/a.iso', 'не адрес']) {
    assert.ok(!isAllowedMicrosoftUrl(bad, WINDOWS_ISO_DOWNLOAD_HOSTS), bad);
  }
  assert.ok(isAllowedMicrosoftUrl('https://www.microsoft.com/software-download-connector/api/x', WINDOWS_ISO_API_HOSTS));
  assert.ok(!isAllowedMicrosoftUrl('https://software.download.prss.microsoft.com/a', WINDOWS_ISO_API_HOSTS));
  assert.throws(() => findX64Link({ ProductDownloadOptions: [{ DownloadType: 1, Uri: 'https://evil.example/Win10.iso' }] }), code('iso-host'));
});

test('блокировка Microsoft (страна/адрес): тип 9, Sentinel, 715-123130 — понятный текст про VPN и ручную загрузку', () => {
  for (const error of [{ Type: 9, Value: 'x' }, { Type: 1, Value: 'Sentinel marked this request as rejected.' }, { Value: 'code 715-123130' }, { Key: 'ErrorSettings.SentinelReject' }]) {
    const e = microsoftApiError(error);
    assert.equal(e.code, 'iso-blocked');
    assert.equal(e.message, ISO_BLOCKED_MESSAGE);
    assert.match(e.message, /Включите VPN/);
    assert.match(e.message, /скачайте ISO вручную/);
  }
  assert.throws(() => findX64Link(BLOCKED), code('iso-blocked'));
  const other = microsoftApiError({ Type: 2, Value: 'Something\u0000 odd '.repeat(30) });
  assert.equal(other.code, 'iso-microsoft');
  assert.ok(!/[\u0000-\u001f]/.test(other.message) && other.message.length < 300);
});

// ---- запросы к Microsoft (подставной fetch) ----

interface Seen { url: string; referer?: string; redirect?: string }

function msFetch(options: { skus?: unknown; links?: unknown; status?: Record<string, number>; throwOn?: string; html?: boolean; emptySkusFirst?: number } = {}) {
  const seen: Seen[] = [];
  let skuCalls = 0;
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, ...(headers['referer'] ? { referer: headers['referer'] } : {}), ...(init?.redirect ? { redirect: init.redirect } : {}) });
    const u = new URL(url);
    if (options.throwOn && u.pathname.includes(options.throwOn)) throw new TypeError('fetch failed');
    const status = options.status?.[u.pathname] ?? 200;
    let body = '';
    if (u.hostname === 'vlscppe.microsoft.com') body = '<html></html>';
    else if (u.pathname === '/mdt.js') body = MDT_JS;
    else if (u.hostname === 'ov-df.microsoft.com') body = 'ok';
    else if (u.pathname.endsWith('getskuinformationbyproductedition')) body = options.html ? '<html>oops</html>' : JSON.stringify(skuCalls++ < (options.emptySkusFirst ?? 0) ? { Skus: [] } : (options.skus ?? SKUS));
    else if (u.pathname.endsWith('GetProductDownloadLinksBySku')) body = JSON.stringify(options.links ?? LINKS);
    return new Response(body, { status });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

test('ссылка: пять запросов по порядку, только хосты Microsoft, без перенаправлений, Referer на последнем, SKU нужного языка', async () => {
  const m = msFetch();
  const link = await new MicrosoftIsoLinks({ fetch: m.fetchImpl, newSessionId: () => 'SESSION-1', now: () => 1234 }).resolve(RU);
  assert.equal(link, GOOD_LINK);
  assert.deepEqual(m.seen.map((s) => new URL(s.url).hostname + new URL(s.url).pathname), [
    'vlscppe.microsoft.com/tags', 'ov-df.microsoft.com/mdt.js', 'ov-df.microsoft.com/',
    'www.microsoft.com/software-download-connector/api/getskuinformationbyproductedition', 'www.microsoft.com/software-download-connector/api/GetProductDownloadLinksBySku',
  ]);
  for (const s of m.seen) {
    assert.ok(isAllowedMicrosoftUrl(s.url, WINDOWS_ISO_API_HOSTS), s.url);
    assert.equal(s.redirect, 'manual');
    assert.ok(s.url.includes('SESSION-1'));
  }
  assert.ok(m.seen[4]!.referer?.startsWith('https://www.microsoft.com/'));
  assert.equal(new URL(m.seen[4]!.url).searchParams.get('SKU'), '17454');
  assert.equal(new URL(m.seen[2]!.url).searchParams.get('w'), 'ABC123DEF');
});

test('ссылка: запрет страны (HTTP 403/429 или ошибка типа 9) — iso-blocked; нет сети — iso-network; HTML вместо JSON — iso-microsoft', async () => {
  for (const status of [403, 429, 451]) {
    const m = msFetch({ status: { '/tags': status } });
    await assert.rejects(new MicrosoftIsoLinks({ fetch: m.fetchImpl }).resolve(RU), code('iso-blocked'), String(status));
  }
  await assert.rejects(new MicrosoftIsoLinks({ fetch: msFetch({ links: BLOCKED }).fetchImpl }).resolve(RU), code('iso-blocked'));
  await assert.rejects(new MicrosoftIsoLinks({ fetch: msFetch({ throwOn: 'mdt.js' }).fetchImpl }).resolve(RU), code('iso-network'));
  await assert.rejects(new MicrosoftIsoLinks({ fetch: msFetch({ html: true }).fetchImpl, sleep: async () => undefined }).resolve(RU), code('iso-microsoft'));
  await assert.rejects(new MicrosoftIsoLinks({ fetch: msFetch({ status: { '/mdt.js': 500 } }).fetchImpl }).resolve(RU), code('iso-microsoft'));
});

test('ссылка: пустой список выпусков повторяется, потом проходит; языка нет в ответе — iso-language', async () => {
  const slept: number[] = [];
  const m = msFetch({ emptySkusFirst: 2 });
  assert.equal(await new MicrosoftIsoLinks({ fetch: m.fetchImpl, sleep: async (ms) => { slept.push(ms); } }).resolve(RU), GOOD_LINK);
  assert.equal(slept.length, 2);
  const none = msFetch({ skus: { Skus: [{ Id: '1', Language: 'Arabic' }] } });
  await assert.rejects(new MicrosoftIsoLinks({ fetch: none.fetchImpl, sleep: async () => undefined }).resolve(RU), code('iso-language'));
});

test('ссылка: Microsoft прислал ссылку на чужой хост — отказ, скачивание не начинается', async () => {
  const m = msFetch({ links: { ProductDownloadOptions: [{ DownloadType: 1, Uri: 'https://evil.example/Win10.iso' }] } });
  await assert.rejects(new MicrosoftIsoLinks({ fetch: m.fetchImpl }).resolve(RU), code('iso-host'));
});

// ---- скачивание образа ----

const MIN = 100;
const MAX = 10_000;
const bytes = (n: number, fill = 7): Buffer => Buffer.alloc(n, fill);

interface Hit { url: string; range?: string }

function fileFetch(content: Buffer, options: { ignoreRange?: boolean; cutAfter?: number; redirectTo?: string; status?: number; declared?: number } = {}) {
  const hits: Hit[] = [];
  let cuts = 0;
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const range = (init?.headers as Record<string, string> | undefined)?.['range'];
    hits.push({ url, ...(range ? { range } : {}) });
    if (options.redirectTo && hits.length === 1) return new Response(null, { status: 302, headers: { location: options.redirectTo } });
    if (options.status) return new Response('no', { status: options.status });
    const start = !options.ignoreRange && range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
    const slice = content.subarray(start);
    const total = options.declared ?? content.length;
    const headers: Record<string, string> = { 'content-length': String(options.declared !== undefined ? options.declared : slice.length) };
    if (start > 0) headers['content-range'] = `bytes ${start}-${content.length - 1}/${content.length}`;
    if (options.cutAfter !== undefined && cuts++ === 0) {
      // Первое соединение рвётся посреди файла.
      const part = slice.subarray(0, options.cutAfter);
      let pulled = 0;
      const stream = new ReadableStream({ async pull(controller) { if (pulled++ === 0) controller.enqueue(new Uint8Array(part)); else { await new Promise((r) => setTimeout(r, 50)); controller.error(new Error('reset')); } } });
      return new Response(stream, { status: 200, headers: { 'content-length': String(total) } });
    }
    return new Response(new Uint8Array(slice), { status: start > 0 ? 206 : 200, headers });
  }) as typeof fetch;
  return { fetchImpl, hits };
}

async function source(fetchImpl: typeof fetch, extra: { freeBytes?: () => Promise<number>; links?: { resolve: () => Promise<string> } } = {}) {
  const home = await mkdtemp(path.join(root, 'h-'));
  const lines: string[] = [];
  const src = new WindowsIsoSource({
    home, fetch: fetchImpl, progress: (l) => lines.push(l), limits: { minBytes: MIN, maxBytes: MAX },
    links: extra.links ?? { resolve: async () => GOOD_LINK },
    ...(extra.freeBytes ? { freeBytes: extra.freeBytes } : {}),
  });
  const dir = path.join(home, 'windows-iso');
  return { src, home, lines, dir, file: path.join(dir, windowsIsoFileName(RU)) };
}

test('скачивание: файл целиком, имя из нашего кода языка, размер сверен, прогресс с процентами, .part убран', async () => {
  const content = bytes(2000);
  const f = fileFetch(content);
  const s = await source(f.fetchImpl);
  const result = await s.src.download('ru-RU');
  assert.equal(result, s.file);
  assert.equal(path.basename(result), 'Win10_22H2_ru-RU_x64.iso');
  assert.deepEqual(await readFile(result), content);
  await assert.rejects(stat(`${result}.part`));
  assert.ok(s.lines.some((l) => /Скачано \d+%/.test(l)) && s.lines.some((l) => /Скачиваю образ/.test(l)));
  assert.equal(await s.src.existing('ru-RU'), s.file);
  assert.equal(await s.src.existing('en-US'), null);
});

test('скачивание: уже скачанный образ — без запросов в сеть', async () => {
  const f = fileFetch(bytes(500));
  const s = await source(f.fetchImpl, { links: { resolve: async () => { throw new Error('не должно быть'); } } });
  await mkdir(s.dir, { recursive: true });
  await writeFile(s.file, bytes(500));
  assert.equal(await s.src.download('ru-RU'), s.file);
  assert.equal(f.hits.length, 0);
});

test('скачивание: продолжение — Range с места обрыва, дописывается в .part; сервер без Range — заново с начала', async () => {
  const content = Buffer.from(Array.from({ length: 3000 }, (_, i) => i % 251));
  const f = fileFetch(content);
  const s = await source(f.fetchImpl);
  await mkdir(s.dir, { recursive: true });
  await writeFile(`${s.file}.part`, content.subarray(0, 1200));
  await s.src.download('ru-RU');
  assert.equal(f.hits[0]!.range, 'bytes=1200-');
  assert.deepEqual(await readFile(s.file), content);
  assert.ok(s.lines.some((l) => /Продолжаю скачивание.*40%/.test(l)));

  const g = fileFetch(content, { ignoreRange: true });
  const s2 = await source(g.fetchImpl);
  await mkdir(s2.dir, { recursive: true });
  await writeFile(`${s2.file}.part`, content.subarray(0, 1200));
  await s2.src.download('ru-RU');
  assert.deepEqual(await readFile(s2.file), content, 'без Range файл не склеивается с мусором');
});

test('скачивание: обрыв посреди файла — продолжается само с того же места', async () => {
  const content = Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 7) % 253));
  const f = fileFetch(content, { cutAfter: 1500 });
  const s = await source(f.fetchImpl);
  await s.src.download('ru-RU');
  assert.deepEqual(await readFile(s.file), content);
  assert.equal(f.hits.length, 2);
  assert.match(f.hits[1]!.range ?? '', /^bytes=\d+-$/);
  assert.ok(s.lines.some((l) => /прервалось, продолжаю/.test(l)));
});

test('скачивание: размер не как у образа (мал, велик, не заявлен), Microsoft прислал больше заявленного — отказ, файла нет', async () => {
  for (const content of [bytes(50), bytes(MAX + 1)]) {
    const s = await source(fileFetch(content).fetchImpl);
    await assert.rejects(s.src.download('ru-RU'), code('iso-size'));
    await assert.rejects(stat(s.file));
  }
  const over = await source(fileFetch(bytes(1000), { declared: 500 }).fetchImpl);
  await assert.rejects(over.src.download('ru-RU'), code('iso-size'));
  await assert.rejects(stat(over.file));
});

test('скачивание: перенаправление на чужой хост и чужая ссылка — отказ; свой хост Microsoft — идём', async () => {
  const evil = fileFetch(bytes(500), { redirectTo: 'https://evil.example/a.iso' });
  const s = await source(evil.fetchImpl);
  await assert.rejects(s.src.download('ru-RU'), code('iso-host'));
  assert.equal(evil.hits.length, 1, 'на чужой хост запрос не уходит');
  const bad = await source(fileFetch(bytes(500)).fetchImpl, { links: { resolve: async () => 'http://software.download.prss.microsoft.com/a.iso' } });
  await assert.rejects(bad.src.download('ru-RU'), code('iso-host'));
  const ok = fileFetch(bytes(500), { redirectTo: 'https://software-download.microsoft.com/b.iso' });
  const s3 = await source(ok.fetchImpl);
  await s3.src.download('ru-RU');
  assert.equal(ok.hits.length, 2);
});

test('скачивание: отказ Microsoft (403/429) — iso-blocked с текстом про VPN; другой код — iso-microsoft; нет места — low-disk без записи на диск', async () => {
  for (const status of [403, 429]) {
    const s = await source(fileFetch(bytes(500), { status }).fetchImpl);
    await assert.rejects(s.src.download('ru-RU'), (e: unknown) => e instanceof ProfileError && e.code === 'iso-blocked' && /Включите VPN/.test(e.message));
  }
  await assert.rejects((await source(fileFetch(bytes(500), { status: 500 }).fetchImpl)).src.download('ru-RU'), code('iso-microsoft'));
  const full = await source(fileFetch(bytes(500)).fetchImpl, { freeBytes: async () => 10 });
  await assert.rejects(full.src.download('ru-RU'), code('low-disk'));
  await assert.rejects(stat(`${full.file}.part`));
});

test('скачивание: язык не из таблицы — отказ до сети; ошибка ссылки от Microsoft передаётся как есть', async () => {
  const f = fileFetch(bytes(500));
  const s = await source(f.fetchImpl);
  for (const bad of ['xx-XX', '../x', undefined, 5]) {
    await assert.rejects(s.src.download(bad), code('bad-input'));
    await assert.rejects(s.src.existing(bad), code('bad-input'));
  }
  assert.equal(f.hits.length, 0);
  const blocked = await source(f.fetchImpl, { links: { resolve: async () => { throw new ProfileError('iso-blocked', ISO_BLOCKED_MESSAGE); } } });
  await assert.rejects(blocked.src.download('ru-RU'), code('iso-blocked'));
});
