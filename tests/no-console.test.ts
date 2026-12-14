import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProfileLauncherScript, hiddenProfileLauncher } from '../src/app-shortcut.ts';
import { ProfileError } from '../src/errors.ts';
import { ShortcutManager } from '../src/shortcut.ts';
import type { PowerShellRunner } from '../src/dpapi.ts';
import { VBoxRunner, type ExecFileFn } from '../src/vbox-runner.ts';

// Ни одного чёрного окна: каждый дочерний процесс запускается скрыто, ярлыки идут через wscript и .vbs.

const SRC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const NODE = 'C:\\Program Files\\nodejs\\node.exe';

test('VBoxManage запускается скрыто (windowsHide) и без оболочки', async () => {
  const seen: Array<{ shell?: boolean; windowsHide?: boolean }> = [];
  const fake: ExecFileFn = async (_file, _args, options) => {
    seen.push(options);
    return { stdout: '', stderr: '' };
  };
  await new VBoxRunner('C:\\VBox\\VBoxManage.exe', fake).run(['list', 'vms']);
  assert.equal(seen[0]!.windowsHide, true);
  assert.equal(seen[0]!.shell, false);
});

test('в src каждый запуск процесса (execFile/spawn) скрыт: windowsHide: true; исключение — окно браузера приложения', async () => {
  const launchers = /\b(?:execFile|execFileSync|spawn|spawnSync|exec|execSync)\(/;
  const offenders: string[] = [];
  let checked = 0;
  for (const file of (await readdir(SRC_DIR)).filter((name) => name.endsWith('.ts'))) {
    const code = (await readFile(path.join(SRC_DIR, file), 'utf8')).split('\n');
    code.forEach((line, index) => {
      if (!launchers.test(line) || /^\s*(\/\/|\*|\/\*)/.test(line) || /import /.test(line) || /\.exec\(/.test(line)) return;
      const call = code.slice(index, index + 8).join('\n');
      if (file === 'app-window.ts' && /spawnImpl|detached/.test(call)) return;
      checked += 1;
      if (!/windowsHide: true/.test(call)) offenders.push(`${file}:${index + 1}`);
    });
  }
  assert.ok(checked >= 5, 'тест видит запуски процессов');
  assert.deepEqual(offenders, []);
});

test('скрипт запуска профиля: окно 0 (скрыто), id проверяется, кавычка в пути — отказ', () => {
  const script = buildProfileLauncherScript(NODE, 'D:\\workbay\\src\\cli.ts');
  assert.match(script, /shell\.Run .*start " & WScript\.Arguments\(0\), 0, False/);
  assert.match(script, /\^\[a-z0-9\]\[a-z0-9-\]\{0,31\}\$/);
  assert.throws(() => buildProfileLauncherScript('C:\\a"b\\node.exe', 'D:\\x\\cli.ts'), (e: unknown) => e instanceof ProfileError);
});

function fakeShell(onDisk: Map<string, string>) {
  const payloads: Array<Record<string, string>> = [];
  const run: PowerShellRunner = async (script, stdin) => {
    const data = JSON.parse(Buffer.from(stdin, 'base64').toString('utf8')) as Record<string, string>;
    if (script.includes('.Save()')) {
      payloads.push(data);
      await writeFile(data['path']!, '');
      onDisk.set(data['path']!, data['arguments'] ?? '');
      return '';
    }
    return onDisk.get(data['path']!) ?? '';
  };
  return { payloads, run };
}

test('ярлык профиля без окна консоли: цель wscript.exe, скрипт .vbs с id, значок; прежний ярлык (node) заменяется, не дублируется', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'workbay-noconsole-'));
  try {
    const project = path.join(root, 'project');
    const cli = path.join(project, 'src', 'cli.ts');
    await mkdir(path.join(project, 'ui'), { recursive: true });
    await writeFile(path.join(project, 'ui', 'workbay.ico'), 'ico');
    const home = path.join(root, 'home');
    const desktop = path.join(root, 'desktop');
    await mkdir(desktop);
    const launcher = await hiddenProfileLauncher(home, NODE, cli, 'C:\\Windows');
    assert.equal(launcher.hidden?.wscriptPath, path.join('C:\\Windows', 'System32', 'wscript.exe'));
    await access(launcher.hidden!.scriptPath);
    assert.equal(await readFile(launcher.iconPath!, 'utf8'), 'ico');

    // на диске лежит старый ярлык профиля: node напрямую
    const onDisk = new Map([[path.join(desktop, 'Рабочий.lnk'), `"${cli}" start abc123`]]);
    await writeFile(path.join(desktop, 'Рабочий.lnk'), '');
    const shell = fakeShell(onDisk);
    const manager = new ShortcutManager(desktop, launcher, shell.run);
    const created = await manager.create({ id: 'abc123', name: 'Рабочий' });
    assert.equal(created, path.join(desktop, 'Рабочий.lnk'), 'свой старый ярлык перезаписан, копия с id не появилась');
    const data = shell.payloads[0]!;
    assert.equal(data['target'], launcher.hidden!.wscriptPath);
    assert.equal(data['arguments'], `"${launcher.hidden!.scriptPath}" abc123`);
    assert.equal(data['icon'], launcher.iconPath);
    assert.equal(await manager.remove({ id: 'abc123', name: 'Рабочий' }), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('значок: нет файла рядом с проектом — ярлык создаётся без значка', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'workbay-noicon-'));
  try {
    const launcher = await hiddenProfileLauncher(path.join(root, 'home'), NODE, path.join(root, 'nowhere', 'src', 'cli.ts'), 'C:\\Windows');
    assert.equal(launcher.iconPath, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('значок и страница лежат в проекте: настоящий .ico, цвет Workbay, favicon', async () => {
  const ui = path.join(SRC_DIR, '..', 'ui');
  const ico = await readFile(path.join(ui, 'workbay.ico'));
  assert.deepEqual([...ico.subarray(0, 4)], [0, 0, 1, 0], 'настоящий .ico');
  const html = await readFile(path.join(ui, 'index.html'), 'utf8');
  assert.match(html, /<html[^>]*data-app="workbay"/);
  assert.match(html, /rel="icon" href="\/workbay\.ico"/);
});
