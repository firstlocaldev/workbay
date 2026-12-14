import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProfileError } from '../src/errors.ts';
import { isImageId, type ImageInfo } from '../src/image-catalog.ts';
import { ImageImporter } from '../src/image-import.ts';
import { makeZip } from './helpers/make-zip.ts';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-imp-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const OVA = Buffer.from('FAKE-OVA-CONTENT'.repeat(100));

interface Options {
  existing?: string[];
  failOn?: 'import' | 'snapshot';
  ostype?: string;
  maxBytes?: number;
  suffixes?: string[];
}

async function setup(options: Options = {}) {
  const home = await mkdtemp(path.join(root, 'h-'));
  const calls: string[] = [];
  const imported: Array<{ ova: string; ovaBytes: Buffer | null; name: string; folder: string }> = [];
  const registered: ImageInfo[] = [];
  const suffixes = [...(options.suffixes ?? ['abcd1234'])];
  const importer = new ImageImporter({
    home,
    vmsFolder: 'D:\\workbay\\vms',
    maxBytes: options.maxBytes ?? 1024 * 1024,
    randomSuffix: () => suffixes.shift() ?? 'zzzz9999',
    now: () => new Date('2026-12-14T10:00:00.000Z'),
    vbox: {
      listVmNames: async () => options.existing ?? [],
      importAppliance: async (ova: string, name: string, folder: string) => {
        calls.push(`import ${name}`);
        imported.push({ ova, ovaBytes: await readFile(ova).catch(() => null), name, folder });
        if (options.failOn === 'import') throw new ProfileError('vbox-failed', 'VirtualBox не выполнил команду.');
      },
      takeBaseSnapshot: async (name: string) => {
        calls.push(`snapshot ${name}`);
        if (options.failOn === 'snapshot') throw new ProfileError('vbox-failed', 'VirtualBox не выполнил команду.');
      },
      getVmInfo: async (name: string) => ({ name, state: 'stopped' as const, rawState: 'poweroff', settings: new Map([['ostype', options.ostype ?? 'Ubuntu_64']]) }),
      deleteImageVm: async (name: string) => { calls.push(`delete ${name}`); },
    },
    images: { register: async (entry: ImageInfo) => { registered.push(entry); } },
    progress: () => undefined,
  });
  return { importer, home, calls, imported, registered };
}

async function file(name: string, content: Buffer): Promise<string> {
  const dir = await mkdtemp(path.join(root, 'f-'));
  const full = path.join(dir, name);
  await writeFile(full, content);
  return full;
}

const rejected = async (promise: Promise<unknown>, code = '*') => {
  await assert.rejects(promise, (e: unknown) => e instanceof ProfileError && (code === '*' || e.code === code));
};

test('.ova: импорт с безопасным именем, снимок base, запись в каталог', async () => {
  const s = await setup();
  const ova = await file('Ubuntu.ova', OVA);
  const info = await s.importer.import(ova, '  Ubuntu 24  ');
  assert.equal(info.id, 'workbay-template-abcd1234');
  assert.equal(isImageId(info.id), true);
  assert.deepEqual(s.calls, ['import workbay-template-abcd1234', 'snapshot workbay-template-abcd1234']);
  assert.equal(s.imported[0]!.ova, ova);
  assert.equal(s.imported[0]!.folder, 'D:\\workbay\\vms');
  assert.deepEqual(s.registered, [{ id: 'workbay-template-abcd1234', title: 'Ubuntu 24', os: 'other', createdAt: '2026-12-14T10:00:00.000Z' }]);
});

test('ОС образа по ostype импортированной ВМ: Windows → windows', async () => {
  const s = await setup({ ostype: 'Windows 10 (64-bit)' });
  assert.equal((await s.importer.import(await file('w.ova', OVA), 'Win')).os, 'windows');
});

test('.zip: внутри один .ova — распаковывается во временную папку и убирается после импорта', async () => {
  const s = await setup();
  const zip = await file('pack.zip', makeZip([{ name: 'docs/readme.txt', data: Buffer.from('x') }, { name: 'Win.ova', data: OVA }]));
  await s.importer.import(zip, 'Из архива');
  const used = s.imported[0]!;
  assert.deepEqual(used.ovaBytes, OVA);
  assert.ok(used.ova.startsWith(path.join(s.home, 'image-import')), used.ova);
  assert.ok(used.ova.endsWith('image.ova'));
  assert.deepEqual(await readdir(path.join(s.home, 'image-import')), []);
});

test('.zip: сбой импорта — ВМ удаляется, записи нет, временное убрано', async () => {
  for (const failOn of ['import', 'snapshot'] as const) {
    const s = await setup({ failOn });
    const zip = await file('pack.zip', makeZip([{ name: 'a.ova', data: OVA }]));
    await rejected(s.importer.import(zip, 'X'));
    assert.deepEqual(s.registered, []);
    assert.ok(s.calls.includes('delete workbay-template-abcd1234'), failOn);
    assert.deepEqual(await readdir(path.join(s.home, 'image-import')).catch(() => []), []);
  }
});

test('.zip: плохой архив — отказ до VBoxManage, временное убрано', async () => {
  const s = await setup();
  const two = await file('two.zip', makeZip([{ name: 'a.ova', data: OVA }, { name: 'b.ova', data: OVA }]));
  await rejected(s.importer.import(two, 'X'));
  const slip = await file('slip.zip', makeZip([{ name: '../../x.ova', data: OVA }]));
  await rejected(s.importer.import(slip, 'X'));
  const garbage = await file('junk.zip', Buffer.from('not a zip'));
  await rejected(s.importer.import(garbage, 'X'));
  assert.deepEqual(s.calls, []);
  assert.deepEqual(await readdir(path.join(s.home, 'image-import')).catch(() => []), []);
});

test('.zip: слишком большой по лимиту — отказ, ничего не импортируется', async () => {
  const s = await setup({ maxBytes: 1000 });
  const zip = await file('big.zip', makeZip([{ name: 'a.ova', data: Buffer.alloc(5000, 1) }]));
  await rejected(s.importer.import(zip, 'X'));
  assert.deepEqual(s.calls, []);
});

test('имя занято — берётся другой суффикс', async () => {
  const s = await setup({ existing: ['workbay-template-abcd1234'], suffixes: ['abcd1234', 'wxyz5678'] });
  assert.equal((await s.importer.import(await file('a.ova', OVA), 'X')).id, 'workbay-template-wxyz5678');
});

test('плохой путь или название — отказ, VirtualBox не вызывается', async () => {
  const s = await setup();
  const good = await file('a.ova', OVA);
  const dir = path.dirname(good);
  await mkdir(path.join(dir, 'folder.ova'));
  const bads: unknown[] = [
    '', '   ', undefined, null, 5, {}, '-evil.ova', '--vsys.ova', '\\\\server\\share\\a.ova', '//server/share/a.ova', 'a.ova\u0000.txt',
    'relative\\a.ova', path.join(dir, 'a.exe'), path.join(dir, 'nofile.ova'), path.join(dir, 'folder.ova'), 'x'.repeat(2000) + '.ova', path.join(dir, 'a.ova.txt'),
  ];
  for (const bad of bads) await rejected(s.importer.import(bad as string, 'X'), '*');
  for (const title of ['', '   ', undefined, null, 7]) await rejected(s.importer.import(good, title as string), 'bad-title');
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.registered, []);
});
