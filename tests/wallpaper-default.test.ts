import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_WALLPAPER_ASSET } from '../src/constants.ts';
import { readBundledWallpaper } from '../src/runtime.ts';
import { loadWallpaper } from '../src/wallpaper.ts';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

async function withHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workbay-wall-'));
  try {
    await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test('обои: нет своего файла — берутся обои программы; нет и их — стандартные Windows (undefined)', async () => {
  await withHome(async (home) => {
    assert.deepEqual(await loadWallpaper(home, async () => Buffer.from('bundled')), { isoName: 'wallpaper.jpg', content: Buffer.from('bundled') });
    assert.equal(await loadWallpaper(home, async () => undefined), undefined);
    assert.equal(await loadWallpaper(home), undefined);
  });
});

test('обои: свой wallpaper.jpg из папки данных важнее обоев программы', async () => {
  await withHome(async (home) => {
    await writeFile(path.join(home, 'wallpaper.jpg'), JPEG);
    const loaded = await loadWallpaper(home, async () => Buffer.from('bundled'));
    assert.equal(loaded?.isoName, 'wallpaper.jpg');
    assert.deepEqual(loaded?.content, JPEG);
  });
});

test('обои: подделка вместо картинки в папке данных отвергается, обои программы её не заменяют молча', async () => {
  await withHome(async (home) => {
    await writeFile(path.join(home, 'wallpaper.jpg'), 'not an image');
    await assert.rejects(loadWallpaper(home, async () => Buffer.from('bundled')), (e: unknown) => (e as { code?: string }).code === 'bad-wallpaper');
  });
});

test('обои «река» лежат в программе: настоящий JPEG разумного размера', async () => {
  const bundled = await readBundledWallpaper();
  assert.ok(bundled, DEFAULT_WALLPAPER_ASSET);
  assert.deepEqual([...bundled.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.ok(bundled.length > 10_000 && bundled.length < 20 * 1024 * 1024);
});
