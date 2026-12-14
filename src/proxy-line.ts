import { PROXY_LINE_MAX_LENGTH } from './constants.ts';
import { ProfileError } from './errors.ts';
import type { ProxyScheme } from './proxy.ts';
import { checkHost, checkPassword, checkPort, checkUsername } from './proxy-prompt.ts';

/** Прокси одной строкой от продавца → поля окна. Тексты ошибок никогда не содержат логин, пароль и саму строку. */

export interface ProxyLineParts {
  /** Есть только если схема была в строке. */
  scheme?: ProxyScheme;
  host: string;
  port: string;
  username: string;
  password: string;
}

const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\//i;
const SCHEME_BY_NAME: Record<string, ProxyScheme> = { socks5: 'socks5', socks5h: 'socks5', socks: 'socks5', http: 'http', https: 'http' };
const EDGES = /^[\s:]+|[\s:]+$/g;
/** Голый IPv6 без скобок: «2001:db8::1…» — две группы из hex и «::» дальше. */
const BARE_IPV6 = /^[0-9a-f]{1,4}:[0-9a-f]{0,4}:/i;
const ONLY_DIGITS = /^\d+$/;

const BAD_FORMAT = 'Не удалось разобрать строку прокси. Примеры: 1.2.3.4:1080, 1.2.3.4:1080:логин:пароль, логин:пароль@1.2.3.4:1080.';

/** Пробелы и двоеточия по краям поля убираются, середина не трогается. */
export function trimProxyField(value: string): string {
  return value.replace(EDGES, '');
}

/** Адрес и порт плюс всё, что идёт после порта (логин и пароль формата host:port:login:pass). */
function splitHostPort(part: string): { host: string; port: string; rest: string[] } {
  const text = trimProxyField(part);
  if (BARE_IPV6.test(text) && text.includes('::')) {
    throw new ProfileError('proxy-format', 'IPv6-адрес нужно писать в квадратных скобках: [2001:db8::1]:1080.');
  }
  let host: string;
  let tail: string;
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close < 0) throw new ProfileError('proxy-host', 'Адрес прокси (IPv6) указан неверно: нет закрывающей скобки.');
    host = text.slice(0, close + 1);
    tail = text.slice(close + 1);
    if (tail !== '' && !tail.startsWith(':')) throw new ProfileError('proxy-format', BAD_FORMAT);
  } else {
    const colon = text.indexOf(':');
    host = colon < 0 ? text : text.slice(0, colon);
    tail = colon < 0 ? '' : text.slice(colon);
  }
  // Одно число без двоеточия — это порт без адреса.
  if (!tail && !text.startsWith('[') && ONLY_DIGITS.test(host)) throw new ProfileError('proxy-host', 'Не указан адрес (хост) прокси.');
  const [port = '', ...rest] = splitFirst(tail.replace(/^:/, ''), 3);
  return { host: host.trim(), port: port.trim(), rest };
}

/** Делит строку не больше чем на `count` частей по двоеточию; последняя часть — остаток целиком. */
function splitFirst(text: string, count: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (parts.length < count - 1) {
    const colon = rest.indexOf(':');
    if (colon < 0) break;
    parts.push(rest.slice(0, colon));
    rest = rest.slice(colon + 1);
  }
  parts.push(rest);
  return parts;
}

function checkedHost(host: string): string {
  try {
    return checkHost(host);
  } catch {
    throw new ProfileError('proxy-host', 'Адрес (хост) прокси указан неверно: допустимы буквы, цифры, точки и дефисы.');
  }
}

/**
 * Разбирает строку прокси: host:port, host:port:login:pass, login:pass@host:port, с схемой и IPv6 в скобках.
 * Пароль может содержать «:» и «@»; логин и пароль берутся как есть (кодирует их buildProxyUrl).
 */
export function splitProxyLine(line: string): ProxyLineParts {
  if (typeof line !== 'string') throw new ProfileError('proxy-empty', 'Вставьте строку прокси.');
  if (line.length > PROXY_LINE_MAX_LENGTH) throw new ProfileError('proxy-format', 'Строка прокси слишком длинная.');
  let text = trimProxyField(line);
  if (!text) throw new ProfileError('proxy-empty', 'Вставьте строку прокси.');

  let scheme: ProxyScheme | undefined;
  const schemeMatch = SCHEME_PATTERN.exec(text);
  if (schemeMatch) {
    scheme = SCHEME_BY_NAME[schemeMatch[1]!.toLowerCase()];
    if (!scheme) throw new ProfileError('proxy-scheme', 'Такой тип прокси не поддерживается: нужен socks5 или http.');
    text = trimProxyField(text.slice(schemeMatch[0].length));
  }

  let username = '';
  let password = '';
  let address = text;
  const at = text.lastIndexOf('@');
  if (at >= 0) {
    const userinfo = text.slice(0, at);
    const colon = userinfo.indexOf(':');
    username = trimProxyField(colon < 0 ? userinfo : userinfo.slice(0, colon));
    password = colon < 0 ? '' : trimProxyField(userinfo.slice(colon + 1));
    address = text.slice(at + 1);
  }

  const { host, port, rest } = splitHostPort(address);
  if (at >= 0 && rest.length > 0) throw new ProfileError('proxy-format', BAD_FORMAT);
  if (at < 0 && rest.length === 1) throw new ProfileError('proxy-format', 'После порта указан логин, но нет пароля. Нужно host:port:логин:пароль.');
  if (at < 0 && rest.length === 2) {
    username = trimProxyField(rest[0]!);
    password = trimProxyField(rest[1]!);
  }

  const result: ProxyLineParts = {
    host: checkedHost(host),
    port: String(checkPort(port)),
    username: checkUsername(username),
    password: checkPassword(password),
  };
  return scheme ? { scheme, ...result } : result;
}
