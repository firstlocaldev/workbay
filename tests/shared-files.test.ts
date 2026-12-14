import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseFilesInput } from '../src/app-input.ts';
import { SHARED_FILES_ISO_LABEL, SHARED_FILES_MAX_BYTES } from '../src/constants.ts';
import { ProfileError } from '../src/errors.ts';
import { systemTarPath, writeIsoFromDirectory } from '../src/iso.ts';
import { profilePaths } from '../src/paths.ts';
import { SharedFilesDisc, checkSharedFolder, type SharedFilesDeps } from '../src/shared-files.ts';
import { VBoxOrchestrator } from '../src/vbox.ts';
import { FakeVBoxRunner, showVmInfo } from './helpers/fake-vbox.ts';

const isError = (code: string) => (e: unknown) => e instanceof ProfileError && e.code === code;
const environment = { vboxManagePath: 'x', version: '7.2.22', warnings: [] as string[] };
const VM = 'workbay-abc123';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-files-'));
  await mkdir(profilePaths(root, 'abc123').dir, { recursive: true });
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function makeFolder(name: string, files: Record<string, string> = { 'a.txt': 'hello' }): Promise<string> {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  return dir;
}

// ---- тело запроса окна ----

test('тело «Передать файлы»: id по шаблону и путь-строка; лишнее, пустое и длинное — отказ', () => {
  assert.deepEqual(parseFilesInput({ id: 'abc123', folder: 'D:\\Файлы' }), { id: 'abc123', folder: 'D:\\Файлы' });
  const bad: unknown[] = [
    null, [], 'x', {}, { id: 'abc123' }, { folder: 'D:\\x' }, { id: '../x', folder: 'D:\\x' }, { id: 'abc123', folder: '' },
    { id: 'abc123', folder: 5 }, { id: 'abc123', folder: 'D:\\x', extra: 1 }, { id: 'abc123', folder: 'D:\\' + 'a'.repeat(2000) },
  ];
  for (const raw of bad) assert.throws(() => parseFilesInput(raw), (e: unknown) => e instanceof ProfileError, JSON.stringify(raw)?.slice(0, 60));
});

// ---- проверка папки ----

test('папка: сетевые, относительные, с управляющими знаками, не строка, пустая строка — отказ до чтения диска', async () => {
  let touched = 0;
  const resolver = async (p: string) => { touched++; return p; };
  const bad: unknown[] = [
    '\\\\server\\share\\x', '//server/share/x', '\\\\?\\UNC\\server\\share', 'relative\\folder', '..\\x', '/etc', 'D:', 'D:x',
    'D:\\a\u0000b', 'D:\\a\nb', '', '   ', 42, null, undefined, {}, 'D:\\' + 'a'.repeat(1100), '-rf', 'file:///D:/x', 'http://x/y',
  ];
  for (const raw of bad) await assert.rejects(checkSharedFolder(raw, resolver), isError('bad-folder'), String(raw).slice(0, 40));
  assert.equal(touched, 0);
});

test('папка: сетевой диск (realpath раскрывает его в адрес сервера) — отказ', async () => {
  for (const real of ['\\\\server\\share\\dir', '\\\\?\\UNC\\server\\share\\dir']) {
    await assert.rejects(checkSharedFolder('Z:\\dir', async () => real), isError('bad-folder'), real);
  }
});

test('папка: нет такой, файл вместо папки, пустая — отказ с понятным текстом', async () => {
  await assert.rejects(checkSharedFolder(path.join(root, 'нет-такой')), (e: unknown) => e instanceof ProfileError && /не найдена/.test(e.message));
  const dir = await makeFolder('one-file');
  await assert.rejects(checkSharedFolder(path.join(dir, 'a.txt')), (e: unknown) => e instanceof ProfileError && /а не файл/.test(e.message));
  const empty = path.join(root, 'empty');
  await mkdir(empty);
  await assert.rejects(checkSharedFolder(empty), (e: unknown) => e instanceof ProfileError && /пуста/.test(e.message));
});

