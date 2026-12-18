import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { AppController } from './app-controller.ts';
import { ProfileError } from './errors.ts';

/** Всё, что окно может попросить у приложения. */
export type AppApi = Pick<
  AppController,
  'state' | 'splitProxy' | 'probe' | 'checkProfile' | 'create' | 'start' | 'stop' | 'reset' | 'remove' | 'buildTemplate' | 'buildWindows' | 'disableHyperV' | 'downloadIso' | 'isoDownloaded' | 'importTemplate' | 'installVirtualBox' | 'pickIso' | 'pickFolder' | 'pickImage' | 'nearbyImages' | 'openLink' | 'importImage' | 'sendFiles' | 'removeFiles' | 'pasteText' | 'drives' | 'setResources' | 'busy'
>;

export const MAX_BODY_BYTES = 64 * 1024;
export const TOKEN_HEADER = 'x-workbay-token';
export const TOKEN_QUERY = 't';
export const APP_NAME = 'workbay';
const RATE_WINDOW_MS = 10_000;
const REQUESTS_PER_WINDOW = 200;
const MINUTE_MS = 60_000;
const PROBES_PER_MINUTE = 6;
const ACTIONS_PER_MINUTE = 20;
const PICKS_PER_MINUTE = 5;
const DRIVE_LISTS_PER_MINUTE = 12;
const GENERIC_ERROR = 'Не получилось выполнить действие. Повторите; если не поможет — перезапустите Workbay.';

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Страница и её файлы: только эти имена, ничего из адреса запроса на диск не попадает. */
const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  // Переключатель языка (модуль page-i18n) и словарь переводов.
  '/page-i18n-boot.js': { file: 'page-i18n-boot.js', type: 'text/javascript; charset=utf-8' },
  '/page-i18n.js': { file: 'page-i18n.js', type: 'text/javascript; charset=utf-8' },
  '/page-i18n-dom.js': { file: 'page-i18n-dom.js', type: 'text/javascript; charset=utf-8' },
  '/page-i18n-text.js': { file: 'page-i18n-text.js', type: 'text/javascript; charset=utf-8' },
  '/page-i18n-toggle.js': { file: 'page-i18n-toggle.js', type: 'text/javascript; charset=utf-8' },
  // Значок окна (тот же файл, что у ярлыка).
  '/workbay.ico': { file: 'workbay.ico', type: 'image/x-icon' },
  '/summary.js': { file: 'summary.js', type: 'text/javascript; charset=utf-8' },
  '/job-eta.js': { file: 'job-eta.js', type: 'text/javascript; charset=utf-8' },
  '/dict.json': { file: 'dict.json', type: 'application/json; charset=utf-8' },
  // Общая оболочка (npm run sync-shell): токены, стекло, шрифты. Только эти имена.
  '/shell/tokens.css': { file: 'shell/tokens.css', type: 'text/css; charset=utf-8' },
  '/shell/glass.css': { file: 'shell/glass.css', type: 'text/css; charset=utf-8' },
  '/shell/cinema.css': { file: 'shell/cinema.css', type: 'text/css; charset=utf-8' },
  '/shell/inter-cyrillic.woff2': { file: 'shell/inter-cyrillic.woff2', type: 'font/woff2' },
  '/shell/inter-latin.woff2': { file: 'shell/inter-latin.woff2', type: 'font/woff2' },
  '/shell/exo2-cyrillic.woff2': { file: 'shell/exo2-cyrillic.woff2', type: 'font/woff2' },
  '/shell/exo2-latin.woff2': { file: 'shell/exo2-latin.woff2', type: 'font/woff2' },
};

const STATUS_BY_CODE: Record<string, number> = { busy: 409, 'not-found': 404, 'rate-limit': 429 };

interface Reply {
  status: number;
  body: unknown;
  /** Тип содержимого для файлов; у JSON-ответов не указывается. */
  type?: string;
}

/** Окно по шагам: «не больше N запросов за период». */
class RateLimit {
  private readonly hits: number[] = [];
  private readonly limit: number;
  private readonly periodMs: number;

  constructor(limit: number, periodMs: number) {
    this.limit = limit;
    this.periodMs = periodMs;
  }

  allow(now: number): boolean {
    while (this.hits.length > 0 && now - this.hits[0]! >= this.periodMs) this.hits.shift();
    if (this.hits.length >= this.limit) return false;
    this.hits.push(now);
    return true;
  }
}

export interface AppServerOptions {
  api: AppApi;
  /** Случайный секрет окна: в адресе при открытии, дальше в заголовке каждого запроса. */
  token: string;
  /** Папка со страницей (index.html, app.js, app.css). */
  uiDir?: string;
  /** Чтение файла страницы не с диска (в Workbay.exe страница лежит внутри файла). Нужен uiDir или readAsset. */
  readAsset?: (file: string) => Promise<Buffer>;
  now?: () => number;
}

