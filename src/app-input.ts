import { externalLinkUrl } from './brand.ts';
import { CREDENTIAL_MAX_LENGTH, IMAGE_ID_REQUEST_MAX_LENGTH, IMAGE_PATH_MAX_LENGTH, IMAGE_TITLE_MAX_LENGTH, PROFILE_NAME_MAX_LENGTH, PROXY_LINE_MAX_LENGTH, SHARED_FILES_PATH_MAX_LENGTH } from './constants.ts';
import { parseDriveLetter } from './drives.ts';
import { ProfileError } from './errors.ts';
import { normalizeKeyboardLayouts } from './keyboard-layouts.ts';
import { isValidProfileId } from './profile-id.ts';
import { normalizeProfileName } from './profile.ts';
import type { ProxyScheme } from './proxy.ts';
import { buildProxyUrl, checkHost, checkPassword, checkPort, checkUsername } from './proxy-prompt.ts';
import { resolveAppSelection, TEMPLATE_APPS } from './template-apps.ts';
import { splitProxyLine, trimProxyField, type ProxyLineParts } from './proxy-line.ts';
import { parseTemplateVariant, windowsLanguageById, type TemplateVariant } from './windows-choice.ts';

/** Проверка тел запросов окна. Тексты ошибок — для человека и никогда не содержат введённый пароль. */

export const ISO_PATH_MAX_LENGTH = 1024;

/** Язык окна Workbay; от него зависят тексты системных окон выбора файла. */
export type UiLang = 'ru' | 'en';

export interface ProxyInput {
  proxyUrl: string;
  proxyUdp: boolean;
}

export interface CreateInput extends ProxyInput {
  name: string;
  allowUnreachable: boolean;
  /** Память и ядра из ползунков формы; нет — расчёт по железу. Границы проверяет служба. */
  resources?: { memoryMb: number; cpus: number };
  /** Буква диска для ВМ профиля; нет — прежняя папка данных. Остальное проверит служба по списку дисков. */
  drive?: string;
  /** Образ профиля (имя ВМ-образа); нет — самый новый. Принадлежность каталогу проверяет служба. */
  image?: string;
  /** Раскладки клавиатуры Windows (id из таблицы); нет — по умолчанию. */
  keyboardLayouts?: string[];
}

type Body = Record<string, unknown>;

function bad(message: string): ProfileError {
  return new ProfileError('bad-input', message);
}

function asBody(raw: unknown, allowed: readonly string[]): Body {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Ждали данные в виде объекта.');
  const body = raw as Body;
  const extra = Object.keys(body).find((key) => !allowed.includes(key));
  if (extra !== undefined) throw bad('В запросе лишние поля.');
  return body;
}

function text(body: Body, key: string, label: string, maxLength: number, required: boolean): string {
  const value = body[key];
  if (value === undefined || value === null || value === '') {
    if (required) throw bad(`Заполните поле «${label}».`);
    return '';
  }
  if (typeof value !== 'string') throw bad(`Поле «${label}» должно быть текстом.`);
  if (value.length > maxLength) throw bad(`Поле «${label}» слишком длинное.`);
  return value;
}

function flag(body: Body, key: string): boolean {
  const value = body[key];
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw bad('Флажок должен быть «да» или «нет».');
  return value;
}

function portText(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw bad('Порт — целое число от 1 до 65535.');
    return String(value);
  }
  if (typeof value === 'string') return trimProxyField(value);
  throw bad('Укажите порт прокси — число от 1 до 65535.');
}

const PROXY_FIELDS = ['scheme', 'host', 'port', 'username', 'password', 'udp'] as const;

function proxyFromBody(body: Body): ProxyInput {
  const scheme = body['scheme'];
  if (scheme !== 'socks5' && scheme !== 'http') throw bad('Выберите тип прокси: SOCKS5 или HTTP.');
  const udp = flag(body, 'udp');
  if (udp && scheme !== 'socks5') throw bad('UDP бывает только у SOCKS5-прокси.');
  const host = checkHost(trimProxyField(text(body, 'host', 'Адрес', 300, true)));
  const port = checkPort(portText(body['port']));
  const username = checkUsername(trimProxyField(text(body, 'username', 'Логин', CREDENTIAL_MAX_LENGTH * 3, false)));
  // Пароль без логина не имеет смысла: такой адрес не собрать, поэтому не молчим, а просим логин.
  const rawPassword = trimProxyField(text(body, 'password', 'Пароль', CREDENTIAL_MAX_LENGTH * 3, false));
  if (rawPassword && !username) throw bad('Пароль указан без логина. Заполните и логин.');
  const password = checkPassword(rawPassword);
  const parts: { scheme: ProxyScheme; host: string; port: number; username?: string; password?: string } = { scheme, host, port };
  if (username) parts.username = username;
  if (password) parts.password = password;
  return { proxyUrl: buildProxyUrl(parts), proxyUdp: udp };
}

