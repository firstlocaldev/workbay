import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ImageCatalog, cleanImageTitle, isImageId } from '../src/image-catalog.ts';
import { ProfileError } from '../src/errors.ts';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-cat-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

function makeCatalog(vms: string[], ostypes: Record<string, string> = {}) {
  return mkdtemp(path.join(root, 'h-')).then((home) => {
    const catalog = new ImageCatalog({
      home,
      vbox: {
        listVmNames: async () => vms,
        getVmInfo: async (name: string) => {
          const ostype = ostypes[name];
          if (ostype === undefined) throw new ProfileError('vbox-failed', 'нет');
          return { name, state: 'stopped' as const, rawState: 'poweroff', settings: new Map([['ostype', ostype]]) };
        },
      },
    });
    return { catalog, home, file: path.join(home, 'images.json') };
  });
}

test('имя образа: только workbay-template и workbay-template-<a-z0-9->', () => {
  for (const ok of ['workbay-template', 'workbay-template-a1', 'workbay-template-ubuntu-22-04']) assert.equal(isImageId(ok), true, ok);
  const bad = ['', 'Windows-Boss', 'workbay-abc1234567', 'workbay-gw-abc', 'workbay-template-', 'workbay-template-A1', 'workbay-template--x', 'workbay-template-a b',
    'workbay-template-../x', '--workbay-template', 'workbay-template\n', 'workbay-template-' + 'a'.repeat(41), 'workbay-template.old', 'workbay-templatefoo'];
  for (const name of bad) assert.equal(isImageId(name), false, JSON.stringify(name));
  for (const notString of [undefined, null, 5, {}, ['workbay-template']]) assert.equal(isImageId(notString), false);
});

test('каталог: в список попадают только безопасные имена; чужие ВМ и профили — нет', async () => {
  const { catalog } = await makeCatalog(
    ['my-vm', 'workbay-template', 'workbay-abc1234567', 'workbay-gw-abc', 'workbay-template-lin1', 'workbay-template-Bad', '--evil'],
    { 'workbay-template': 'Windows 10 (64-bit)', 'workbay-template-lin1': 'Ubuntu_64' },
  );
  const ids = (await catalog.list()).map((i) => i.id).sort();
  assert.deepEqual(ids, ['workbay-template', 'workbay-template-lin1']);
});

test('нет записи: Windows называется «Windows (импортирован)» (EN — imported), другая ОС — именем ВМ; ОС по ostype VirtualBox; не ответила — windows', async () => {
  const { catalog } = await makeCatalog(['workbay-template', 'workbay-template-lin1', 'workbay-template-x'], {
    'workbay-template': 'Windows 10 (64-bit)', 'workbay-template-lin1': 'Ubuntu_64',
  });
  const byId = Object.fromEntries((await catalog.list()).map((i) => [i.id, i]));
  assert.equal(byId['workbay-template']!.title, 'Windows (импортирован)');
  assert.equal(byId['workbay-template']!.titleEn, 'Windows (imported)');
  assert.equal(byId['workbay-template-lin1']!.title, 'workbay-template-lin1');
  assert.equal(byId['workbay-template-lin1']!.titleEn, undefined);
  assert.equal(byId['workbay-template']!.os, 'windows');
  assert.equal(byId['workbay-template-lin1']!.os, 'other');
  assert.equal(byId['workbay-template-x']!.os, 'windows');
});

test('register + list: метаданные из images.json, новый образ первый', async () => {
  const { catalog, file } = await makeCatalog(['workbay-template', 'workbay-template-a1', 'workbay-template-b2']);
  await catalog.register({ id: 'workbay-template-a1', title: 'Старый', os: 'other', createdAt: '2026-12-01T00:00:00.000Z' });
  await catalog.register({ id: 'workbay-template-b2', title: 'Новый', os: 'windows', createdAt: '2026-12-10T00:00:00.000Z' });
  const list = await catalog.list();
  assert.deepEqual(list.map((i) => i.id), ['workbay-template-b2', 'workbay-template-a1', 'workbay-template']);
  assert.equal(list[0]!.title, 'Новый');
  assert.equal(list[1]!.os, 'other');
  const saved = JSON.parse(await readFile(file, 'utf8')) as { version: number; images: Record<string, unknown> };
  assert.equal(saved.version, 1);
  assert.deepEqual(Object.keys(saved.images).sort(), ['workbay-template-a1', 'workbay-template-b2']);
});

test('get: только id из каталога, остальное — bad-image', async () => {
  const { catalog } = await makeCatalog(['workbay-template', 'workbay-abc1234567']);
  assert.equal((await catalog.get('workbay-template')).id, 'workbay-template');
  for (const bad of ['workbay-abc1234567', 'Windows-Boss', '../x', '--x', '', 5, null, undefined, 'workbay-template-nope']) {
    await assert.rejects(catalog.get(bad), (e: unknown) => e instanceof ProfileError && e.code === 'bad-image', JSON.stringify(bad));
  }
});

test('register отвергает небезопасный id и мусорные поля', async () => {
  const { catalog, file } = await makeCatalog([]);
  await assert.rejects(catalog.register({ id: 'evil; rm', title: 't', os: 'windows', createdAt: '' }), (e: unknown) => e instanceof ProfileError);
  await assert.rejects(readFile(file));
});

test('битый, пустой, огромный и подложенный images.json не роняют каталог', async () => {
  const cases: Array<string | Buffer> = [
    '{not json', '', '[]', 'null', '"x"', '{"version":2,"images":{}}', '{"version":1}', '{"version":1,"images":[]}',
    '{"version":1,"images":{"workbay-template":{"title":5,"os":"mac","createdAt":{}}}}',
    '{"version":1,"images":{"../x":{"title":"a","os":"windows","createdAt":""}}}',
    Buffer.alloc(3 * 1024 * 1024, 0x7b),
  ];
  for (const content of cases) {
    const { catalog, file } = await makeCatalog(['workbay-template'], { 'workbay-template': 'Windows 10 (64-bit)' });
    await writeFile(file, content);
    const list = await catalog.list();
    assert.equal(list.length, 1);
    assert.equal(list[0]!.title, 'Windows (импортирован)');
    assert.equal(list[0]!.os, 'windows');
    await catalog.register({ id: 'workbay-template', title: 'Чинится', os: 'windows', createdAt: '2026-12-14T00:00:00.000Z' });
    assert.equal((await catalog.list())[0]!.title, 'Чинится');
  }
});

test('название из файла и от человека чистится: управляющие знаки, длина', async () => {
  assert.equal(cleanImageTitle('  Win\u0000\n10  '), 'Win  10');
  assert.equal(cleanImageTitle('x'.repeat(200)).length, 60);
  assert.throws(() => cleanImageTitle('   '), (e: unknown) => e instanceof ProfileError && e.code === 'bad-title');
  assert.throws(() => cleanImageTitle(42 as unknown as string), (e: unknown) => e instanceof ProfileError);
  const { catalog, file } = await makeCatalog(['workbay-template']);
  await writeFile(file, JSON.stringify({ version: 1, images: { 'workbay-template': { title: 'a\u0007b'.repeat(80), os: 'windows', createdAt: '2026-12-01T00:00:00.000Z', extra: 'x' } } }));
  const [image] = await catalog.list();
  assert.ok(image!.title.length <= 60);
  assert.ok(!/[\u0000-\u001f]/.test(image!.title));
  assert.deepEqual(Object.keys(image!).sort(), ['createdAt', 'id', 'os', 'title']);
});
