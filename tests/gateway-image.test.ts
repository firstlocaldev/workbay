import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ProfileError } from '../src/errors.ts';
import {
  ALPINE_ISO_URL, ALPINE_ISO_SHA256_URL, SINGBOX_RELEASE_API_URL, SINGBOX_ASSET_NAME, SINGBOX_ASSET_URL,
  parseSha256Sums, extractAssetDigest, verifySha256File, isAllowedDownloadUrl,
} from '../src/gateway-image.ts';

const HASH = 'a'.repeat(64);

test('источники скачивания — только официальные https-хосты', () => {
  for (const url of [ALPINE_ISO_URL, ALPINE_ISO_SHA256_URL, SINGBOX_RELEASE_API_URL, SINGBOX_ASSET_URL]) {
    assert.ok(isAllowedDownloadUrl(url), url);
    assert.ok(url.startsWith('https://'));
  }
  assert.ok(ALPINE_ISO_URL.includes('alpine-virt-') && ALPINE_ISO_URL.endsWith('-x86_64.iso'));
  assert.ok(SINGBOX_ASSET_URL.startsWith('https://github.com/SagerNet/sing-box/releases/download/v'));
  assert.ok(SINGBOX_ASSET_URL.endsWith(SINGBOX_ASSET_NAME));
  // Шлюз на Alpine (musl): glibc-сборка не запустится.
  assert.match(SINGBOX_ASSET_NAME, /-linux-amd64-musl\.tar\.gz$/);
});

test('чужие и небезопасные адреса запрещены', () => {
  for (const url of ['http://dl-cdn.alpinelinux.org/x.iso', 'https://evil.example.com/x', 'https://dl-cdn.alpinelinux.org.evil.com/x',
    'file:///c:/x', 'https://user@dl-cdn.alpinelinux.org/x', 'ftp://github.com/x', 'не адрес']) {
    assert.equal(isAllowedDownloadUrl(url), false, url);
  }
});

test('parseSha256Sums: берёт хэш нужного файла', () => {
  const text = `${HASH}  other.iso\n${'b'.repeat(64)}  alpine-virt.iso\n`;
  assert.equal(parseSha256Sums(text, 'alpine-virt.iso'), 'b'.repeat(64));
  assert.equal(parseSha256Sums(`${'C'.repeat(64)} *alpine-virt.iso`, 'alpine-virt.iso'), 'c'.repeat(64));
});

test('parseSha256Sums: нет файла или кривой хэш — отказ', () => {
  assert.throws(() => parseSha256Sums(`${HASH}  other.iso`, 'alpine-virt.iso'), ProfileError);
  assert.throws(() => parseSha256Sums('zzz  alpine-virt.iso', 'alpine-virt.iso'), ProfileError);
});

test('extractAssetDigest: sha256 из ответа GitHub API', () => {
  const json = JSON.stringify({ assets: [{ name: 'a.zip', digest: `sha256:${'d'.repeat(64)}` }, { name: 'b.tar.gz', digest: `sha256:${HASH}` }] });
  assert.equal(extractAssetDigest(json, 'b.tar.gz'), HASH);
  assert.throws(() => extractAssetDigest(json, 'missing.tar.gz'), ProfileError);
  assert.throws(() => extractAssetDigest('{"assets":[{"name":"x","digest":"md5:1"}]}', 'x'), ProfileError);
  assert.throws(() => extractAssetDigest('не json', 'x'), ProfileError);
});

test('verifySha256File: совпало / не совпало', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'workbay-img-'));
  try {
    const file = join(dir, 'f.bin');
    writeFileSync(file, 'content');
    const good = createHash('sha256').update('content').digest('hex');
    await verifySha256File(file, good);
    await verifySha256File(file, good.toUpperCase());
    await assert.rejects(() => verifySha256File(file, HASH), (e: unknown) => e instanceof ProfileError && e.code === 'hash-mismatch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
