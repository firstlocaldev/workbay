import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProfileError } from '../src/errors.ts';
import { isAllowedDownloadUrl } from '../src/gateway-image.ts';
import { createMicrosoftSignatureCheck, createOracleSignatureCheck } from '../src/installer-signature.ts';
import { VCREDIST_ARGS, VCREDIST_URL } from '../src/constants.ts';
import {
  EXIT_CANCELLED, EXIT_NEWER_INSTALLED, EXIT_REBOOT_REQUIRED, VBoxInstaller, findWindowsInstaller, parseLatestVersion, type VBoxInstallerDeps,
} from '../src/virtualbox-installer.ts';

const SUMS = [
  `${'a'.repeat(64)} *Oracle_VirtualBox_Extension_Pack-7.2.22.vbox-extpack`,
  `${'b'.repeat(64)} *VirtualBox-7.2.22-175245-Linux_amd64.run`,
  `${'c'.repeat(64)} *VirtualBox-7.2.22-175245-Win.exe`,
  `${'d'.repeat(64)} *VirtualBox-7.2.22-175245-macOSArm64.dmg`,
].join('\n');

const exists = async (file: string) => access(file).then(() => true, () => false);

interface Setup {
  installer: VBoxInstaller;
  calls: string[];
  urls: string[];
  home: string;
  files: string[];
}

async function setup(options: { ready?: boolean[]; signed?: boolean; code?: number; sumsFail?: boolean; sums?: string; latest?: string; vc?: { installed: boolean; signed?: boolean; code?: number } } = {}): Promise<Setup> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workbay-vbi-'));
  const calls: string[] = [];
  const urls: string[] = [];
  const files: string[] = [];
  const ready = [...(options.ready ?? [false, true])];
  const deps: VBoxInstallerDeps = {
    home,
    isReady: async () => ready.length > 1 ? ready.shift()! : ready[0]!,
    fetchText: async (url) => {
      urls.push(url);
      return url.endsWith('LATEST-STABLE.TXT') ? (options.latest ?? '7.2.22\n') : (options.sums ?? SUMS);
    },
    download: async (url, destination) => {
      urls.push(url);
      calls.push('download');
      files.push(destination);
      const { writeFile } = await import('node:fs/promises');
      await writeFile(destination, 'fake installer');
    },
    verifySha256: async (_file, expected) => {
      calls.push(`sha ${expected.slice(0, 4)}`);
      if (options.sumsFail) throw new ProfileError('hash-mismatch', 'сумма не совпала');
    },
    isSignedByOracle: async () => {
      calls.push('signature');
      return options.signed ?? true;
    },
    runElevated: async (file, args) => {
      calls.push(`run ${path.basename(file)} ${args.join(' ')}`);
      return path.basename(file) === 'vc_redist.x64.exe' ? (options.vc?.code ?? 0) : (options.code ?? 0);
    },
    ...(options.vc ? {
      isVcRuntimeInstalled: async () => options.vc!.installed,
      isSignedByMicrosoft: async () => { calls.push('ms-signature'); return options.vc!.signed ?? true; },
    } : {}),
  };
  return { installer: new VBoxInstaller(deps), calls, urls, home, files };
}

const failsWith = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof ProfileError && error.code === code, code);

test('версия: принимается только 7.x.y, всё остальное — отказ', () => {
  assert.equal(parseLatestVersion('7.2.22\n'), '7.2.22');
  for (const bad of ['', '8.0.1', '6.1.50', '7.2', '7.2.22; calc', '<html>7.2.22</html>', '7.2.22\n7.2.23', '7.2.22-beta', '../7.2.22']) {
    assert.throws(() => parseLatestVersion(bad), (error: unknown) => error instanceof ProfileError && error.code === 'vbox-download', bad);
  }
});

test('SHA256SUMS: берётся установщик Windows именно этой версии, адрес — официальный сервер', () => {
  const found = findWindowsInstaller('7.2.22', SUMS);
  assert.equal(found.fileName, 'VirtualBox-7.2.22-175245-Win.exe');
  assert.equal(found.sha256, 'c'.repeat(64));
  assert.equal(found.url, 'https://download.virtualbox.org/virtualbox/7.2.22/VirtualBox-7.2.22-175245-Win.exe');
  assert.ok(isAllowedDownloadUrl(found.url));
});

