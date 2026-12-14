import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NEARBY_IMAGES_MAX } from '../src/constants.ts';
import { findNearbyImages } from '../src/nearby-image.ts';

let dir: string;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'workbay-nearby-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const MIN = 100;

test('рядом с программой: берутся .ova и .zip крупнее порога, остальное — нет', async () => {
  await writeFile(path.join(dir, 'Windows.ova'), Buffer.alloc(MIN));
  await writeFile(path.join(dir, 'Windows-2.ZIP'), Buffer.alloc(MIN + 1));
  await writeFile(path.join(dir, 'small.zip'), Buffer.alloc(MIN - 1));
  await writeFile(path.join(dir, 'notes.txt'), Buffer.alloc(MIN * 2));
  await writeFile(path.join(dir, 'Workbay.exe'), Buffer.alloc(MIN * 2));
  await mkdir(path.join(dir, 'folder.zip'));
  assert.deepEqual(await findNearbyImages(dir, MIN), [path.join(dir, 'Windows-2.ZIP'), path.join(dir, 'Windows.ova')]);
});

test('рядом с программой: нет папки — пустой список; файлов больше предела — обрезается', async () => {
  assert.deepEqual(await findNearbyImages(path.join(dir, 'нет-такой-папки'), MIN), []);
  const many = await mkdtemp(path.join(os.tmpdir(), 'workbay-nearby-many-'));
  try {
    for (let i = 0; i < NEARBY_IMAGES_MAX + 5; i++) await writeFile(path.join(many, `img${String(i).padStart(2, '0')}.ova`), Buffer.alloc(MIN));
    assert.equal((await findNearbyImages(many, MIN)).length, NEARBY_IMAGES_MAX);
  } finally {
    await rm(many, { recursive: true, force: true });
  }
});
