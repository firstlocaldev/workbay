import { randomUUID } from 'node:crypto';
import {
  WINDOWS_ISO_API_ATTEMPTS, WINDOWS_ISO_API_MAX_TEXT_BYTES, WINDOWS_ISO_API_RETRY_DELAY_MS, WINDOWS_ISO_API_TIMEOUT_MS,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import type { WindowsLanguage } from './windows-choice.ts';

/**
 * Официальная ссылка на ISO Windows 10 22H2 с сайта Microsoft. Тот же открытый интерфейс «software-download-connector»,
 * через который работает страница загрузки Microsoft (протокол описан открытым скриптом Fido; код — своя реализация).
 * Все адреса зашиты здесь, от человека приходит только код языка из таблицы; запросы идут только на хосты из белых списков.
 */

/** Хосты, куда программа ходит за ссылкой (API Microsoft). */
export const WINDOWS_ISO_API_HOSTS: ReadonlySet<string> = new Set(['www.microsoft.com', 'vlscppe.microsoft.com', 'ov-df.microsoft.com']);
/** Хосты, откуда разрешено качать сам ISO (ссылка приходит от Microsoft: проверяется каждая ссылка и каждое перенаправление). */
export const WINDOWS_ISO_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set(['software.download.prss.microsoft.com', 'software-download.microsoft.com']);

/** Постоянные значения протокола страницы загрузки Microsoft (не секреты: они же в открытом скрипте Fido и в коде страницы). */
const ORG_ID = 'y6jn8c31';
const PROFILE_ID = '606624d44113';
const INSTANCE_ID = '560dc9f3-1aa5-4a2f-b63c-9e18f8d0e175';
/** «Windows 10 Home/Pro/Edu» 22H2 (многоязычный выпуск). */
const PRODUCT_EDITION_ID = '2618';
const API_LOCALE = 'en-US';
const DOWNLOAD_TYPE_X64 = 1;
const REFERER = 'https://www.microsoft.com/software-download/windows10';
const API_BASE = 'https://www.microsoft.com/software-download-connector/api';
/** Ответы, по которым ясно: Microsoft отказывает этому адресу или стране. */
const BLOCKED_STATUSES: ReadonlySet<number> = new Set([403, 429, 451]);
const BLOCKED_TEXT = /sentinel|715-123130|banned|sanction/i;
/** Тип ошибки «адрес запрещён» в ответе API (Errors[0].Type). */
const ERROR_TYPE_BLOCKED = 9;
const SKU_ID = /^\d{1,10}$/;
const ERROR_TEXT_MAX_LENGTH = 160;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export const ISO_BLOCKED_MESSAGE = 'Microsoft не отдаёт файл из вашей страны. Включите VPN и нажмите ещё раз — или скачайте ISO вручную и укажите файл.';

export function isAllowedMicrosoftUrl(raw: string, hosts: ReadonlySet<string>): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.has(url.hostname);
}

interface ApiError {
  Key?: unknown;
  Value?: unknown;
  Type?: unknown;
}

function firstError(json: unknown): ApiError | undefined {
  const errors = (json as { Errors?: unknown } | null)?.Errors;
  return Array.isArray(errors) && errors.length > 0 ? (errors[0] as ApiError) : undefined;
}

/** Ошибка из ответа API Microsoft → ошибка программы: запрет по стране/адресу — iso-blocked, остальное — iso-microsoft. */
export function microsoftApiError(error: ApiError): ProfileError {
  const text = typeof error.Value === 'string' ? error.Value : '';
  if (error.Type === ERROR_TYPE_BLOCKED || BLOCKED_TEXT.test(text) || BLOCKED_TEXT.test(typeof error.Key === 'string' ? error.Key : '')) {
    return new ProfileError('iso-blocked', ISO_BLOCKED_MESSAGE);
  }
  const shown = text.replace(CONTROL_CHARS, ' ').trim().slice(0, ERROR_TEXT_MAX_LENGTH);
  if (!shown) return new ProfileError('iso-microsoft', 'Microsoft не дал ссылку на образ Windows. Повторите позже или скачайте ISO вручную.');
  return new ProfileError('iso-microsoft', `Microsoft не дал ссылку на образ Windows: ${shown}. Повторите позже или скачайте ISO вручную.`);
}

/** Из ответа mdt.js: параметры w (шестнадцатеричная строка) и rticks (число). */
export function parseMdt(text: string): { w: string; rticks: string } {
  const w = /[?&]w=([A-F0-9]+)/.exec(text)?.[1];
  const rticks = /rticks\s*=\s*["']\+?(\d+)/.exec(text)?.[1];
  if (!w || !rticks) throw new ProfileError('iso-microsoft', 'Сайт Microsoft ответил неожиданно: ссылку на образ получить не удалось. Скачайте ISO вручную.');
  return { w, rticks };
}

/** Выпуск (SKU) нужного языка из ответа getskuinformationbyproductedition. */
export function findSku(json: unknown, language: WindowsLanguage): string | undefined {
  const error = firstError(json);
  if (error) throw microsoftApiError(error);
  const skus = (json as { Skus?: unknown } | null)?.Skus;
  if (!Array.isArray(skus)) return undefined;
  const found = skus.find((sku: { Language?: unknown }) => sku?.Language === language.microsoft) as { Id?: unknown } | undefined;
  const id = typeof found?.Id === 'number' || typeof found?.Id === 'string' ? String(found.Id) : '';
  return SKU_ID.test(id) ? id : undefined;
}

/** Ссылка на 64-битный ISO из ответа GetProductDownloadLinksBySku; чужой хост — отказ. */
export function findX64Link(json: unknown): string {
  const error = firstError(json);
  if (error) throw microsoftApiError(error);
  const options = (json as { ProductDownloadOptions?: unknown } | null)?.ProductDownloadOptions;
  const uri = Array.isArray(options) ? (options.find((option: { DownloadType?: unknown }) => option?.DownloadType === DOWNLOAD_TYPE_X64) as { Uri?: unknown } | undefined)?.Uri : undefined;
  if (typeof uri !== 'string') throw new ProfileError('iso-microsoft', 'Microsoft не дал ссылку на 64-битный образ Windows 10. Скачайте ISO вручную.');
  if (!isAllowedMicrosoftUrl(uri, WINDOWS_ISO_DOWNLOAD_HOSTS)) {
    throw new ProfileError('iso-host', 'Ссылка на образ ведёт не на сервер Microsoft. Скачивание остановлено; скачайте ISO вручную.');
  }
  return uri;
}

export interface MicrosoftIsoLinksDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  newSessionId?: () => string;
  now?: () => number;
}

