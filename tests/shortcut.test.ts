import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ShortcutManager, shortcutFileName } from '../src/shortcut.ts';
import type { PowerShellRunner } from '../src/dpapi.ts';
import { ProfileError } from '../src/errors.ts';

const LAUNCHER = { nodePath: 'C:\\Program Files\\nodejs\\node.exe', cliPath: 'D:\\workbay\\src\\cli.ts' };
const EXPECTED_ARGUMENTS = '"D:\\workbay\\src\\cli.ts" start abc123';
const profile = { id: 'abc123', name: 'Рабочий' };

let desktop: string;
before(async () => {
  desktop = await mkdtemp(path.join(os.tmpdir(), 'workbay-desktop-'));
});
after(async () => {
  await rm(desktop, { recursive: true, force: true });
});

interface Call {
  script: string;
  stdin: string;
}

/** Подставной PowerShell: записывает вызовы, «создаёт» .lnk пустым файлом, на чтение отдаёт заданные аргументы. */
function fakePowerShell(argumentsOnDisk: Map<string, string>) {
  const calls: Call[] = [];
  const run: PowerShellRunner = async (script, stdin) => {
    calls.push({ script, stdin });
    const data = JSON.parse(Buffer.from(stdin, 'base64').toString('utf8')) as { path: string; arguments?: string };
    if (script.includes('.Save()')) {
      await writeFile(data.path, '');
      argumentsOnDisk.set(data.path, data.arguments ?? '');
      return '';
    }
    return argumentsOnDisk.get(data.path) ?? '';
  };
  return { calls, run };
}

const decode = (stdin: string) => JSON.parse(Buffer.from(stdin, 'base64').toString('utf8')) as Record<string, string>;
const exists = (p: string) => stat(p).then(() => true, () => false);
const newDesktop = () => mkdtemp(path.join(desktop, 'd-'));

test('ярлык: имя = имя профиля, запуск через node и cli.ts с id профиля', async () => {
  const dir = await newDesktop();
  const ps = fakePowerShell(new Map());
  const created = await new ShortcutManager(dir, LAUNCHER, ps.run).create(profile);
  assert.equal(created, path.join(dir, 'Рабочий.lnk'));
  assert.equal(ps.calls.length, 1);
  const data = decode(ps.calls[0]!.stdin);
  assert.equal(data['path'], created);
  assert.equal(data['target'], LAUNCHER.nodePath);
  assert.equal(data['arguments'], EXPECTED_ARGUMENTS);
  assert.ok(ps.calls[0]!.script.includes('WScript.Shell'));
});

test('значения идут через stdin, а не в тексте скрипта', async () => {
  const dir = await newDesktop();
  const ps = fakePowerShell(new Map());
  await new ShortcutManager(dir, LAUNCHER, ps.run).create({ id: 'abc123', name: 'Имя $(calc) `x` \'q\'' });
  const script = ps.calls[0]!.script;
  for (const value of ['calc', 'abc123', LAUNCHER.nodePath, 'cli.ts', dir]) {
    assert.ok(!script.includes(value), `в скрипте нашлось «${value}»`);
  }
});

