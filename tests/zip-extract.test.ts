import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProfileError } from '../src/errors.ts';
import { extractSingleEntry } from '../src/zip-extract.ts';
import { makeZip, type ZipEntry } from './helpers/make-zip.ts';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-zip-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const MAX = 1024 * 1024;
const payload = Buffer.from('OVA-DATA-'.repeat(5000));

async function run(entries: ZipEntry[], options: { zip64?: boolean; maxBytes?: number; raw?: Buffer } = {}) {
  const dir = await mkdtemp(path.join(root, 't-'));
  const zip = path.join(dir, 'in.zip');
  await writeFile(zip, options.raw ?? makeZip(entries, options.zip64 ? { zip64: true } : {}));
  const dest = path.join(dir, 'out', 'image.ova');
  const promise = extractSingleEntry(zip, { extension: '.ova', destFile: dest, maxBytes: options.maxBytes ?? MAX });
  return { dir, dest, promise };
}

const rejects = async (promise: Promise<unknown>) => {
  await assert.rejects(promise, (error: unknown) => error instanceof ProfileError);
};

test('zip: одна запись .ova со сжатием извлекается как есть', async () => {
  const t = await run([{ name: 'readme.txt', data: Buffer.from('hi') }, { name: 'sub/Win10.OVA', data: payload }]);
  await t.promise;
  assert.deepEqual(await readFile(t.dest), payload);
});

test('zip: запись без сжатия (stored) и ZIP64', async () => {
  const stored = await run([{ name: 'a.ova', data: payload, method: 0 }]);
  await stored.promise;
  assert.deepEqual(await readFile(stored.dest), payload);
  const big = await run([{ name: 'a.ova', data: payload }], { zip64: true });
  await big.promise;
  assert.deepEqual(await readFile(big.dest), payload);
});

test('zip-slip: имя записи не влияет на место записи, файл только по destFile', async () => {
  const t = await run([{ name: '../../evil.ova', data: payload }]);
  await rejects(t.promise);
  assert.deepEqual(await readdir(t.dir), ['in.zip']);
  for (const bad of ['/etc/x.ova', 'C:\\x.ova', 'C:/x.ova', 'a/../../x.ova', '..\\x.ova']) {
    await rejects((await run([{ name: bad, data: payload }])).promise);
  }
});

test('zip: два .ova или ни одного — отказ', async () => {
  await rejects((await run([{ name: 'a.ova', data: payload }, { name: 'b.ova', data: payload }])).promise);
  await rejects((await run([{ name: 'a.txt', data: payload }])).promise);
  await rejects((await run([])).promise);
});

test('zip: лживый заявленный размер больше лимита — отказ до записи', async () => {
  const t = await run([{ name: 'a.ova', data: payload, declaredSize: MAX * 50 }]);
  await rejects(t.promise);
  await assert.rejects(stat(t.dest));
});

test('zip: бомба — заявлено мало, на деле больше лимита: обрыв и файл убран', async () => {
  const bomb = Buffer.alloc(MAX * 3, 7);
  const t = await run([{ name: 'a.ova', data: bomb, declaredSize: 100 }]);
  await rejects(t.promise);
  await assert.rejects(stat(t.dest));
});

test('zip: данные больше лимита по факту, заявлено честно — отказ', async () => {
  const t = await run([{ name: 'a.ova', data: Buffer.alloc(MAX * 2, 1) }]);
  await rejects(t.promise);
});

test('zip: неверный CRC, шифрование, мусор вместо архива — отказ', async () => {
  const crc = await run([{ name: 'a.ova', data: payload, crc: 123 }]);
  await rejects(crc.promise);
  await assert.rejects(stat(crc.dest));
  await rejects((await run([{ name: 'a.ova', data: payload, encrypted: true }])).promise);
  await rejects((await run([], { raw: Buffer.from('this is not a zip file at all') })).promise);
  await rejects((await run([], { raw: Buffer.alloc(0) })).promise);
  await rejects((await run([{ name: 'a.ova', data: payload }], { raw: makeZip([{ name: 'a.ova', data: payload }]).subarray(0, 60) })).promise);
});
