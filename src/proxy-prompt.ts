import { ProfileError } from './errors.ts';
import { parseProxy, type ProxyScheme } from './proxy.ts';

/** Ввод и вывод диалога: в работе — консоль, в тестах — подмена. askSecret не показывает набираемое. */
export interface ProxyPromptIo {
  ask(question: string): Promise<string>;
  askSecret(question: string): Promise<string>;
  print(line: string): void;
}

export interface ProxyChoice {
  /** Адрес вида схема://логин:пароль@хост:порт — содержит пароль, не печатать. */
  proxyUrl: string;
  /** Прокси умеет UDP (только SOCKS5). */
  proxyUdp: boolean;
}

const MAX_ATTEMPTS = 5;
/** Служебный адрес-пример: на нём проверяем отдельные части теми же функциями, что и готовый адрес. */
const SAMPLE_HOST = 'example.com';
const YES_ANSWERS = new Set(['да', 'д', 'y', 'yes']);
const NO_ANSWERS = new Set(['', 'нет', 'н', 'n', 'no']);

const TYPE_QUESTION = 'Тип прокси: 1 — SOCKS5, 2 — HTTP (HTTPS-прокси у продавцов = HTTP). Введите 1 или 2: ';

const SCHEME_BY_ANSWER: Record<string, ProxyScheme> = { '1': 'socks5', socks5: 'socks5', socks: 'socks5', '2': 'http', http: 'http', https: 'http' };

/** Задаёт вопрос, пока ответ не пройдёт проверку (тексты ошибок — от parseProxy, без логина и пароля). */
async function askUntilValid<T>(io: ProxyPromptIo, question: string, secret: boolean, check: (answer: string) => T): Promise<T> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const answer = secret ? await io.askSecret(question) : await io.ask(question);
    try {
      return check(answer);
    } catch (error) {
      if (!(error instanceof ProfileError)) throw error;
      io.print(error.message);
    }
  }
  throw new ProfileError('proxy-input', 'Слишком много неверных ответов. Запустите команду заново.');
}

function checkScheme(answer: string): ProxyScheme {
  const scheme = SCHEME_BY_ANSWER[answer.trim().toLowerCase()];
  if (!scheme) throw new ProfileError('proxy-scheme', 'Введите 1 (SOCKS5) или 2 (HTTP).');
  return scheme;
}

/** Адрес без схемы и порта: «1.2.3.4», «proxy.example.com», «[::1]». */
export function checkHost(answer: string): string {
  const host = answer.trim();
  const parsed = parseProxy(`http://${host}:1`);
  if (parsed.username !== undefined || parsed.host !== host.replace(/^\[|\]$/g, '')) {
    throw new ProfileError('proxy-host', 'Введите только адрес, без «http://», порта и пути (например, 203.0.113.7 или proxy.example.com).');
  }
  return host;
}

export function checkPort(answer: string): number {
  const port = answer.trim();
  if (!/^\d{1,5}$/.test(port)) throw new ProfileError('proxy-port', 'Порт прокси — число от 1 до 65535.');
  return parseProxy(`http://${SAMPLE_HOST}:${port}`).port;
}

function encodeCredential(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    throw new ProfileError('proxy-credentials', 'В логине или пароле недопустимые символы.');
  }
}

export function checkUsername(answer: string): string {
  const username = answer.trim();
  if (username) parseProxy(`http://${encodeCredential(username)}@${SAMPLE_HOST}:1`);
  return username;
}

export function checkPassword(answer: string): string {
  if (answer) parseProxy(`http://user:${encodeCredential(answer)}@${SAMPLE_HOST}:1`);
  return answer;
}

function checkYesNo(answer: string): boolean {
  const normalized = answer.trim().toLowerCase();
  if (YES_ANSWERS.has(normalized)) return true;
  if (NO_ANSWERS.has(normalized)) return false;
  throw new ProfileError('proxy-udp', 'Ответьте «да» или «нет» (Enter — нет).');
}

export interface ProxyParts {
  scheme: ProxyScheme;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

/** Собирает адрес вида схема://логин:пароль@хост:порт из проверенных частей (логин и пароль кодируются) и проверяет его целиком. */
export function buildProxyUrl(parts: ProxyParts): string {
  const { scheme, host, port, username = '', password = '' } = parts;
  const userinfo = username ? `${encodeCredential(username)}${password ? `:${encodeCredential(password)}` : ''}@` : '';
  const proxyUrl = `${scheme}://${userinfo}${host}:${port}`;
  parseProxy(proxyUrl);
  return proxyUrl;
}

/**
 * Диалог ввода прокси по шагам: тип, адрес, порт, логин, пароль (скрытый), UDP.
 * Каждый ответ проверяется теми же правилами, что и готовый адрес (parseProxy); при ошибке вопрос повторяется.
 */
export async function promptProxy(io: ProxyPromptIo): Promise<ProxyChoice> {
  const scheme = await askUntilValid(io, TYPE_QUESTION, false, checkScheme);
  const host = await askUntilValid(io, 'Адрес прокси (IP или домен): ', false, checkHost);
  const port = await askUntilValid(io, 'Порт: ', false, checkPort);
  const username = await askUntilValid(io, 'Логин (Enter — без логина): ', false, checkUsername);
  const password = username ? await askUntilValid(io, 'Пароль (при вводе не показывается; Enter — без пароля): ', true, checkPassword) : '';
  const proxyUdp = scheme === 'socks5'
    ? await askUntilValid(io, 'Прокси умеет UDP? Если не уверены — нет (да/нет, Enter — нет): ', false, checkYesNo)
    : false;

  return { proxyUrl: buildProxyUrl({ scheme, host, port, username, password }), proxyUdp };
}