test('SHA256SUMS: чужая версия, чужое имя и имена с путями не подходят', () => {
  const sum = 'e'.repeat(64);
  for (const line of [
    `${sum} *VirtualBox-7.2.21-175000-Win.exe`,
    `${sum} *..\\VirtualBox-7.2.22-1-Win.exe`,
    `${sum} *../VirtualBox-7.2.22-1-Win.exe`,
    `${sum} *evil-VirtualBox-7.2.22-1-Win.exe`,
    `${sum} *VirtualBox-7.2.22-1-Win.exe.bat`,
    `${sum} *VirtualBox-7.2.22-abc-Win.exe`,
    `${'z'.repeat(64)} *VirtualBox-7.2.22-1-Win.exe`,
    `${sum.slice(0, 40)} *VirtualBox-7.2.22-1-Win.exe`,
  ]) {
    assert.throws(() => findWindowsInstaller('7.2.22', line), (error: unknown) => error instanceof ProfileError && error.code === 'vbox-download', line);
  }
});

test('адрес: только https и официальный хост Oracle, без порта и чужих поддоменов', () => {
  assert.ok(isAllowedDownloadUrl('https://download.virtualbox.org/virtualbox/LATEST-STABLE.TXT'));
  for (const bad of [
    'http://download.virtualbox.org/virtualbox/LATEST-STABLE.TXT',
    'https://download.virtualbox.org.evil.example/x',
    'https://evil.example/download.virtualbox.org',
    'https://download.virtualbox.org:8443/x',
    'https://user:pass@download.virtualbox.org/x',
    'https://www.virtualbox.org/x',
  ]) assert.equal(isAllowedDownloadUrl(bad), false, bad);
});

test('установка: порядок — версия, суммы, скачать, сумма, подпись, запуск; установщик удалён', async () => {
  const s = await setup();
  const message = await s.installer.install();
  assert.match(message, /7\.2\.22 установлен/);
  assert.deepEqual(s.calls, ['download', 'sha cccc', 'signature', 'run VirtualBox-7.2.22-175245-Win.exe --silent']);
  for (const url of s.urls) assert.ok(isAllowedDownloadUrl(url), url);
  assert.deepEqual(s.urls, [
    'https://download.virtualbox.org/virtualbox/LATEST-STABLE.TXT',
    'https://download.virtualbox.org/virtualbox/7.2.22/SHA256SUMS',
    'https://download.virtualbox.org/virtualbox/7.2.22/VirtualBox-7.2.22-175245-Win.exe',
  ]);
  assert.equal(await exists(s.files[0]!), false, 'установщик не удалён');
  await rm(s.home, { recursive: true, force: true });
});

test('установка: VirtualBox уже есть — ничего не скачивается и не запускается', async () => {
  const s = await setup({ ready: [true] });
  assert.match(await s.installer.install(), /уже установлен/);
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.urls, []);
});

test('установка: подпись не Oracle — установщик не запускается и удаляется', async () => {
  const s = await setup({ signed: false });
  await failsWith(s.installer.install(), 'vbox-signature');
  assert.deepEqual(s.calls, ['download', 'sha cccc', 'signature']);
  assert.equal(await exists(s.files[0]!), false);
});

test('установка: сумма файла не совпала — ни подписи, ни запуска', async () => {
  const s = await setup({ sumsFail: true });
  await failsWith(s.installer.install(), 'hash-mismatch');
  assert.deepEqual(s.calls, ['download', 'sha cccc']);
  assert.equal(await exists(s.files[0]!), false);
});

test('установка: неожиданная версия на сервере — ничего не качается', async () => {
  const s = await setup({ latest: '8.0.0' });
  await failsWith(s.installer.install(), 'vbox-download');
  assert.deepEqual(s.calls, []);
});

test('установка: в SHA256SUMS нет установщика Windows — отказ до скачивания', async () => {
  const s = await setup({ sums: `${'a'.repeat(64)} *VirtualBox-7.2.22-175245-OSX.dmg` });
  await failsWith(s.installer.install(), 'vbox-download');
  assert.deepEqual(s.calls, []);
});