/** Получает у Microsoft временную официальную ссылку на ISO нужного языка (ссылка живёт около суток и привязана к сеансу). */
export class MicrosoftIsoLinks {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly newSessionId: () => string;
  private readonly now: () => number;

  constructor(deps: MicrosoftIsoLinksDeps = {}) {
    this.fetchImpl = deps.fetch ?? fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.newSessionId = deps.newSessionId ?? randomUUID;
    this.now = deps.now ?? Date.now;
  }

  async resolve(language: WindowsLanguage): Promise<string> {
    const session = this.newSessionId();
    // Страница Microsoft перед выдачей ссылки «регистрирует» сеанс двумя служебными запросами; без них ссылку не дают.
    await this.get(this.url('https://vlscppe.microsoft.com/tags', { org_id: ORG_ID, session_id: session }));
    const { w, rticks } = parseMdt(await this.get(this.url('https://ov-df.microsoft.com/mdt.js', { instanceId: INSTANCE_ID, PageId: 'si', session_id: session })));
    await this.get(this.url('https://ov-df.microsoft.com/', { session_id: session, CustomerId: INSTANCE_ID, PageId: 'si', w, mdt: String(this.now()), rticks }));

    const skuUrl = this.url(`${API_BASE}/getskuinformationbyproductedition`, {
      profile: PROFILE_ID, productEditionId: PRODUCT_EDITION_ID, SKU: 'undefined', friendlyFileName: 'undefined', Locale: API_LOCALE, sessionID: session,
    });
    const sku = await this.withRetries(async () => findSku(JSON.parse(await this.get(skuUrl)), language));
    if (!sku) throw new ProfileError('iso-language', 'Microsoft не предлагает Windows 10 на этом языке. Выберите другой язык или скачайте ISO вручную.');

    const linkUrl = this.url(`${API_BASE}/GetProductDownloadLinksBySku`, {
      profile: PROFILE_ID, productEditionId: 'undefined', SKU: sku, friendlyFileName: 'undefined', Locale: API_LOCALE, sessionID: session,
    });
    return findX64Link(await this.parseJson(await this.get(linkUrl, REFERER)));
  }

  private url(base: string, query: Record<string, string>): string {
    const url = new URL(base);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url.toString();
  }

  /** Список выпусков иногда приходит пустым с первого раза: несколько попыток; запрет и ошибки Microsoft повторять незачем. */
  private async withRetries(attempt: () => Promise<string | undefined>): Promise<string | undefined> {
    for (let n = 1; ; n++) {
      let sku: string | undefined;
      try {
        sku = await attempt();
      } catch (error) {
        if (error instanceof SyntaxError) throw this.unexpected();
        throw error;
      }
      if (sku || n >= WINDOWS_ISO_API_ATTEMPTS) return sku;
      await this.sleep(WINDOWS_ISO_API_RETRY_DELAY_MS);
    }
  }

  private unexpected(): ProfileError {
    return new ProfileError('iso-microsoft', 'Сайт Microsoft ответил неожиданно: ссылку на образ получить не удалось. Скачайте ISO вручную.');
  }

  private async parseJson(text: string): Promise<unknown> {
    try {
      return JSON.parse(text);
    } catch {
      throw this.unexpected();
    }
  }

  /** Один запрос к API Microsoft: только белый список хостов, без перенаправлений, с ограничением времени и размера ответа. */
  private async get(url: string, referer?: string): Promise<string> {
    if (!isAllowedMicrosoftUrl(url, WINDOWS_ISO_API_HOSTS)) throw new ProfileError('bad-url', 'Адрес не из списка официальных источников.');
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        redirect: 'manual',
        headers: referer ? { referer } : {},
        signal: AbortSignal.timeout(WINDOWS_ISO_API_TIMEOUT_MS),
      });
    } catch {
      throw new ProfileError('iso-network', 'Нет связи с сайтом Microsoft. Проверьте подключение к интернету и повторите.');
    }
    if (BLOCKED_STATUSES.has(response.status)) throw new ProfileError('iso-blocked', ISO_BLOCKED_MESSAGE);
    if (!response.ok) throw new ProfileError('iso-microsoft', `Сайт Microsoft ответил ошибкой (код ${response.status}). Повторите позже или скачайте ISO вручную.`);
    const text = await response.text();
    if (text.length > WINDOWS_ISO_API_MAX_TEXT_BYTES) throw this.unexpected();
    return text;
  }
}
