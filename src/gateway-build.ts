import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { apkFileName, installedAfter, parseApkIndex, resolveApkClosure } from './apk-index.ts';
import {
  ALPINE_ISO_SHA256, GATEWAY_BASE_ISO_LABEL, GATEWAY_BASE_PACKAGE, SINGBOX_ARCHIVE_SHA256, GATEWAY_EXTRA_PACKAGES, GATEWAY_OVERLAY_NAME, GATEWAY_SEED_ISO_LABEL,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import { buildGatewayFiles, SINGBOX_BINARY_NAME } from './gateway.ts';
import {
  ALPINE_APK_REPO_URL, ALPINE_ISO_NAME, ALPINE_ISO_SHA256_URL, ALPINE_ISO_URL, SINGBOX_ASSET_NAME, SINGBOX_ASSET_URL,
  SINGBOX_RELEASE_API_URL, assertPinnedHash, downloadFile, downloadText, extractAssetDigest, parseSha256Sums, verifySha256File,
} from './gateway-image.ts';
import type { GatewayInput } from './gateway-input.ts';
import { systemTarPath, writeIso } from './iso.ts';
import { buildTarGz, type TarEntry } from './tar.ts';

const execFileAsync = promisify(execFile);
const APK_ARCH_DIR = 'apks/x86_64';
const APKINDEX_NAME = 'APKINDEX.tar.gz';

async function fetchVerified(url: string, path: string, expectedHash: string, kind: 'iso' | 'archive'): Promise<void> {
  if (existsSync(path)) {
    try {
      await verifySha256File(path, expectedHash);
      return;
    } catch {
      // Битый кэш — качаем заново.
    }
  }
  await downloadFile(url, path, kind);
  await verifySha256File(path, expectedHash);
}

/** Текст APKINDEX из APKINDEX.tar.gz (tar внутри gzip; нужен только файл «APKINDEX»). */
export function readApkIndexText(archive: Buffer): string {
  const tar = gunzipSync(archive);
  const BLOCK = 512;
  for (let offset = 0; offset + BLOCK <= tar.length;) {
    const name = tar.subarray(offset, offset + 100).toString('latin1').replace(/\0.*$/s, '');
    if (!name) break;
    const size = parseInt(tar.subarray(offset + 124, offset + 136).toString('latin1').replace(/\0.*$/s, '').trim() || '0', 8);
    if (name === 'APKINDEX') return tar.subarray(offset + BLOCK, offset + BLOCK + size).toString('utf8');
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  throw new ProfileError('bad-apk-index', 'В индексе пакетов Alpine нет файла APKINDEX.');
}

export interface GatewayBaseResult {
  alpineIso: string;
  baseIso: string;
}

/**
 * Общие образы шлюза (без секретов, один раз на ПК): Alpine virt ISO и ISO «база» —
 * пакеты из GATEWAY_EXTRA_PACKAGES с официальным подписанным индексом (apk сам проверит подписи) и sing-box.
 */
export async function buildGatewayBase(cacheDir: string, baseIsoPath: string): Promise<GatewayBaseResult> {
  mkdirSync(cacheDir, { recursive: true });
  const alpineIso = join(cacheDir, ALPINE_ISO_NAME);
  const isoHash = parseSha256Sums(await downloadText(ALPINE_ISO_SHA256_URL), ALPINE_ISO_NAME);
  assertPinnedHash(isoHash, ALPINE_ISO_SHA256);
  await fetchVerified(ALPINE_ISO_URL, alpineIso, isoHash, 'iso');

  const singBoxHash = extractAssetDigest(await downloadText(SINGBOX_RELEASE_API_URL), SINGBOX_ASSET_NAME);
  assertPinnedHash(singBoxHash, SINGBOX_ARCHIVE_SHA256);
  const singBoxArchive = join(cacheDir, SINGBOX_ASSET_NAME);
  await fetchVerified(SINGBOX_ASSET_URL, singBoxArchive, singBoxHash, 'archive');
  const unpacked = join(cacheDir, 'sing-box-bin');
  rmSync(unpacked, { recursive: true, force: true });
  mkdirSync(unpacked, { recursive: true });
  const tar = systemTarPath();
  await execFileAsync(tar, ['-xzf', singBoxArchive, '-C', unpacked, '--strip-components=1', `*/${SINGBOX_BINARY_NAME}`], { windowsHide: true });
  const singBox = readFileSync(join(unpacked, SINGBOX_BINARY_NAME));

  // Пакеты: индекс (подписан Alpine, проверяется apk при загрузке шлюза) + недостающие на ISO зависимости.
  // Без метки .boot_repository: иначе загрузчик Alpine возьмёт из полного индекса версии новее, чьих файлов нет на ISO.
  const indexPath = join(cacheDir, APKINDEX_NAME);
  await downloadFile(`${ALPINE_APK_REPO_URL}/${APKINDEX_NAME}`, indexPath, 'archive');
  const indexArchive = readFileSync(indexPath);
  const index = parseApkIndex(readApkIndexText(indexArchive));
  // Кладём ВСЁ замыкание зависимостей: что именно стоит в шлюзе, заранее точно не узнать, а лишнее apk не тронет.
  // Установленное с alpine-base влияет только на выбор поставщика («/bin/sh» — busybox, не bash).
  const needed = resolveApkClosure(index, GATEWAY_EXTRA_PACKAGES, new Set(), installedAfter(index, [GATEWAY_BASE_PACKAGE]));

  const entries: TarEntry[] = [
    { path: `${APK_ARCH_DIR}/${APKINDEX_NAME}`, mode: 0o644, content: indexArchive },
    { path: SINGBOX_BINARY_NAME, mode: 0o755, content: singBox },
  ];
  for (const pkg of needed) {
    const file = apkFileName(pkg);
    const local = join(cacheDir, file);
    if (!existsSync(local)) await downloadFile(`${ALPINE_APK_REPO_URL}/${file}`, local, 'archive');
    entries.push({ path: `${APK_ARCH_DIR}/${file}`, mode: 0o644, content: readFileSync(local) });
  }
  await writeIso(entries, baseIsoPath, GATEWAY_BASE_ISO_LABEL);
  return { alpineIso, baseIso: baseIsoPath };
}

/** ISO настроек профиля: только наложение Alpine (в нём пароль прокси). Хост удаляет его, как только шлюз загрузился. */
export async function buildGatewaySeed(input: GatewayInput, seedIsoPath: string): Promise<void> {
  const overlay = buildTarGz(
    buildGatewayFiles(input).map((f) =>
      f.symlink !== undefined ? { path: f.path, mode: f.mode, symlink: f.symlink } : { path: f.path, mode: f.mode, content: f.content ?? '' },
    ),
  );
  await writeIso([{ path: GATEWAY_OVERLAY_NAME, mode: 0o600, content: overlay }], seedIsoPath, GATEWAY_SEED_ISO_LABEL);
}