test('спецсимволы в имени не ломают ярлык: имя файла безопасное, путь остаётся на рабочем столе', async () => {
  const dir = await newDesktop();
  const ps = fakePowerShell(new Map());
  const evil = 'x" & calc.exe ; | ..\\..\\evil <>:*?/ \n';
  const created = await new ShortcutManager(dir, LAUNCHER, ps.run).create({ id: 'abc123', name: evil });
  assert.equal(path.dirname(created), dir);
  assert.ok(!/["<>:*?|\\/\n]/.test(path.basename(created).slice(0, -4)));
  assert.deepEqual(await readdir(dir), [path.basename(created)]);
});

test('имя файла: запрещённые символы, пустое, зарезервированное, точки в конце', () => {
  assert.equal(shortcutFileName('A:B*C'), 'A_B_C');
  assert.equal(shortcutFileName('Имя...  '), 'Имя');
  assert.equal(shortcutFileName('   '), 'Профиль');
  assert.equal(shortcutFileName('CON'), '_CON');
  assert.equal(shortcutFileName('com1'), '_com1');
  assert.equal(shortcutFileName('..'), 'Профиль');
  assert.ok(shortcutFileName('я'.repeat(500)).length <= 100);
});

test('два профиля с одним именем: второй ярлык получает id в названии, первый не затирается', async () => {
  const dir = await newDesktop();
  const ps = fakePowerShell(new Map());
  const manager = new ShortcutManager(dir, LAUNCHER, ps.run);
  const first = await manager.create({ id: 'aaa111', name: 'Рабочий' });
  const second = await manager.create({ id: 'bbb222', name: 'Рабочий' });
  assert.equal(path.basename(first), 'Рабочий.lnk');
  assert.equal(path.basename(second), 'Рабочий (bbb222).lnk');
});

test('повторное создание ярлыка того же профиля — перезапись, не копия', async () => {
  const dir = await newDesktop();
  const ps = fakePowerShell(new Map());
  const manager = new ShortcutManager(dir, LAUNCHER, ps.run);
  const first = await manager.create(profile);
  const again = await manager.create(profile);
  assert.equal(first, again);
  assert.equal((await readdir(dir)).length, 1);
});

test('удаление: свой ярлык удаляется', async () => {
  const dir = await newDesktop();
  const ps = fakePowerShell(new Map());
  const manager = new ShortcutManager(dir, LAUNCHER, ps.run);
  const created = await manager.create(profile);
  assert.equal(await manager.remove(profile), true);
  assert.equal(await exists(created), false);
});

test('удаление: чужой файл с таким же именем не трогается', async () => {
  const dir = await newDesktop();
  const foreign = path.join(dir, 'Рабочий.lnk');
  await writeFile(foreign, 'мой ярлык');
  const ps = fakePowerShell(new Map([[foreign, '"C:\\other.exe" --x']]));
  const manager = new ShortcutManager(dir, LAUNCHER, ps.run);
  assert.equal(await manager.remove(profile), false);
  assert.equal(await exists(foreign), true);
});

test('удаление: нет ярлыка — false, без ошибки и без вызова PowerShell', async () => {
  const dir = await newDesktop();
  const ps = fakePowerShell(new Map());
  assert.equal(await new ShortcutManager(dir, LAUNCHER, ps.run).remove(profile), false);
  assert.equal(ps.calls.length, 0);
});

test('удаление не трогает ярлык другого профиля с тем же именем', async () => {
  const dir = await newDesktop();
  const ps = fakePowerShell(new Map());
  const manager = new ShortcutManager(dir, LAUNCHER, ps.run);
  const other = await manager.create({ id: 'aaa111', name: 'Рабочий' });
  assert.equal(await manager.remove({ id: 'bbb222', name: 'Рабочий' }), false);
  assert.equal(await exists(other), true);
});

test('плохой id и путь с кавычкой отвергаются до PowerShell', async () => {
  const dir = await newDesktop();
  const ps = fakePowerShell(new Map());
  await assert.rejects(new ShortcutManager(dir, LAUNCHER, ps.run).create({ id: '..\\x', name: 'A' }), ProfileError);
  assert.throws(() => new ShortcutManager(dir, { nodePath: 'node.exe', cliPath: 'D:\\a"b\\cli.ts' }, ps.run), ProfileError);
  assert.equal(ps.calls.length, 0);
});

test('ошибка PowerShell — понятный русский текст без данных профиля', async () => {
  const dir = await newDesktop();
  const failing: PowerShellRunner = async () => {
    throw new Error('boom abc123');
  };
  await assert.rejects(new ShortcutManager(dir, LAUNCHER, failing).create(profile), (e: unknown) => e instanceof ProfileError && /ярлык/i.test(e.message) && !e.message.includes('abc123'));
});

test('папка рабочего стола читается из base64: русские буквы не портятся', async () => {
  const { resolveDesktopDir } = await import('../src/shortcut.ts');
  const real = 'C:\\Users\\Пользователь\\Desktop';
  const fake: PowerShellRunner = async (script) => {
    assert.ok(script.includes('ToBase64String'));
    return `${Buffer.from(real, 'utf8').toString('base64')}\r\n`;
  };
  assert.equal(await resolveDesktopDir(fake), real);
  await assert.rejects(resolveDesktopDir(async () => ''), (e: unknown) => e instanceof ProfileError);
});
