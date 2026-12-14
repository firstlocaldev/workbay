import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { InstanceFile, isInstanceAlive } from '../src/app-instance.ts';
import { JOB_MAX_LINES, JOB_MAX_LINE_LENGTH, JobRunner } from '../src/app-jobs.ts';
import { AppServer } from '../src/app-server.ts';
import { buildLauncherScript, createAppShortcut, writeLauncherScript } from '../src/app-shortcut.ts';
import { findBrowser, openAppWindow } from '../src/app-window.ts';
import type { PowerShellRunner } from '../src/dpapi.ts';
import { ProfileError } from '../src/errors.ts';
import { ProxyCheckHistory } from '../src/proxy-checks.ts';
import { buildProxyUrl } from '../src/proxy-prompt.ts';
import { parseProxy } from '../src/proxy.ts';
import { ShortcutManager } from '../src/shortcut.ts';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-parts-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});
const fresh = () => mkdtemp(path.join(root, 'd-'));

// ---- ярлык приложения ----

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const CLI = 'D:\\Dev\\projects\\workbay\\src\\cli.ts';

test('скрипт запуска: node скрыто (окно 0), пути в кавычках, без ожидания', () => {
  const script = buildLauncherScript(NODE, CLI);
  assert.match(script, /shell\.Run """C:\\Program Files\\nodejs\\node\.exe"" ""D:\\Dev\\projects\\workbay\\src\\cli\.ts"" app", 0, False/);
  assert.match(script, /CurrentDirectory = "D:\\Dev\\projects\\workbay\\src"/);
});

test('скрипт запуска: кавычка или управляющий символ в пути — отказ', () => {
  assert.throws(() => buildLauncherScript('C:\\a"b\\node.exe', CLI), (e: unknown) => e instanceof ProfileError);
  assert.throws(() => buildLauncherScript(NODE, 'D:\\x\r\nWScript.Quit\\cli.ts'), (e: unknown) => e instanceof ProfileError);
});

test('скрипт запуска записывается в UTF-16 с меткой (русские буквы в пути не ломаются)', async () => {
  const home = await fresh();
  const file = await writeLauncherScript(home, 'C:\\Users\\Пользователь\\node.exe', CLI);
  const bytes = await readFile(file);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
  assert.ok(bytes.subarray(2).toString('utf16le').includes('Пользователь'));
});

/** Подставной PowerShell как в тестах ярлыков профилей. */
function fakeShell(argumentsOnDisk: Map<string, string>) {
  const payloads: Array<Record<string, string>> = [];
  const run: PowerShellRunner = async (script, stdin) => {
    const data = JSON.parse(Buffer.from(stdin, 'base64').toString('utf8')) as Record<string, string>;
    if (script.includes('.Save()')) {
      payloads.push(data);
      await writeFile(data['path']!, '');
      argumentsOnDisk.set(data['path']!, data['arguments'] ?? '');
      return '';
    }
    return argumentsOnDisk.get(data['path']!) ?? '';
  };
  return { payloads, run };
}

test('ярлык «Workbay»: wscript со скриптом запуска; повторное создание перезаписывает свой', async () => {
  const desktop = await fresh();
  const home = await fresh();
  const shell = fakeShell(new Map());
  const manager = new ShortcutManager(desktop, { nodePath: NODE, cliPath: CLI }, shell.run);
  const link = await createAppShortcut(manager, home, NODE, CLI, 'C:\\Windows');
  assert.equal(link, path.join(desktop, 'Workbay.lnk'));
  const data = shell.payloads[0]!;
  assert.equal(data['target'], 'C:\\Windows\\System32\\wscript.exe');
  assert.equal(data['arguments'], `"${path.join(home, 'workbay-app.vbs')}"`);
  assert.equal(await createAppShortcut(manager, home, NODE, CLI, 'C:\\Windows'), link);
  assert.equal(shell.payloads.length, 2);
});

test('ярлык «Workbay»: чужой файл с таким именем не перезаписывается', async () => {
  const desktop = await fresh();
  const home = await fresh();
  await writeFile(path.join(desktop, 'Workbay.lnk'), 'чужой');
  const shell = fakeShell(new Map([[path.join(desktop, 'Workbay.lnk'), 'other.exe']]));
  const manager = new ShortcutManager(desktop, { nodePath: NODE, cliPath: CLI }, shell.run);
  await assert.rejects(createAppShortcut(manager, home, NODE, CLI, 'C:\\Windows'), (e: unknown) => e instanceof ProfileError && e.code === 'shortcut');
  assert.equal(shell.payloads.length, 0);
  assert.equal(await readFile(path.join(desktop, 'Workbay.lnk'), 'utf8'), 'чужой');
});

// ---- одна копия ----

test('файл «уже запущено»: читается только в проверенном виде, чужое и испорченное — как будто нет', async () => {
  const home = await fresh();
  const file = new InstanceFile(home);
  assert.equal(await file.read(), undefined);
  const info = { port: 51234, token: 'c'.repeat(64), pid: 4242 };
  await file.write(info);
  assert.deepEqual(await file.read(), info);
  for (const bad of ['not json', '{}', JSON.stringify({ ...info, port: 70000 }), JSON.stringify({ ...info, port: 0 }), JSON.stringify({ ...info, token: 'short' }), JSON.stringify({ ...info, token: 'Z'.repeat(64) }), JSON.stringify({ ...info, pid: 'x' })]) {
    await writeFile(path.join(home, 'app-instance.json'), bad);
    assert.equal(await file.read(), undefined, bad);
  }
});

test('файл «уже запущено»: удаляет только свою запись', async () => {
  const home = await fresh();
  const file = new InstanceFile(home);
  await file.write({ port: 40000, token: 'd'.repeat(64), pid: 111 });
  await file.removeIfOwn(222);
  assert.equal((await file.read())?.pid, 111);
  await file.removeIfOwn(111);
  assert.equal(await file.read(), undefined);
});

test('живость: отвечает Workbay — да; чужой ответ, ошибка, не-200 — нет', async () => {
  const info = { port: 40001, token: 'e'.repeat(64), pid: 1 };
  const reply = (ok: boolean, body: unknown) => async () => ({ ok, json: async () => body });
  assert.equal(await isInstanceAlive(info, reply(true, { app: 'workbay' })), true);
  assert.equal(await isInstanceAlive(info, reply(true, { app: 'other' })), false);
  assert.equal(await isInstanceAlive(info, reply(false, { app: 'workbay' })), false);
  assert.equal(await isInstanceAlive(info, async () => { throw new Error('refused'); }), false);
});

test('живость: настоящий сервер отвечает на ping с токеном из файла и не отвечает с чужим', async () => {
  const token = 'f'.repeat(64);
  const server = new AppServer({ api: {} as never, token, uiDir: root });
  const port = await server.start();
  try {
    assert.equal(await isInstanceAlive({ port, token, pid: 1 }), true);
    assert.equal(await isInstanceAlive({ port, token: '0'.repeat(64), pid: 1 }), false);
  } finally {
    await server.stop();
  }
  assert.equal(await isInstanceAlive({ port, token, pid: 1 }), false, 'после остановки — не отвечает');
});

// ---- окно ----

test('браузер: сначала Chrome, потом Edge; нет ни одного — пусто', () => {
  const env = { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\L' };
  const edge = path.join('C:\\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  const chrome = path.join('C:\\PF', 'Google', 'Chrome', 'Application', 'chrome.exe');
  assert.equal(findBrowser(env, (f) => f === edge), edge);
  assert.equal(findBrowser(env, (f) => f === edge || f === chrome), chrome);
  assert.equal(findBrowser(env, () => false), undefined);
});

test('открытие окна: --app, свой профиль браузера внутри папки данных, отдельный процесс', () => {
  const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
  let unref = 0;
  const spawnFake = (command: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    return { unref: () => { unref++; } };
  };
  openAppWindow('http://127.0.0.1:5555/?t=abc', 'D:\\workbay', () => 'C:\\chrome.exe', spawnFake as never);
  assert.equal(calls[0]!.command, 'C:\\chrome.exe');
  assert.ok(calls[0]!.args.includes('--app=http://127.0.0.1:5555/?t=abc'));
  assert.ok(calls[0]!.args.some((arg) => arg.startsWith('--user-data-dir=') && arg.includes('app-browser')));
  assert.equal(calls[0]!.options['detached'], true);
  assert.equal(calls[0]!.options['stdio'], 'ignore');
  assert.equal(unref, 1);
  assert.throws(() => openAppWindow('http://127.0.0.1:1/', 'D:\\workbay', () => undefined, spawnFake as never), (e: unknown) => e instanceof ProfileError && e.code === 'no-browser');
});

// ---- задачи ----

test('задачи: одна за раз, строки очищаются и ограничиваются, ошибка — текст только у ProfileError', async () => {
  const done: string[] = [];
  const runner = new JobRunner(() => done.push('finished'));
  let finish: (message: string) => void = () => undefined;
  const job = runner.start('start', 'Запуск', 'abc', async (context) => {
    context.say('строка\u0000с\u001bуправляющими');
    context.say('x'.repeat(JOB_MAX_LINE_LENGTH * 2));
    context.say('   ');
    for (let i = 0; i < JOB_MAX_LINES + 50; i++) context.say(`шаг ${i}`);
    return new Promise<string>((resolve) => { finish = resolve; });
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(runner.active, job);
  assert.throws(() => runner.start('stop', 'Ещё', null, async () => 'x'), (e: unknown) => e instanceof ProfileError && e.code === 'busy');
  assert.equal(job.lines.length, JOB_MAX_LINES);
  assert.ok(job.lines.every((line) => line.length <= JOB_MAX_LINE_LENGTH && !/[\u0000-\u001f]/.test(line)));
  finish('готово');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(runner.active, null);
  assert.equal(runner.last?.status, 'done');
  assert.equal(runner.last?.message, 'готово');
  assert.deepEqual(done, ['finished']);

  runner.start('stop', 'Ошибка с текстом', null, async () => { throw new ProfileError('x', 'Понятный текст.'); });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual([runner.last?.status, runner.last?.message, runner.last?.errorCode], ['error', 'Понятный текст.', 'x']);

  runner.start('stop', 'Чужая ошибка', null, async () => { throw new Error('секрет-в-тексте'); });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(runner.last?.status, 'error');
  assert.doesNotMatch(runner.last?.message ?? '', /секрет/);
  assert.equal(runner.last?.errorCode, 'unexpected');
});

// ---- память проверок прокси ----

test('память проверок: сохраняется между запусками, чужие id и испорченные записи отбрасываются', async () => {
  const home = await fresh();
  const history = new ProxyCheckHistory(home);
  await history.record('abc123', { ok: true, ip: '203.0.113.9', country: 'PL', timezone: 'Europe/Warsaw' }, new Date('2026-12-13T10:00:00Z'));
  await history.record('def456', { ok: false, reason: 'прокси не отвечает' }, new Date('2026-12-13T11:00:00Z'));
  await history.record('../evil', { ok: true, ip: '1.1.1.1', country: 'US', timezone: 'UTC' });
  const again = new ProxyCheckHistory(home);
  assert.deepEqual(await again.get('abc123'), { ok: true, ip: '203.0.113.9', country: 'PL', at: '2026-12-13T10:00:00.000Z' });
  assert.equal((await again.get('def456'))?.ok, false);
  assert.equal(await again.get('../evil'), undefined);
  await again.forget('abc123');
  assert.equal(await new ProxyCheckHistory(home).get('abc123'), undefined);

  await writeFile(path.join(home, 'proxy-checks.json'), JSON.stringify({
    good1: { ok: true, ip: '8.8.8.8', country: 'US', at: '2026-12-13T10:00:00Z' },
    bad1: { ok: true, ip: '<script>alert(1)</script>', country: 'US', at: '2026-12-13T10:00:00Z' },
    bad2: { ok: true, ip: '8.8.8.8', at: 'not a date' },
    'bad/3': { ok: true, ip: '8.8.8.8', at: '2026-12-13T10:00:00Z' },
    bad4: 'text',
  }));
  const tampered = new ProxyCheckHistory(home);
  assert.equal((await tampered.get('good1'))?.ip, '8.8.8.8');
  for (const id of ['bad1', 'bad2', 'bad4']) assert.equal(await tampered.get(id), undefined, id);
});

test('память проверок не содержит пароля и логина (в неё попадает только результат проверки)', async () => {
  const home = await fresh();
  await new ProxyCheckHistory(home).record('abc123', { ok: true, ip: '203.0.113.9', country: 'PL', timezone: 'Europe/Warsaw' });
  const text = await readFile(path.join(home, 'proxy-checks.json'), 'utf8');
  assert.doesNotMatch(text, /pass|login|socks5|http:/i);
  await stat(path.join(home, 'proxy-checks.json'));
});

// ---- сборка адреса прокси ----

test('адрес прокси из частей: логин и пароль кодируются и читаются обратно без потерь', () => {
  const url = buildProxyUrl({ scheme: 'socks5', host: 'proxy.example.com', port: 1080, username: 'us er@x', password: 'p:a/s@s#?%' });
  assert.ok(!url.includes('p:a/s@s#?%'));
  const parsed = parseProxy(url);
  assert.deepEqual([parsed.username, parsed.password, parsed.host, parsed.port], ['us er@x', 'p:a/s@s#?%', 'proxy.example.com', 1080]);
  assert.equal(buildProxyUrl({ scheme: 'http', host: '1.2.3.4', port: 8080 }), 'http://1.2.3.4:8080');
});