/**
 * Локальный сервер окна. Только 127.0.0.1 и случайный порт. Защита от чужих сайтов в браузере: токен в каждом запросе,
 * точный Host, проверка Origin и Sec-Fetch-Site, действия только POST с JSON, никаких CORS-заголовков, лимит тела и частоты.
 */
export class AppServer {
  private readonly options: AppServerOptions;
  private readonly server: http.Server;
  private readonly now: () => number;
  private readonly total = new RateLimit(REQUESTS_PER_WINDOW, RATE_WINDOW_MS);
  private readonly probes = new RateLimit(PROBES_PER_MINUTE, MINUTE_MS);
  private readonly actions = new RateLimit(ACTIONS_PER_MINUTE, MINUTE_MS);
  private readonly picks = new RateLimit(PICKS_PER_MINUTE, MINUTE_MS);
  private readonly driveLists = new RateLimit(DRIVE_LISTS_PER_MINUTE, MINUTE_MS);
  private port = 0;
  private lastSeen: number;

  constructor(options: AppServerOptions) {
    if (options.uiDir === undefined && options.readAsset === undefined) throw new ProfileError('bad-config', 'Не задан источник страницы окна.');
    this.options = options;
    this.now = options.now ?? Date.now;
    this.lastSeen = this.now();
    this.server = http.createServer((request, response) => {
      void this.handle(request, response);
    });
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  get listeningPort(): number {
    return this.port;
  }

  /** Адрес окна вместе с токеном (для запуска окна и повторного запуска). */
  windowUrl(): string {
    return `http://127.0.0.1:${this.port}/?${TOKEN_QUERY}=${this.options.token}`;
  }

  /** Сколько мс окно ничего не спрашивало (закрытое окно — пауза растёт). */
  idleMs(): number {
    return this.now() - this.lastSeen;
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    let reply: Reply;
    try {
      reply = await this.route(request);
    } catch (error) {
      reply = errorReply(error);
    }
    this.send(response, reply);
  }

  private send(response: http.ServerResponse, reply: Reply): void {
    const payload = reply.type ? (reply.body as string | Buffer) : JSON.stringify(reply.body);
    response.writeHead(reply.status, {
      'Content-Type': reply.type ?? 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': CSP,
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
    });
    response.end(payload);
  }

  private async route(request: http.IncomingMessage): Promise<Reply> {
    const method = request.method ?? '';
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${this.port}`);
    this.checkOrigin(request, method);
    if (!this.total.allow(this.now())) throw new ProfileError('rate-limit', 'Слишком много запросов. Подождите немного.');
    if (method !== 'GET' && method !== 'POST') return { status: 405, body: { error: 'Метод не поддерживается.' } };

    if (url.pathname.startsWith('/api/')) return this.api(request, method, url);
    if (method !== 'GET') return { status: 405, body: { error: 'Метод не поддерживается.' } };
    const asset = STATIC_FILES[url.pathname];
    if (!asset) return { status: 404, body: { error: 'Не найдено.' } };
    // Страница отдаётся только с правильным токеном: чужой сайт его не знает.
    if (url.pathname === '/' && !this.tokenOk(url.searchParams.get(TOKEN_QUERY))) {
      return { status: 403, body: 'Откройте Workbay через ярлык на рабочем столе.', type: 'text/plain; charset=utf-8' };
    }
    this.lastSeen = this.now();
    const content = await this.readAsset(asset.file);
    return { status: 200, body: content, type: asset.type };
  }

  /** Файл страницы: имя берётся только из таблицы STATIC_FILES. */
  private readAsset(file: string): Promise<Buffer> {
    const { readAsset, uiDir } = this.options;
    return readAsset ? readAsset(file) : readFile(path.join(uiDir as string, file));
  }

  /** Host — ровно наш адрес (защита от подмены DNS); Origin и Sec-Fetch-Site — только свои; у POST Origin обязателен. */
  private checkOrigin(request: http.IncomingMessage, method: string): void {
    const self = `127.0.0.1:${this.port}`;
    const forbidden = new ProfileError('forbidden', 'Запрос отклонён.');
    if (request.headers.host !== self) throw forbidden;
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== `http://${self}`) throw forbidden;
    if (method === 'POST' && origin === undefined) throw forbidden;
    const site = request.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') throw forbidden;
  }

  private tokenOk(given: string | string[] | null | undefined): boolean {
    if (typeof given !== 'string') return false;
    const a = Buffer.from(given);
    const b = Buffer.from(this.options.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private async api(request: http.IncomingMessage, method: string, url: URL): Promise<Reply> {
    if (!this.tokenOk(request.headers[TOKEN_HEADER])) throw new ProfileError('forbidden', 'Запрос отклонён.');
    this.lastSeen = this.now();
    const api = this.options.api;
    const name = url.pathname.slice('/api/'.length);

    const limited = (bucket: RateLimit): void => {
      if (!bucket.allow(this.now())) throw new ProfileError('rate-limit', 'Слишком часто. Подождите минуту.');
    };
    if (method === 'GET') {
      if (name === 'ping') return { status: 200, body: { app: APP_NAME } };
      if (name === 'state') return { status: 200, body: await api.state() };
      // Каждый запрос запускает PowerShell — свой лимит.
      if (name === 'drives') { limited(this.driveLists); return { status: 200, body: await api.drives() }; }
      return { status: 404, body: { error: 'Не найдено.' } };
    }

    const body = await readJson(request);
    switch (name) {
      case 'proxy/split': return { status: 200, body: api.splitProxy(body) };
      case 'probe': limited(this.probes); return { status: 200, body: await api.probe(body) };
      case 'profiles/check': limited(this.probes); return { status: 200, body: await api.checkProfile(body) };
      case 'pick-iso': limited(this.picks); return { status: 200, body: await api.pickIso(body) };
      case 'pick-image': limited(this.picks); return { status: 200, body: await api.pickImage(body) };
      case 'virtualbox/install': limited(this.actions); return { status: 202, body: await api.installVirtualBox(body) };
      case 'template/import': limited(this.actions); return { status: 202, body: await api.importTemplate(body) };
      case 'images/nearby': limited(this.picks); return { status: 200, body: await api.nearbyImages() };
      case 'images': limited(this.actions); return { status: 202, body: await api.importImage(body) };
      case 'open-link': limited(this.actions); return { status: 200, body: api.openLink(body) };
      case 'pick-folder': limited(this.picks); return { status: 200, body: await api.pickFolder(body) };
      case 'profiles/files': limited(this.actions); return { status: 202, body: await api.sendFiles(body) };
      case 'profiles/paste': limited(this.actions); return { status: 202, body: await api.pasteText(body) };
      case 'profiles/files-remove': limited(this.actions); return { status: 202, body: await api.removeFiles(body) };
      case 'profiles': limited(this.actions); return { status: 202, body: await api.create(body) };
      case 'profiles/start': limited(this.actions); return { status: 202, body: await api.start(body) };
      case 'profiles/stop': limited(this.actions); return { status: 202, body: await api.stop(body) };
      case 'profiles/reset': limited(this.actions); return { status: 202, body: await api.reset(body) };
      case 'profiles/resources': limited(this.actions); return { status: 202, body: await api.setResources(body) };
      case 'profiles/delete': limited(this.actions); return { status: 202, body: await api.remove(body) };
      case 'iso/download': limited(this.actions); return { status: 202, body: await api.downloadIso(body) };
      case 'iso/ready': limited(this.actions); return { status: 200, body: await api.isoDownloaded(body) };
      case 'template': limited(this.actions); return { status: 202, body: await api.buildTemplate(body) };
      case 'template/auto': limited(this.actions); return { status: 202, body: await api.buildWindows(body) };
      case 'hyperv/disable': limited(this.actions); return { status: 202, body: await api.disableHyperV(body) };
      default: return { status: 404, body: { error: 'Не найдено.' } };
    }
  }
}

/** Тело POST: только JSON, не больше MAX_BODY_BYTES (проверяется и по заголовку, и по факту). */
async function readJson(request: http.IncomingMessage): Promise<unknown> {
  const type = (request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/json') throw new ProfileError('bad-type', 'Нужен JSON.');
  const declared = request.headers['content-length'];
  if (declared !== undefined && (!/^\d{1,9}$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    throw new ProfileError('too-large', 'Запрос слишком большой.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new ProfileError('too-large', 'Запрос слишком большой.');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new ProfileError('bad-json', 'Не удалось прочитать запрос.');
  }
}

/** Ошибка → ответ. Текст наружу только у ProfileError (в нём нет секретов); остальное — общая фраза. */
function errorReply(error: unknown): Reply {
  if (!(error instanceof ProfileError)) return { status: 500, body: { error: GENERIC_ERROR } };
  const byCode: Record<string, number> = { ...STATUS_BY_CODE, forbidden: 403, 'bad-type': 415, 'too-large': 413 };
  return { status: byCode[error.code] ?? 400, body: { error: error.message, code: error.code } };
}
