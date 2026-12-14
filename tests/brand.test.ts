import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppController } from '../src/app-controller.ts';
import { parseExternalLinkInput } from '../src/app-input.ts';
import { AppServer, TOKEN_HEADER } from '../src/app-server.ts';
import { openInBrowser } from '../src/app-window.ts';
import { EXTERNAL_LINKS, externalLinkUrl } from '../src/brand.ts';
import { readAppVersion } from '../src/runtime.ts';
import { brandStrings, fingerprintLine, windowsVersion } from '../build/build-exe.ts';
import { ProfileError } from '../src/errors.ts';
import { ProxyCheckHistory } from '../src/proxy-checks.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageVersion = (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;

test('версия программы читается из package.json', () => {
  assert.equal(readAppVersion(), packageVersion);
  assert.match(readAppVersion(), /^\d+\.\d+\.\d+$/);
});

test('белый список ссылок: telegram, github и страница загрузки Windows 10, адреса зашиты в программу', () => {
  assert.equal(externalLinkUrl('telegram'), 'https://t.me/firstlocal');
  assert.equal(externalLinkUrl('github'), 'https://github.com/firstlocaldev/workbay');
  for (const bad of ['https://evil.example', 'file:///C:/Windows/System32/calc.exe', '', 'TELEGRAM', '__proto__', 'constructor', 'toString', 5, null, undefined, {}, ['github']]) {
    assert.equal(externalLinkUrl(bad), undefined, String(bad));
  }
  assert.equal(externalLinkUrl('windows10'), 'https://www.microsoft.com/software-download/windows10');
  assert.deepEqual(Object.keys(EXTERNAL_LINKS).sort(), ['github', 'telegram', 'windows10']);
});

test('тело «open-link»: одно поле id из белого списка, лишние поля и чужие адреса — отказ', () => {
  assert.deepEqual(parseExternalLinkInput({ id: 'github' }), { url: EXTERNAL_LINKS.github });
  for (const raw of [{ id: 'x' }, { id: 'github', url: 'https://evil.example' }, { url: 'https://evil.example' }, {}, null, 'github', ['github']]) {
    assert.throws(() => parseExternalLinkInput(raw), ProfileError, JSON.stringify(raw));
  }
});

function controller(opened: string[], extra: { noBrowser?: boolean } = {}): AppController {
  return new AppController({
    createDeps: async () => { throw new ProfileError('no-vbox', 'VirtualBox не найден.'); },
    history: new ProxyCheckHistory(path.join(root, 'dist', 'unused-history')),
    pickIso: async () => null,
    pickFolder: async () => null,
    pickImage: async () => null,
    installVirtualBox: async () => 'ok',
    findNearbyImages: async () => [],
    version: '9.8.7',
    ...(extra.noBrowser ? {} : { openExternal: (url: string) => { opened.push(url); } }),
  });
}

test('состояние содержит версию (и при сбое VirtualBox тоже)', async () => {
  const state = await controller([]).state();
  assert.equal(state.version, '9.8.7');
});

test('openLink открывает во внешнем браузере только адрес из белого списка', () => {
  const opened: string[] = [];
  const c = controller(opened);
  assert.deepEqual(c.openLink({ id: 'telegram' }), { ok: true });
  assert.throws(() => c.openLink({ id: 'https://evil.example' }), ProfileError);
  assert.deepEqual(opened, ['https://t.me/firstlocal']);
  assert.throws(() => controller([], { noBrowser: true }).openLink({ id: 'github' }), ProfileError);
});

test('открытие в браузере: rundll32 без окна консоли, адрес — отдельным аргументом (не строкой оболочки)', () => {
  const seen: { command: string; args: readonly string[]; options: Record<string, unknown> }[] = [];
  openInBrowser(EXTERNAL_LINKS.github, (command, args, options) => {
    seen.push({ command, args, options: options as Record<string, unknown> });
    return { unref() {} };
  });
  assert.equal(seen[0]!.command, 'rundll32.exe');
  assert.deepEqual(seen[0]!.args, ['url.dll,FileProtocolHandler', EXTERNAL_LINKS.github]);
  assert.equal(seen[0]!.options['windowsHide'], true);
  assert.notEqual(seen[0]!.options['shell'], true);
});

test('через сервер: open-link требует токен и Origin, принимает только имя из списка', async () => {
  const opened: string[] = [];
  const token = 'b'.repeat(64);
  const server = new AppServer({ api: controller(opened), token, uiDir: path.join(root, 'ui') });
  const port = await server.start();
  const post = (body: unknown, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: '/api/open-link', headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)), ...headers } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); },
    );
    req.on('error', reject);
    req.end(payload);
  });
  try {
    const own = { Origin: `http://127.0.0.1:${port}` };
    assert.equal(await post({ id: 'github' }, own), 403);
    assert.equal(await post({ id: 'github' }, { [TOKEN_HEADER]: token }), 403);
    assert.equal(await post({ id: 'https://evil.example' }, { ...own, [TOKEN_HEADER]: token }), 400);
    assert.equal(await post({ id: 'github' }, { ...own, [TOKEN_HEADER]: token }), 200);
    assert.deepEqual(opened, [EXTERNAL_LINKS.github]);
  } finally {
    await server.stop();
  }
});

test('страница окна: подпись с автором и две кнопки-ссылки без адресов в разметке; версия подставляется скриптом', () => {
  const html = readFileSync(path.join(root, 'ui', 'index.html'), 'utf8');
  assert.match(html, /by firstlocaldev/);
  assert.match(html, /id="about-version"/);
  assert.match(html, /data-link="telegram"/);
  assert.match(html, /data-link="github"/);
  assert.doesNotMatch(html, /t\.me\/|github\.com/);
  assert.doesNotMatch(html, new RegExp(packageVersion.replaceAll('.', '\\.')));
  const dict = JSON.parse(readFileSync(path.join(root, 'ui', 'dict.json'), 'utf8')) as Record<string, string>;
  assert.ok(dict['Откроется в браузере']);
});

test('свойства exe: название, автор, версия из package.json, оригинальное имя', () => {
  assert.deepEqual(windowsVersion('1.0.1'), [1, 0, 1, 0]);
  assert.throws(() => windowsVersion('1.0'));
  assert.throws(() => windowsVersion('1.0.1-beta'));
  const strings = brandStrings(packageVersion);
  assert.equal(strings['ProductName'], 'Workbay');
  assert.equal(strings['FileDescription'], 'Workbay');
  assert.equal(strings['CompanyName'], 'firstlocaldev');
  assert.equal(strings['LegalCopyright'], '© 2026 firstlocaldev');
  assert.equal(strings['OriginalFilename'], 'Workbay.exe');
  assert.equal(strings['FileVersion'], `${packageVersion}.0`);
  assert.equal(strings['ProductVersion'], `${packageVersion}.0`);
});

test('отпечаток: строка «<sha256>  Workbay.exe» в формате sha256sum', () => {
  const sha = createHash('sha256').update('x').digest('hex');
  assert.equal(fingerprintLine(sha), `${sha}  Workbay.exe\n`);
  assert.match(fingerprintLine(sha), /^[0-9a-f]{64} {2}Workbay\.exe\n$/);
});
