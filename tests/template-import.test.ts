import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TEMPLATE_VM_NAME } from '../src/constants.ts';
import { ProfileError } from '../src/errors.ts';
import { systemTarPath } from '../src/iso.ts';
import { TemplateImporter, assertSafeArchiveNames, checkedReadyImage, systemArchiveTool, type ArchiveTool } from '../src/template-import.ts';
import { importTemplateArgs, importedTemplateSettingsArgs } from '../src/vbox-commands.ts';
import { VBoxOrchestrator } from '../src/vbox.ts';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-import-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const exists = (file: string) => access(file).then(() => true, () => false);
const failsWith = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof ProfileError && error.code === code, code);

async function fileOf(name: string, content = 'x'): Promise<string> {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

// ---- проверка пути ----

test('путь образа: .ova и .zip принимаются, расширение любого регистра', async () => {
  assert.deepEqual(await checkedReadyImage(await fileOf('ok1.ova'), 1), { file: path.resolve(root, 'ok1.ova'), kind: 'ova' });
  assert.equal((await checkedReadyImage(await fileOf('ok2.ZIP'), 1)).kind, 'zip');
});

test('путь образа: пустой, опция, сетевой, не тот тип, нет файла, папка, слишком мал — отказ', async () => {
  const small = await fileOf('small.zip', 'abc');
  await mkdir(path.join(root, 'dir.zip'), { recursive: true });
  for (const bad of ['', '   ', '-x.zip', '--help.ova', '\\\\server\\share\\a.zip', '//server/share/a.zip', 'C:\\a\\b.exe', 'C:\\a\\b.iso', path.join(root, 'nope.zip'), path.join(root, 'dir.zip'), 'a\u0000.zip']) {
    await failsWith(checkedReadyImage(bad, 1), 'bad-image');
  }
  await failsWith(checkedReadyImage(small), 'bad-image');
  await failsWith(checkedReadyImage(`${'a'.repeat(1100)}.zip`, 1), 'bad-image');
});

test('имена внутри zip: «..», абсолютные пути, диски и пустой архив отвергаются', () => {
  assertSafeArchiveNames(['readme.txt', 'win/win.ova']);
  for (const bad of [['..\\evil.ova'], ['a/../../evil.ova'], ['/abs/evil.ova'], ['C:\\evil.ova'], ['c:evil.ova'], ['\\\\srv\\x.ova'], []]) {
    assert.throws(() => assertSafeArchiveNames(bad), (error: unknown) => error instanceof ProfileError && error.code === 'bad-archive', JSON.stringify(bad));
  }
  assert.throws(() => assertSafeArchiveNames(Array.from({ length: 201 }, (_, i) => `f${i}.txt`)), ProfileError);
});

// ---- команды VBoxManage ----

test('команда импорта: массив аргументов; имя ВМ и папку задаёт Workbay', () => {
  const args = importTemplateArgs('D:\\img\\win.ova', 'D:\\Workbay\\vms');
  assert.deepEqual(args, ['import', 'D:\\img\\win.ova', '--vsys', '0', '--vmname', TEMPLATE_VM_NAME, '--basefolder', 'D:\\Workbay\\vms']);
  assert.deepEqual(importedTemplateSettingsArgs(), ['modifyvm', TEMPLATE_VM_NAME, '--paravirt-provider', 'none', '--rtc-use-utc', 'on']);
});

test('команда импорта: относительный путь, опция, не .ova, управляющие символы — отказ до вызова', () => {
  for (const bad of ['win.ova', '-x.ova', 'D:\\img\\win.zip', 'D:\\img\\win.ova\n--evil', '\\\\srv\\x\\win.exe']) {
    assert.throws(() => importTemplateArgs(bad, 'D:\\vms'), (error: unknown) => error instanceof ProfileError && error.code === 'bad-value', bad);
  }
  assert.throws(() => importTemplateArgs('D:\\img\\win.ova', '-evil'), ProfileError);
});

test('оркестратор: импорт = import + настройки шаблона; плохой путь не доходит до VBoxManage', async () => {
  const calls: string[][] = [];
  const runner = { run: async (args: readonly string[]) => { calls.push([...args]); return ''; } };
  const vbox = new VBoxOrchestrator(runner, { vboxManagePath: 'x', version: '7.2.22', warnings: [] });
  await vbox.importTemplateVm('D:\\img\\win.ova', 'D:\\Workbay\\vms');
  assert.deepEqual(calls, [importTemplateArgs('D:\\img\\win.ova', 'D:\\Workbay\\vms'), importedTemplateSettingsArgs()]);
  await assert.rejects(vbox.importTemplateVm('win.ova', 'D:\\Workbay\\vms'), ProfileError);
  assert.equal(calls.length, 2, 'плохой путь не дошёл до VBoxManage');
});

// ---- импортёр ----

interface Fake {
  importer: TemplateImporter;
  calls: string[];
  vms: string[];
  archive: { listed: string[]; extracted: number };
}

function fake(options: { names?: string[]; failImport?: boolean; noVm?: boolean; existing?: boolean; archive?: ArchiveTool } = {}): Fake {
  const calls: string[] = [];
  const vms: string[] = options.existing ? [TEMPLATE_VM_NAME] : [];
  const archive = { listed: [] as string[], extracted: 0 };
  const names = options.names ?? ['win/Workbay.ova'];
  const tool: ArchiveTool = options.archive ?? {
    list: async () => {
      archive.listed = names;
      return names;
    },
    extractAll: async (_zip, destination) => {
      archive.extracted++;
      for (const name of names) {
        await mkdir(path.dirname(path.join(destination, name)), { recursive: true });
        await writeFile(path.join(destination, name), 'ova');
      }
    },
  };
  const importer = new TemplateImporter({
    vbox: {
      listVmNames: async () => [...vms],
      importTemplateVm: async (ova, folder) => {
        calls.push(`import ${path.basename(ova)} ${folder}`);
        if (options.failImport) throw new ProfileError('vbox-failed', 'VirtualBox не выполнил команду «import».');
        if (!options.noVm) vms.push(TEMPLATE_VM_NAME);
      },
      finalizeTemplate: async () => { calls.push('finalize'); },
      deleteTemplateVm: async () => {
        calls.push('delete');
        vms.splice(0, vms.length);
      },
    },
    home: path.join(root, `home-${Math.random().toString(36).slice(2)}`),
    vmsFolder: 'D:\\Workbay\\vms',
    archive: tool,
    minBytes: 1,
  });
  return { importer, calls, vms, archive };
}

test('импорт .ova: import → ВМ появилась → финализация (снимок base)', async () => {
  const f = fake();
  await f.importer.import(await fileOf('a.ova'));
  assert.deepEqual(f.calls, ['import a.ova D:\\Workbay\\vms', 'finalize']);
});

test('импорт .zip: единственный .ova распаковывается, импортируется; временная папка удалена', async () => {
  const f = fake();
  const home = (f.importer as unknown as { deps: { home: string } }).deps.home;
  await f.importer.import(await fileOf('b.zip'));
  assert.deepEqual(f.calls, ['import Workbay.ova D:\\Workbay\\vms', 'finalize']);
  assert.equal(f.archive.extracted, 1);
  assert.equal(await exists(path.join(home, 'template-import')), false);
});

test('импорт .zip: два .ova, ни одного, небезопасные имена — отказ, ничего не распаковано и не импортировано', async () => {
  for (const names of [['a.ova', 'b.ova'], ['readme.txt'], ['..\\evil.ova'], ['/abs/x.ova']]) {
    const f = fake({ names });
    await assert.rejects(f.importer.import(await fileOf('c.zip')), ProfileError, JSON.stringify(names));
    assert.equal(f.archive.extracted, 0, JSON.stringify(names));
    assert.deepEqual(f.calls, []);
  }
});

test('импорт: шаблон уже есть — отказ до распаковки и импорта', async () => {
  const f = fake({ existing: true });
  await failsWith(f.importer.import(await fileOf('d.zip')), 'template-exists');
  assert.deepEqual(f.calls, []);
  assert.equal(f.archive.listed.length, 0);
});

test('импорт: сбой VirtualBox — недоделанный шаблон снимается, временная папка удалена, ошибка наружу', async () => {
  const f = fake({ failImport: true });
  await failsWith(f.importer.import(await fileOf('e.zip')), 'vbox-failed');
  assert.equal(f.calls.includes('finalize'), false);
  assert.deepEqual(f.vms, []);
});

test('импорт: VirtualBox ответил, но ВМ нет — понятная ошибка и без финализации', async () => {
  const f = fake({ noVm: true });
  await failsWith(f.importer.import(await fileOf('f.ova')), 'import-failed');
  assert.equal(f.calls.includes('finalize'), false);
});

test('импорт: распаковка не получилась (zip повреждён) — ошибка и временная папка удалена', async () => {
  const f = fake({
    archive: { list: async () => ['a.ova'], extractAll: async () => { throw new ProfileError('unzip-failed', 'не распаковалось'); } },
  });
  await failsWith(f.importer.import(await fileOf('g.zip')), 'unzip-failed');
  assert.deepEqual(f.calls, []);
});

// ---- настоящий системный tar (zip) ----

test('системный tar: настоящий zip читается, имена видны, распаковка в свою папку', { skip: !existsSync(systemTarPath()) }, async () => {
  const src = path.join(root, 'zsrc');
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, 'Windows.ova'), 'OVA-DATA');
  await writeFile(path.join(src, 'readme.txt'), 'hi');
  const zip = path.join(root, 'real.zip');
  execFileSync(systemTarPath(), ['-a', '-c', '-f', zip, '-C', src, 'Windows.ova', 'readme.txt']);
  const names = await systemArchiveTool.list(zip);
  assert.deepEqual([...names].sort(), ['Windows.ova', 'readme.txt']);
  const out = path.join(root, 'zout');
  await mkdir(out, { recursive: true });
  await systemArchiveTool.extractAll(zip, out);
  assert.equal(await readFile(path.join(out, 'Windows.ova'), 'utf8'), 'OVA-DATA');
  await failsWith(systemArchiveTool.list(path.join(root, 'missing.zip')), 'unzip-failed');
});