/** Тело «Разложить строку прокси»: одна строка от продавца; ответ — поля окна. Ничего не проверяет по сети. */
export function parseProxyLineInput(raw: unknown): ProxyLineParts {
  const body = asBody(raw, ['line']);
  return splitProxyLine(text(body, 'line', 'Строка прокси', PROXY_LINE_MAX_LENGTH, true));
}

/** Тело «Проверить прокси» до создания профиля. */
export function parseProbeInput(raw: unknown): ProxyInput {
  return proxyFromBody(asBody(raw, PROXY_FIELDS));
}

/** Тело «Создать профиль». */
export function parseCreateInput(raw: unknown): CreateInput {
  const body = asBody(raw, [...PROXY_FIELDS, 'name', 'allowUnreachable', 'drive', 'memoryMb', 'cpus', 'image', 'keyboardLayouts']);
  const name = normalizeProfileName(text(body, 'name', 'Имя профиля', PROFILE_NAME_MAX_LENGTH * 3, true));
  // Только одна буква; путь от клиента не принимается ни в каком виде.
  const drive = body['drive'] === undefined ? undefined : parseDriveLetter(body['drive']);
  const hasMemory = body['memoryMb'] !== undefined;
  const hasCpus = body['cpus'] !== undefined;
  if (hasMemory !== hasCpus) throw bad('Память и ядра указываются вместе.');
  const resources = hasMemory ? { memoryMb: wholeNumber(body, 'memoryMb', 'Память'), cpus: wholeNumber(body, 'cpus', 'Ядра') } : undefined;
  const image = body['image'] === undefined ? undefined : imageIdFromBody(body['image']);
  const keyboardLayouts = body['keyboardLayouts'] === undefined ? undefined : normalizeKeyboardLayouts(body['keyboardLayouts']);
  return { ...proxyFromBody(body), name, allowUnreachable: flag(body, 'allowUnreachable'), ...(drive !== undefined ? { drive } : {}), ...(resources ? { resources } : {}), ...(image !== undefined ? { image } : {}), ...(keyboardLayouts !== undefined ? { keyboardLayouts } : {}) };
}

/** Имя образа из запроса: непустая строка ограниченной длины; что это за образ, решает каталог. */
function imageIdFromBody(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > IMAGE_ID_REQUEST_MAX_LENGTH) throw bad('Образ выбран неверно.');
  return value;
}

/** Тело действия над профилем: {id} и, где нужно, подтверждение. */
export function parseProfileAction(raw: unknown, needsConfirm: boolean): { id: string } {
  const body = asBody(raw, needsConfirm ? ['id', 'confirm'] : ['id']);
  const id = body['id'];
  if (typeof id !== 'string' || !isValidProfileId(id)) throw bad('Неверный номер профиля.');
  if (needsConfirm && body['confirm'] !== true) throw new ProfileError('not-confirmed', 'Нужно подтверждение действия.');
  return { id };
}

/** Тело «Подготовить шаблон»: путь к ISO (сам файл проверит подготовка шаблона), выбранные программы (id из каталога; нет — набор «Обычный») и вариант Windows (lite|original; нет — lite). */
export function parseTemplateInput(raw: unknown): { iso: string; apps?: string[]; variant: TemplateVariant } {
  const body = asBody(raw, ['iso', 'apps', 'variant']);
  return { iso: isoPathFromBody(body, true), ...templateChoiceFromBody(body) };
}

/** Путь к ISO из запроса. Сетевые пути (\\сервер\папка) не принимаем: Windows при обращении к ним отправляет сети данные для входа. */
function isoPathFromBody(body: Body, required: boolean): string {
  const iso = text(body, 'iso', 'Путь к ISO', ISO_PATH_MAX_LENGTH, required).trim();
  if (iso.startsWith('\\\\') || iso.startsWith('//')) throw bad('Сетевые пути не поддерживаются: скопируйте ISO на этот компьютер.');
  return iso;
}

/** Выбранные программы (id из каталога; нет — набор «Обычный») и вариант Windows. */
function templateChoiceFromBody(body: Body): { apps?: string[]; variant: TemplateVariant } {
  const variant = parseTemplateVariant(body['variant']);
  const apps = body['apps'];
  if (apps === undefined) return { variant };
  // Границы: массив строк не длиннее каталога; незнакомые id и «системные» отклоняет каталог (resolveAppSelection).
  if (!Array.isArray(apps) || apps.length > TEMPLATE_APPS.length) throw bad('Список программ выбран неверно.');
  const ids = resolveAppSelection(apps).filter((app) => !app.always).map((app) => app.id);
  return { apps: ids, variant };
}

