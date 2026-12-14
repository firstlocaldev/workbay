import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { apkFileName, installedAfter, parseApkIndex, resolveApkClosure, type ApkPackage } from '../src/apk-index.ts';
import { readApkIndexText } from '../src/gateway-build.ts';
import { ProfileError } from '../src/errors.ts';
import { buildTar } from '../src/tar.ts';

const INDEX = [
  'P:nftables\nV:1.1.7-r1\nD:so:libnftnl.so.11 so:libc.musl-x86_64.so.1 /bin/sh\np:cmd:nft=1.1.7-r1',
  'P:nftables-openrc\nV:1.1.7-r1\nD:openrc nftables\ni:nftables openrc',
  'P:libnftnl\nV:1.3.2-r0\nD:so:libc.musl-x86_64.so.1\np:so:libnftnl.so.11=11.0.0',
  'P:musl\nV:1.2.6-r7\np:so:libc.musl-x86_64.so.1=1',
  'P:busybox\nV:1.38.0-r9\np:/bin/sh',
  'P:bash\nV:5.3.9-r2\np:/bin/bash',
  'P:bash-binsh\nV:5.3.9-r2\nD:bash\np:/bin/sh',
  'P:openrc\nV:0.62-r0\nD:busybox',
  'P:alpine-base\nV:3.25.0-r0\nD:busybox openrc musl',
].join('\n\n') + '\n';

const names = (packages: ApkPackage[]): string[] => packages.map((p) => p.name).sort();

test('parseApkIndex: поля P, V, D, p, i разобраны', () => {
  const index = parseApkIndex(INDEX);
  assert.equal(index.size, 9);
  const nft = index.get('nftables')!;
  assert.equal(nft.version, '1.1.7-r1');
  assert.deepEqual(nft.depends, ['so:libnftnl.so.11', 'so:libc.musl-x86_64.so.1', '/bin/sh']);
  assert.deepEqual(nft.provides, ['cmd:nft=1.1.7-r1']);
  assert.deepEqual(index.get('nftables-openrc')!.installIf, ['nftables', 'openrc']);
});

test('parseApkIndex: пустой текст и блоки без имени или версии пропускаются', () => {
  assert.equal(parseApkIndex('').size, 0);
  assert.equal(parseApkIndex('P:solo\n\nV:1.0\n\nP:ok\nV:1\n').size, 1);
});

test('closure: зависимости идут по so: и provides', () => {
  const index = parseApkIndex(INDEX);
  const result = resolveApkClosure(index, ['nftables'], new Set(['busybox']));
  assert.ok(names(result).includes('libnftnl'));
  assert.ok(names(result).includes('musl'));
});

test('closure: «/bin/sh» берёт уже стоящего поставщика (busybox), а не bash-binsh', () => {
  const index = parseApkIndex(INDEX);
  const installed = installedAfter(index, ['alpine-base']);
  assert.ok(installed.has('busybox'));
  const result = names(resolveApkClosure(index, ['nftables'], new Set(), installed));
  assert.ok(!result.includes('bash-binsh') && !result.includes('bash'), result.join(','));
  assert.ok(result.includes('busybox'));
});

test('closure: уже установленное не дублируется', () => {
  const index = parseApkIndex(INDEX);
  const result = names(resolveApkClosure(index, ['nftables'], new Set(['musl', 'busybox'])));
  assert.deepEqual(result, ['libnftnl', 'nftables']);
});

test('closure: install_if срабатывает, когда все условия выполнены (до неподвижной точки)', () => {
  const index = parseApkIndex(INDEX);
  // openrc стоит, nftables ставим -> nftables-openrc подтягивается сам.
  assert.ok(names(resolveApkClosure(index, ['nftables'], new Set(['openrc', 'busybox', 'musl']))).includes('nftables-openrc'));
  // openrc нет в системе -> install_if не выполнен.
  const bare = parseApkIndex('P:a\nV:1\n\nP:a-extra\nV:1\nD:a\ni:a b\n\nP:b\nV:1\n');
  assert.deepEqual(names(resolveApkClosure(bare, ['a'], new Set())), ['a']);
  // Оба условия (a и b) выполнены -> a-extra ставится.
  assert.deepEqual(names(resolveApkClosure(bare, ['a', 'b'], new Set())), ['a', 'a-extra', 'b']);
});

test('closure: install_if второго порядка (пакет, включённый другим install_if)', () => {
  const index = parseApkIndex('P:a\nV:1\n\nP:a-doc\nV:1\ni:a\n\nP:a-doc-extra\nV:1\ni:a-doc\n');
  assert.deepEqual(names(resolveApkClosure(index, ['a'], new Set())), ['a', 'a-doc', 'a-doc-extra']);
});

test('closure: неизвестный пакет и неразрешимая зависимость — ошибка', () => {
  const index = parseApkIndex(INDEX);
  assert.throws(() => resolveApkClosure(index, ['no-such-package'], new Set()), (e: unknown) => e instanceof ProfileError && e.code === 'apk-missing');
  const broken = parseApkIndex('P:x\nV:1\nD:so:missing.so.1\n');
  assert.throws(() => resolveApkClosure(broken, ['x'], new Set()), /so:missing\.so\.1/);
});

test('closure: циклические зависимости не зацикливают', () => {
  const index = parseApkIndex('P:a\nV:1\nD:b\n\nP:b\nV:1\nD:a\n');
  assert.deepEqual(names(resolveApkClosure(index, ['a'], new Set())), ['a', 'b']);
});

test('closure: конфликты (!пакет) игнорируются как зависимости', () => {
  const index = parseApkIndex('P:a\nV:1\nD:!b\n\nP:b\nV:1\n');
  assert.deepEqual(names(resolveApkClosure(index, ['a'], new Set())), ['a']);
});

test('apkFileName: имя-версия.apk; пути и мусор из индекса отвергаются', () => {
  assert.equal(apkFileName({ name: 'nftables', version: '1.1.7-r1', depends: [], provides: [], installIf: [] }), 'nftables-1.1.7-r1.apk');
  for (const [name, version] of [['../evil', '1'], ['ok', '../1'], ['a/b', '1'], ['ok', '1/2'], ['a\\b', '1'], ['', '1'], ['ok', ''], ['-x', '1'], ['a b', '1']] as const) {
    assert.throws(() => apkFileName({ name, version, depends: [], provides: [], installIf: [] }), ProfileError, `${name}|${version}`);
  }
});

test('readApkIndexText: достаёт файл APKINDEX из tar.gz; без него — ошибка', () => {
  const good = gzipSync(buildTar([{ path: 'DESCRIPTION', mode: 0o644, content: Buffer.from('x') }, { path: 'APKINDEX', mode: 0o644, content: Buffer.from(INDEX) }]));
  assert.equal(readApkIndexText(good), INDEX);
  const bad = gzipSync(buildTar([{ path: 'DESCRIPTION', mode: 0o644, content: Buffer.from('x') }]));
  assert.throws(() => readApkIndexText(bad), ProfileError);
});