test('папка: обычная — путь, число записей и размер считаются (вложенные папки тоже)', async () => {
  const dir = await makeFolder('ok', { 'a.txt': '12345', 'sub/b.txt': '678', 'sub/deep/c.txt': '9' });
  const result = await checkSharedFolder(dir);
  assert.equal(result.bytes, 9);
  assert.equal(result.entries, 5);
  assert.equal(result.path.toLowerCase(), (await realpath(dir)).toLowerCase());
});

test('папка: ссылка (junction) внутри — отказ: она могла бы вести за пределы выбранной папки', async () => {
  const outside = await makeFolder('outside', { 'secret.txt': 's' });
  const dir = await makeFolder('with-link', { 'a.txt': 'a' });
  await symlink(outside, path.join(dir, 'link'), 'junction');
  await assert.rejects(checkSharedFolder(dir), isError('bad-folder'));
});

test('папка: больше лимита размера — отказ files-too-large до сборки образа', async () => {
  const dir = await makeFolder('big');
  const handle = await open(path.join(dir, 'huge.bin'), 'w');
  try {
    await handle.truncate(SHARED_FILES_MAX_BYTES + 1);
  } finally {
    await handle.close();
  }
  await assert.rejects(checkSharedFolder(dir), (e: unknown) => e instanceof ProfileError && e.code === 'files-too-large' && /ГБ/.test(e.message));
});

// ---- сборка образа (настоящий bsdtar) ----

const readIsoLabel = async (iso: string): Promise<string> => (await readFile(iso)).subarray(32768 + 40, 32768 + 72).toString('latin1').trim();