/** Тело «Начать»: язык образа (код из таблицы), по желанию свой ISO, программы и вариант Windows. Адреса от окна не принимаются. */
export function parseBuildInput(raw: unknown): { language: string; iso?: string; apps?: string[]; variant: TemplateVariant } {
  const body = asBody(raw, ['language', 'iso', 'apps', 'variant']);
  const language = windowsLanguageById(body['language']).id;
  const iso = isoPathFromBody(body, false);
  return { language, ...(iso !== '' ? { iso } : {}), ...templateChoiceFromBody(body) };
}

/** Тело действия, которое нужно подтвердить явно: только {confirm: true}. */
export function parseConfirmInput(raw: unknown): void {
  const body = asBody(raw, ['confirm']);
  if (body['confirm'] !== true) throw new ProfileError('not-confirmed', 'Нужно подтверждение действия.');
}

/** Тело «Скачать образ с сайта Microsoft» и «Образ уже скачан?»: только код языка из таблицы; адреса от окна не принимаются. */
export function parseIsoLanguageInput(raw: unknown): { language: string } {
  const body = asBody(raw, ['language']);
  return { language: windowsLanguageById(body['language']).id };
}

/** Тело «Импортировать готовый Windows»: путь к .zip/.ova; сам файл проверит импорт. */
export function parseImageInput(raw: unknown): { path: string } {
  const body = asBody(raw, ['path']);
  const imagePath = text(body, 'path', 'Путь к файлу', IMAGE_PATH_MAX_LENGTH, true).trim();
  if (imagePath.startsWith('\\\\') || imagePath.startsWith('//')) throw bad('Сетевые пути не поддерживаются: скопируйте файл на этот компьютер.');
  return { path: imagePath };
}

/** Тело системного окна выбора файла или папки: язык окна Workbay (ru или en; нет — en). Больше ничего от окна не принимается. */
export function parsePickInput(raw: unknown): UiLang {
  const lang = asBody(raw, ['lang'])['lang'];
  if (lang === undefined) return 'en';
  if (lang !== 'ru' && lang !== 'en') throw bad('Язык окна — ru или en.');
  return lang;
}

/** Тело «Открыть ссылку: только имя из белого списка (telegram, github, windows10); адрес от окна не принимается. */
export function parseExternalLinkInput(raw: unknown): { url: string } {
  const body = asBody(raw, ['id']);
  const url = externalLinkUrl(body['id']);
  if (url === undefined) throw bad('Неизвестная ссылка.');
  return { url };
}

/** Действие без параметров (например, «Установить VirtualBox»): любые поля — отказ. */
export function parseEmptyInput(raw: unknown): void {
  asBody(raw, []);
}

/** Тело «Добавить образ»: путь к .ova/.zip и название; сам файл проверит ImageImporter. */
export function parseImageImportInput(raw: unknown): { path: string; title: string } {
  const body = asBody(raw, ['path', 'title']);
  const file = text(body, 'path', 'Путь к образу', IMAGE_PATH_MAX_LENGTH, true).trim();
  // Сетевые пути не принимаем (Windows отправляет сети данные для входа); опцией VBoxManage путь тоже быть не может.
  if (file.startsWith('\\\\') || file.startsWith('//')) throw bad('Сетевые пути не поддерживаются: скопируйте образ на этот компьютер.');
  if (file.startsWith('-') || !/\.(ova|zip)$/i.test(file)) throw bad('Нужен файл образа с расширением .ova или .zip.');
  return { path: file, title: text(body, 'title', 'Название образа', IMAGE_TITLE_MAX_LENGTH * 3, true) };
}

/** Тело «Передать файлы»: номер профиля и путь папки (сам путь проверяет SharedFilesDisc: локальная ли папка, размер, ссылки). */
export function parseFilesInput(raw: unknown): { id: string; folder: string } {
  const body = asBody(raw, ['id', 'folder']);
  const id = body['id'];
  if (typeof id !== 'string' || !isValidProfileId(id)) throw bad('Неверный номер профиля.');
  return { id, folder: text(body, 'folder', 'Папка', SHARED_FILES_PATH_MAX_LENGTH, true) };
}

function wholeNumber(body: Body, key: string, label: string): number {
  const value = body[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw bad(`Поле «${label}» должно быть целым числом.`);
  return value;
}

/** Тело «Применить» память и ядра: числа только целые; границы проверяет сервер по железу ПК. */
export function parseResourcesInput(raw: unknown): { id: string; memoryMb: number; cpus: number } {
  const body = asBody(raw, ['id', 'memoryMb', 'cpus']);
  const id = body['id'];
  if (typeof id !== 'string' || !isValidProfileId(id)) throw bad('Неверный номер профиля.');
  return { id, memoryMb: wholeNumber(body, 'memoryMb', 'Память'), cpus: wholeNumber(body, 'cpus', 'Ядра') };
}
