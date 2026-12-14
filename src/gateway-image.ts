import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ALPINE_BRANCH, ALPINE_VERSION, SINGBOX_VERSION, VBOX_DOWNLOAD_HOST } from './constants.ts';
import { ProfileError } from './errors.ts';

/** Все адреса зашиты в код: пользовательского ввода в скачивании нет. */
export const ALPINE_ISO_NAME = `alpine-virt-${ALPINE_VERSION}-x86_64.iso`;
export const ALPINE_ISO_URL = `https://dl-cdn.alpinelinux.org/alpine/${ALPINE_BRANCH}/releases/x86_64/${ALPINE_ISO_NAME}`;
export const ALPINE_ISO_SHA256_URL = `${ALPINE_ISO_URL}.sha256`;
export const ALPINE_APK_REPO_URL = `https://dl-cdn.alpinelinux.org/alpine/${ALPINE_BRANCH}/main/x86_64`;
export const SINGBOX_TAG = `v${SINGBOX_VERSION}`;
/** Alpine на musl: обычная сборка sing-box — glibc (нет /lib64/ld-linux), в шлюзе не запускается («not found»). Нужна -musl. */
export const SINGBOX_ASSET_NAME = `sing-box-${SINGBOX_VERSION}-linux-amd64-musl.tar.gz`;
export const SINGBOX_ASSET_URL = `https://github.com/SagerNet/sing-box/releases/download/${SINGBOX_TAG}/${SINGBOX_ASSET_NAME}`;
export const SINGBOX_RELEASE_API_URL = `https://api.github.com/repos/SagerNet/sing-box/releases/tags/${SINGBOX_TAG}`;

const ALLOWED_HOSTS = new Set([
  'dl-cdn.alpinelinux.org',
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  VBOX_DOWNLOAD_HOST,
  'aka.ms',
  'download.visualstudio.microsoft.com',
  'download.microsoft.com',
]);
const MAX_REDIRECTS = 5;
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_ISO_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_INSTALLER_BYTES = 400 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/i;

export function isAllowedDownloadUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && ALLOWED_HOSTS.has(url.hostname);
}

/** Строки вида «<sha256>  <имя>» (формат sha256sum). */
export function parseSha256Sums(text: string, fileName: string): string {
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]+)\s+\*?(.+?)\s*$/.exec(line);
    if (m && m[2] === fileName) {
      if (!SHA256_HEX.test(m[1] as string)) break;
      return (m[1] as string).toLowerCase();
    }
  }
  throw new ProfileError('no-checksum', `В файле контрольных сумм нет корректной записи для ${fileName}.`);
}

/** Хэш ассета из ответа GitHub API (поле digest вида «sha256:…»). */
export function extractAssetDigest(json: string, assetName: string): string {
  let data: { assets?: { name?: string; digest?: string }[] };
  try {
    data = JSON.parse(json);
  } catch {
    throw new ProfileError('no-checksum', 'Ответ GitHub не разобран: контрольную сумму sing-box получить нельзя.');
  }
  const digest = data.assets?.find((a) => a.name === assetName)?.digest ?? '';
  const m = /^sha256:([0-9a-f]{64})$/i.exec(digest);
  if (!m) throw new ProfileError('no-checksum', `У ${assetName} нет sha256 в релизе GitHub.`);
  return (m[1] as string).toLowerCase();
}

/** Хэш с сервера должен совпасть с зашитым в код: иначе сервер (или канал) подменил файл. */
export function assertPinnedHash(fromServer: string, pinned: string): void {
  if (fromServer.toLowerCase() !== pinned.toLowerCase()) {
    throw new ProfileError('hash-mismatch', 'Контрольная сумма на сервере не совпала с зашитой в программу: файл не используем.');
  }
}

export async function verifySha256File(path: string, expected: string): Promise<void> {
  if (!SHA256_HEX.test(expected)) throw new ProfileError('no-checksum', 'Контрольная сумма задана неверно.');
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  if (hash.digest('hex') !== expected.toLowerCase()) {
    throw new ProfileError('hash-mismatch', 'Контрольная сумма скачанного файла не совпала: файл не используем.');
  }
}

async function open(url: string): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedDownloadUrl(current)) throw new ProfileError('bad-url', 'Адрес скачивания не из списка официальных источников.');
    // Нет сети — fetch бросает TypeError без понятного текста: говорим человеку, что делать.
    const response = await fetch(current, { redirect: 'manual', headers: { 'user-agent': 'curl/8.5.0' } }).catch(() => {
      throw new ProfileError('download-failed', 'Нет связи с сервером скачивания. Проверьте подключение к интернету и повторите.');
    });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok || !response.body) throw new ProfileError('download-failed', 'Не удалось скачать файл.');
    return response;
  }
  throw new ProfileError('download-failed', 'Слишком много перенаправлений при скачивании.');
}

export async function downloadText(url: string): Promise<string> {
  const response = await open(url);
  const text = await response.text();
  if (text.length > MAX_TEXT_BYTES) throw new ProfileError('download-failed', 'Ответ слишком большой.');
  return text;
}

const DOWNLOAD_LIMITS = { iso: MAX_ISO_BYTES, archive: MAX_ARCHIVE_BYTES, installer: MAX_INSTALLER_BYTES } as const;

export async function downloadFile(url: string, destination: string, kind: keyof typeof DOWNLOAD_LIMITS): Promise<void> {
  const response = await open(url);
  const limit = DOWNLOAD_LIMITS[kind];
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > limit) throw new ProfileError('download-failed', 'Файл больше допустимого размера.');
  let received = 0;
  const source = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
  source.on('data', (chunk: Buffer) => {
    received += chunk.length;
    if (received > limit) source.destroy(new ProfileError('download-failed', 'Файл больше допустимого размера.'));
  });
  try {
    await pipeline(source, createWriteStream(destination));
  } catch (error) {
    if (error instanceof ProfileError) throw error;
    throw new ProfileError('download-failed', 'Скачивание прервалось. Проверьте подключение к интернету и свободное место на диске, затем повторите.');
  }
}
