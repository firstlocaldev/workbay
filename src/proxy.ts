import { CREDENTIAL_MAX_LENGTH, HOST_MAX_LENGTH, PORT_MAX, PORT_MIN } from './constants.ts';
import { ProfileError } from './errors.ts';

export type ProxyScheme = 'socks5' | 'http';

export interface ProxyConfig {
  scheme: ProxyScheme;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

const PROXY_URL_PATTERN = /^([a-z][a-z0-9+.-]*):\/\/(?:([^:@/\s]*)(?::([^@/\s]*))?@)?(\[[0-9a-fA-F:.]+\]|[^:/\s]*)(?::([^/\s]*))?\/?$/i;
const HOSTNAME_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV6_LITERAL = /^[0-9a-f:.]+$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const FORMAT_HINT = 'Формат: socks5://логин:пароль@адрес:порт или http://адрес:порт';

/** Разбор строки прокси. Тексты ошибок никогда не содержат логин и пароль. */
export function parseProxy(input: string): ProxyConfig {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text) throw new ProfileError('proxy-empty', `Прокси не указан. ${FORMAT_HINT}`);

  const m = PROXY_URL_PATTERN.exec(text);
  if (!m) throw new ProfileError('proxy-format', `Не удалось разобрать адрес прокси. ${FORMAT_HINT}`);
  const [, rawScheme = '', rawUser, rawPass, rawHost = '', rawPort] = m;

  const scheme = rawScheme.toLowerCase();
  if (scheme !== 'socks5' && scheme !== 'http') {
    throw new ProfileError('proxy-scheme', `Тип прокси «${rawScheme}» не поддерживается: нужен socks5 или http.`);
  }

  const host = parseHost(rawHost);
  const port = parsePort(rawPort);
  const username = decodeCredential(rawUser, 'логин');
  const password = decodeCredential(rawPass, 'пароль');

  const config: ProxyConfig = { scheme, host, port };
  if (username) config.username = username;
  if (password) config.password = password;
  return config;
}

function parseHost(raw: string): string {
  if (!raw) throw new ProfileError('proxy-host', 'Не указан адрес (хост) прокси.');
  if (raw.startsWith('[')) {
    const inner = raw.slice(1, -1);
    if (!IPV6_LITERAL.test(inner) || !inner.includes(':')) {
      throw new ProfileError('proxy-host', 'Адрес прокси (IPv6) указан неверно.');
    }
    return inner;
  }
  const labels = raw.split('.');
  if (raw.length > HOST_MAX_LENGTH || labels.some((label) => !HOSTNAME_LABEL.test(label))) {
    throw new ProfileError('proxy-host', 'Адрес (хост) прокси указан неверно: допустимы буквы, цифры, точки и дефисы.');
  }
  return raw;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') throw new ProfileError('proxy-port', 'Не указан порт прокси (число от 1 до 65535).');
  if (!/^\d{1,5}$/.test(raw)) throw new ProfileError('proxy-port', 'Порт прокси должен быть числом от 1 до 65535.');
  const port = Number(raw);
  if (port < PORT_MIN || port > PORT_MAX) {
    throw new ProfileError('proxy-port', `Порт прокси ${port} вне диапазона: нужно от ${PORT_MIN} до ${PORT_MAX}.`);
  }
  return port;
}

function decodeCredential(raw: string | undefined, label: string): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    throw new ProfileError('proxy-credentials', `В поле «${label}» неверная %-кодировка.`);
  }
  if (CONTROL_CHARS.test(value)) {
    throw new ProfileError('proxy-credentials', `В поле «${label}» недопустимые управляющие символы.`);
  }
  if (value.length > CREDENTIAL_MAX_LENGTH) {
    throw new ProfileError('proxy-credentials', `Поле «${label}» слишком длинное.`);
  }
  return value;
}