function tarList(iso: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(systemTarPath(), ['-tf', iso], { shell: false, windowsHide: true, encoding: 'utf8' }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

test('образ: из папки собирается ISO с меткой WORKBAY_FILES, русские имена и вложенные папки на месте', async () => {
  const dir = await makeFolder('iso-src', { 'Отчёт 2026 длинное имя файла.txt': 'данные', 'sub/вложенный.txt': 'x' });
  const iso = path.join(root, 'out.iso');
  await writeIsoFromDirectory(dir, iso, SHARED_FILES_ISO_LABEL);
  assert.equal(await readIsoLabel(iso), SHARED_FILES_ISO_LABEL);
  // Windows читает длинные и русские имена из Joliet (UCS-2, big-endian).
  const bytes = await readFile(iso);
  const joliet = (text: string) => Buffer.from(text, 'utf16le').swap16();
  assert.ok(bytes.includes(joliet('Отчёт 2026 длинное имя файла.txt')));
  assert.ok(bytes.includes(joliet('вложенный.txt')));
  assert.match(await tarList(iso), /sub/);
});

test('образ: плохая метка и путь-опция отвергаются до запуска tar', async () => {
  await assert.rejects(writeIsoFromDirectory('D:\\x', path.join(root, 'n.iso'), 'bad label'), isError('bad-iso-label'));
  await assert.rejects(writeIsoFromDirectory('-rf', path.join(root, 'n.iso'), 'OK_LABEL'), isError('bad-folder'));
  assert.ok(!existsSync(path.join(root, 'n.iso')));
});

test('образ: tar не смог — понятная ошибка, а не зависание', async () => {
  await assert.rejects(writeIsoFromDirectory(path.join(root, 'нет-такой'), path.join(root, 'x.iso'), 'OK_LABEL'), isError('iso-failed'));
});

// ---- оркестратор: привод ----

const stoppedInfo = (extra: string[]) => `${showVmInfo(VM, 'poweroff')}${['storagecontrollername0="SATA"', '"SATA-0-0"="D:\\x\\t.vdi"', ...extra].join('\n')}\n`;

test('подключение: привода нет — добавляется на SATA-порт 1 (там ключи ATAPI), ISO — только путь профиля', async () => {
  const fake = new FakeVBoxRunner({ [`showvminfo ${VM}`]: stoppedInfo([]) });
  await new VBoxOrchestrator(fake, environment).attachSharedDisc('abc123', 'D:\\p\\workbay-files.iso');
  assert.deepEqual(fake.calls.at(-1), ['storageattach', VM, '--storagectl', 'SATA', '--port', '1', '--device', '0', '--type', 'dvddrive', '--medium', 'D:\\p\\workbay-files.iso']);
});

test('подключение: уже есть слот DVD — берётся он; ISO не по шаблону (не .iso, относительный, опция) — отказ', async () => {
  const fake = new FakeVBoxRunner({ [`showvminfo ${VM}`]: stoppedInfo(['"SATA-2-0"="emptydrive"']) });
  const vbox = new VBoxOrchestrator(fake, environment);
  await vbox.attachSharedDisc('abc123', 'D:\\p\\f.iso');
  assert.deepEqual(fake.calls.at(-1)?.slice(4, 8), ['--port', '2', '--device', '0']);
  for (const iso of ['D:\\p\\f.txt', 'f.iso', '--help.iso']) {
    await assert.rejects(vbox.attachSharedDisc('abc123', iso), (e: unknown) => e instanceof ProfileError, iso);
  }
});

test('подключение и снятие: работающий, сохранённый и приостановленный профиль — отказ profile-running, VirtualBox не трогается', async () => {
  for (const state of ['running', 'saved', 'paused']) {
    const fake = new FakeVBoxRunner({ [`showvminfo ${VM}`]: `${showVmInfo(VM, state)}storagecontrollername0="SATA"\n` });
    const vbox = new VBoxOrchestrator(fake, environment);
    await assert.rejects(vbox.attachSharedDisc('abc123', 'D:\\p\\f.iso'), isError('profile-running'), state);
    await assert.rejects(vbox.detachSharedDisc('abc123'), isError('profile-running'), state);
    assert.ok(!fake.lines.some((l) => l.startsWith('storageattach') || l.startsWith('closemedium')), state);
  }
});

test('снятие: образ извлекается, забывается VirtualBox и привод убирается совсем (антидетект); привода нет — false', async () => {
  const fake = new FakeVBoxRunner({ [`showvminfo ${VM}`]: stoppedInfo(['"SATA-1-0"="D:\\p\\workbay-files.iso"']) });
  assert.equal(await new VBoxOrchestrator(fake, environment).detachSharedDisc('abc123'), true);
  const attach = (medium: string) => `storageattach ${VM} --storagectl SATA --port 1 --device 0 --type dvddrive --medium ${medium}`;
  assert.deepEqual(fake.lines.filter((l) => !l.startsWith('showvminfo')), [attach('emptydrive'), 'closemedium dvd D:\\p\\workbay-files.iso', attach('none')]);

  const none = new FakeVBoxRunner({ [`showvminfo ${VM}`]: stoppedInfo([]) });
  assert.equal(await new VBoxOrchestrator(none, environment).detachSharedDisc('abc123'), false);
  assert.ok(!none.lines.some((l) => l.startsWith('storageattach')));
});

// ---- «Передать файлы»: порядок действий ----

function harness(options: { state?: 'stopped' | 'running'; failWrite?: boolean; failAttach?: boolean; hadDisc?: boolean } = {}) {
  const calls: string[] = [];
  const profile = { id: 'abc123', name: 'Профиль А' } as never;
  const paths = profilePaths(root, 'abc123');
  const deps: SharedFilesDeps = {
    home: root,
    vbox: {
      assertStopped: async (_id: string, message: string) => {
        if (options.state === 'running') throw new ProfileError('profile-running', message);
      },
      detachSharedDisc: async () => {
        calls.push('detach');
        return options.hadDisc ?? false;
      },
      attachSharedDisc: async (_id: string, iso: string) => {
        calls.push(`attach ${iso === paths.sharedFilesIsoFile ? 'final' : 'other'}`);
        if (options.failAttach) throw new ProfileError('vbox-failed', 'не вышло');
      },
    },
    checkFolder: async (raw) => {
      calls.push('check');
      return { path: String(raw), bytes: 3 * 1024 ** 3, entries: 7 };
    },
    writeIso: async (folder, out, label) => {
      calls.push(`write ${label}`);
      if (options.failWrite) throw new ProfileError('iso-failed', 'не собралось');
      await writeFile(out, `iso of ${folder}`);
    },
  };
  return { calls, profile, paths, disc: new SharedFilesDisc(deps) };
}

test('передача: профиль работает — отказ до проверки папки и сборки образа', async () => {
  const h = harness({ state: 'running' });
  await assert.rejects(h.disc.send(h.profile, 'D:\\Files'), (e: unknown) => e instanceof ProfileError && e.code === 'profile-running' && /Выключите профиль/.test(e.message));
  assert.deepEqual(h.calls, []);
});

test('передача: порядок — проверка, сборка во временный файл, снятие старого, подмена файла, подключение; метка WORKBAY_FILES', async () => {
  await writeFile(profilePaths(root, 'abc123').sharedFilesIsoFile, 'old');
  const h = harness({ hadDisc: true });
  const message = await h.disc.send(h.profile, 'D:\\Files');
  assert.deepEqual(h.calls, ['check', `write ${SHARED_FILES_ISO_LABEL}`, 'detach', 'attach final']);
  assert.equal(await readFile(h.paths.sharedFilesIsoFile, 'utf8'), 'iso of D:\\Files');
  assert.ok(!existsSync(h.paths.sharedFilesTempIsoFile));
  assert.match(message, /WORKBAY_FILES/);
  assert.match(message, /7/);
});

test('передача: сборка не удалась — прежний диск не тронут, временный файл убран', async () => {
  await writeFile(profilePaths(root, 'abc123').sharedFilesIsoFile, 'old');
  const h = harness({ failWrite: true });
  await assert.rejects(h.disc.send(h.profile, 'D:\\Files'), isError('iso-failed'));
  assert.deepEqual(h.calls, ['check', `write ${SHARED_FILES_ISO_LABEL}`]);
  assert.equal(await readFile(h.paths.sharedFilesIsoFile, 'utf8'), 'old');
  assert.ok(!existsSync(h.paths.sharedFilesTempIsoFile));
});

test('передача: сбой подключения — ошибка наружу, временного файла нет', async () => {
  const h = harness({ failAttach: true });
  await assert.rejects(h.disc.send(h.profile, 'D:\\Files'), isError('vbox-failed'));
  assert.ok(!existsSync(h.paths.sharedFilesTempIsoFile));
});

test('«Убрать диск»: снимает привод, удаляет файл; диска нет — спокойный ответ', async () => {
  await writeFile(profilePaths(root, 'abc123').sharedFilesIsoFile, 'old');
  const withDisc = harness({ hadDisc: true });
  assert.match(await withDisc.disc.remove(withDisc.profile), /убран/);
  assert.ok(!existsSync(withDisc.paths.sharedFilesIsoFile));
  const without = harness({ hadDisc: false });
  assert.match(await without.disc.remove(without.profile), /не подключён/);
});

test('«Убрать диск» у работающего профиля — отказ, файл остаётся', async () => {
  await writeFile(profilePaths(root, 'abc123').sharedFilesIsoFile, 'old');
  const h = harness();
  const deps = (h.disc as unknown as { deps: SharedFilesDeps }).deps;
  Object.assign(deps.vbox, { detachSharedDisc: async () => { throw new ProfileError('profile-running', 'Выключите профиль, чтобы передать файлы.'); } });
  await assert.rejects(h.disc.remove(h.profile), isError('profile-running'));
  assert.ok(existsSync(h.paths.sharedFilesIsoFile));
});