test('установка: «Нет» в окне Windows, сбой установщика, перезагрузка', async () => {
  const cancelled = await setup({ code: EXIT_CANCELLED });
  await failsWith(cancelled.installer.install(), 'vbox-cancelled');
  const failed = await setup({ code: 5 });
  await failsWith(failed.installer.install(), 'vbox-install-failed');
  const reboot = await setup({ code: EXIT_REBOOT_REQUIRED });
  assert.match(await reboot.installer.install(), /перезагрузите/);
});

test('установка: код 0, но VirtualBox так и не найден — понятная ошибка', async () => {
  const s = await setup({ ready: [false] });
  await failsWith(s.installer.install(), 'vbox-install-failed');
});

test('проверка подписи: действительная подпись нужного издателя — да; чужой издатель, недействительная, пусто — нет', async () => {
  const reader = (status: string, subject: string) => async () => ({ status, subject });
  assert.equal(await createOracleSignatureCheck(reader('Valid', 'CN="Oracle America, Inc.", O="Oracle America, Inc.", L=Redwood City, S=California, C=US'))('x.exe'), true);
  assert.equal(await createOracleSignatureCheck(reader('Valid', 'CN=Evil, O="Oracle America, Inc. Fake", C=US'))('x.exe'), false);
  assert.equal(await createOracleSignatureCheck(reader('HashMismatch', 'O="Oracle America, Inc."'))('x.exe'), false);
  assert.equal(await createOracleSignatureCheck(reader('NotSigned', ''))('x.exe'), false);
  assert.equal(await createMicrosoftSignatureCheck(reader('Valid', 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond'))('x.exe'), true);
  assert.equal(await createMicrosoftSignatureCheck(reader('Valid', 'O="Oracle America, Inc."'))('x.exe'), false);
});

test('Visual C++: нет на ПК — скачивается у Microsoft, подпись, тихая установка, потом VirtualBox', async () => {
  const s = await setup({ vc: { installed: false } });
  await s.installer.install();
  assert.ok(s.urls.includes(VCREDIST_URL));
  assert.ok(isAllowedDownloadUrl(VCREDIST_URL));
  assert.ok(isAllowedDownloadUrl('https://download.visualstudio.microsoft.com/download/pr/x/vc_redist.x64.exe'));
  assert.equal(isAllowedDownloadUrl('https://download.microsoft.com.evil.example/x'), false);
  assert.deepEqual(VCREDIST_ARGS, ['/install', '/quiet', '/norestart']);
  const order = s.calls.filter((c) => c === 'ms-signature' || c.startsWith('run '));
  assert.deepEqual(order, ['ms-signature', `run vc_redist.x64.exe ${VCREDIST_ARGS.join(' ')}`, 'run VirtualBox-7.2.22-175245-Win.exe --silent']);
});

test('Visual C++: уже стоит — не скачивается и не запускается', async () => {
  const s = await setup({ vc: { installed: true } });
  await s.installer.install();
  assert.ok(!s.urls.includes(VCREDIST_URL));
  assert.ok(!s.calls.some((c) => c.includes('vc_redist')));
});

test('Visual C++: подпись не Microsoft — не запускается, VirtualBox тоже; «Нет» в окне Windows; сбой; новее уже стоит — успех; перезагрузка — в итоговом тексте', async () => {
  const bad = await setup({ vc: { installed: false, signed: false } });
  await failsWith(bad.installer.install(), 'vcredist-signature');
  assert.ok(!bad.calls.some((c) => c.startsWith('run ')));
  await failsWith((await setup({ vc: { installed: false, code: EXIT_CANCELLED } })).installer.install(), 'vbox-cancelled');
  await failsWith((await setup({ vc: { installed: false, code: 1603 } })).installer.install(), 'vcredist-failed');
  const newer = await setup({ vc: { installed: false, code: EXIT_NEWER_INSTALLED } });
  assert.doesNotMatch(await newer.installer.install(), /перезагруз/);
  const reboot = await setup({ vc: { installed: false, code: EXIT_REBOOT_REQUIRED } });
  assert.match(await reboot.installer.install(), /перезагруз/);
});
