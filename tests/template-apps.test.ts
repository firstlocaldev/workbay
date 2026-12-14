import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, open, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createSignatureReader, isSignedBy, subjectOrganizations, type SignatureInfo } from '../src/authenticode.ts';
import { TEMPLATE_DEFAULT_VM_NAME, TEMPLATE_NAME_ENV, WALLPAPER_MAX_BYTES } from '../src/constants.ts';
import { ProfileError } from '../src/errors.ts';
import { DESKTOP_SHORTCUTS_KEPT, hostAllowed, InstallerProvider, TEMPLATE_APPS, type TemplateApp } from '../src/template-apps.ts';
import { buildGuestSetupScript, buildTaskbarLayoutXml, CHROME_INITIAL_PREFERENCES, CHROME_POLICIES, DEFAULT_USER_VALUES, FIREFOX_POLICIES } from '../src/template-guest-script.ts';
import { buildTemplatePostInstallScript, REMOVED_APP_PACKAGES } from '../src/template-script.ts';
import { TemplateBuilder, type TemplateBuilderDeps } from '../src/template.ts';
import { VBoxOrchestrator } from '../src/vbox.ts';
import { nextFreePort, parseMachineReadable } from '../src/vbox-parse.ts';
import { findWallpaper } from '../src/wallpaper.ts';
import { FakeVBoxRunner, showVmInfo } from './helpers/fake-vbox.ts';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'workbay-apps-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const code = (c: string) => (e: unknown) => e instanceof ProfileError && e.code === c;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

// ---- данные о программах ----

test('программы: Firefox, Chrome, Telegram, 7-Zip, VLC, Node.js, Python, TaskbarX; адреса https на свои хосты, у каждой есть способ проверки', () => {
  assert.deepEqual(TEMPLATE_APPS.map((a) => a.id), ['firefox', 'chrome', 'telegram', '7zip', 'vlc', 'vscode', 'git', 'nodejs', 'python', 'github-desktop', 'taskbarx']);
  assert.equal(new Set(TEMPLATE_APPS.map((a) => a.fileName)).size, TEMPLATE_APPS.length);
  for (const app of TEMPLATE_APPS) {
    const url = new URL(app.url);
    assert.equal(url.protocol, 'https:', app.id);
    assert.ok(hostAllowed(url.hostname, app.allowedHosts), `${app.id}: адрес вне своих хостов`);
    if (app.allowedHosts.includes('*')) assert.equal(app.trust.kind, 'signature', `${app.id}: любые зеркала — только под защитой подписи`);
    assert.match(app.fileName, /^[a-z0-9][a-z0-9._-]{0,40}$/);
    if (app.trust.kind === 'sha256') assert.match(app.trust.sha256, /^[0-9a-f]{64}$/, app.id);
    else assert.ok(app.trust.organization.length > 3, app.id);
  }
  const trust = Object.fromEntries(TEMPLATE_APPS.map((a) => [a.id, a.trust.kind === 'signature' ? a.trust.organization : 'sha256']));
  assert.deepEqual(trust, { firefox: 'Mozilla Corporation', chrome: 'Google LLC', telegram: 'Telegram FZ-LLC', '7zip': 'sha256', vlc: 'VideoLAN', vscode: 'Microsoft Corporation', git: 'Johannes Schindelin', 'github-desktop': 'GitHub, Inc.', nodejs: 'sha256', python: 'sha256', taskbarx: 'sha256' });
});

// ---- подпись ----

test('издатель: сравнивается организация целиком, а не вхождение подстроки', () => {
  const real = 'CN=Mozilla Corporation, O=Mozilla Corporation, L=Mountain View, S=California, C=US';
  assert.deepEqual(subjectOrganizations(real), ['Mozilla Corporation']);
  assert.deepEqual(subjectOrganizations('CN=x, O="Telegram FZ-LLC", C=AE'), ['Telegram FZ-LLC']);
  assert.ok(isSignedBy({ status: 'Valid', subject: real }, 'Mozilla Corporation'));
  assert.ok(!isSignedBy({ status: 'Valid', subject: 'CN=Mozilla Corporation Fake, O=Evil Mozilla Corporation Fake, C=US' }, 'Mozilla Corporation'));
  assert.ok(!isSignedBy({ status: 'Valid', subject: 'CN=Mozilla Corporation, O=Someone Else, C=US' }, 'Mozilla Corporation'), 'CN не считается');
  for (const status of ['NotSigned', 'HashMismatch', 'NotTrusted', 'UnknownError']) {
    assert.ok(!isSignedBy({ status, subject: real }, 'Mozilla Corporation'), status);
  }
});

test('подпись настоящим Windows: неподписанный файл — NotSigned; системный файл Windows — Valid', async () => {
  const read = createSignatureReader();
  const plain = path.join(root, 'plain.exe');
  await writeFile(plain, 'not an executable at all');
  assert.notEqual((await read(plain)).status, 'Valid');
  const notepad = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'notepad.exe');
  if (existsSync(notepad)) assert.equal((await read(notepad)).status, 'Valid');
  // Путь со странными символами не ломает скрипт (идёт через stdin, не в тексте скрипта).
  const odd = path.join(root, "o'd $(x) `y` Ж.exe");
  await writeFile(odd, 'x');
  assert.notEqual((await read(odd)).status, 'Valid');
});

// ---- скачивание и проверка ----

interface Harness {
  provider: InstallerProvider;
  cacheDir: string;
  fetched: string[];
  signatureReads: string[];
}

function bodyOf(text: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(text === '' ? null : text, { status, headers });
}

async function harness(
  apps: readonly TemplateApp[],
  routes: Record<string, () => Response>,
  signature: SignatureInfo | ((file: string) => SignatureInfo) = { status: 'Valid', subject: 'CN=x, O=Test Org, C=US' },
  extra: { now?: () => number; cacheDir?: string } = {},
): Promise<Harness> {
  const cacheDir = extra.cacheDir ?? (await mkdtemp(path.join(root, 'cache-')));
  const fetched: string[] = [];
  const signatureReads: string[] = [];
  const fakeFetch = (async (input: URL | string) => {
    const url = String(input);
    fetched.push(url);
    const route = routes[url];
    if (!route) throw new Error(`unexpected ${url}`);
    return route();
  }) as typeof fetch;
  const provider = new InstallerProvider({
    cacheDir,
    apps,
    fetch: fakeFetch,
    readSignature: async (file) => {
      signatureReads.push(path.basename(file));
      return typeof signature === 'function' ? signature(file) : signature;
    },
    ...(extra.now ? { now: extra.now } : {}),
  });
  return { provider, cacheDir, fetched, signatureReads };
}

const signedApp = (over: Partial<TemplateApp> = {}): TemplateApp => ({
  id: 't', title: 'Тест', group: 'system', label: { en: 'Test', ru: 'Тест' }, fileName: 't-setup.exe', url: 'https://dl.example.com/t.exe', allowedHosts: ['dl.example.com', '.cdn.example.com'],
  trust: { kind: 'signature', organization: 'Test Org' }, guest: { program: '{file}', args: '/S' }, installedPaths: ['%ProgramFiles%\\T\\t.exe'], ...over,
});

test('скачивание: подписанный установщик попадает в кэш без остатков .part; перенаправление на свой хост разрешено', async () => {
  const h = await harness([signedApp()], {
    'https://dl.example.com/t.exe': () => bodyOf('', 302, { location: 'https://files.cdn.example.com/real.exe' }),
    'https://files.cdn.example.com/real.exe': () => bodyOf('MZ-installer'),
  });
  const [item] = await h.provider.ensureAll();
  assert.equal(await readFile(item!.filePath, 'utf8'), 'MZ-installer');
  assert.ok(!existsSync(path.join(h.cacheDir, 't-setup.part.exe')));
  assert.deepEqual(h.fetched, ['https://dl.example.com/t.exe', 'https://files.cdn.example.com/real.exe']);
});

test('подмена: чужой издатель, не подписан, битая подпись — отказ, файл не остаётся', async () => {
  for (const sig of [
    { status: 'Valid', subject: 'CN=x, O=Evil Test Org, C=US' },
    { status: 'NotSigned', subject: '' },
    { status: 'HashMismatch', subject: 'CN=x, O=Test Org, C=US' },
    { status: 'NotTrusted', subject: 'CN=x, O=Test Org, C=US' },
  ]) {
    const h = await harness([signedApp()], { 'https://dl.example.com/t.exe': () => bodyOf('fake') }, sig);
    await assert.rejects(h.provider.ensureAll(), code('installer-signature'), sig.status);
    assert.deepEqual(await readdir(h.cacheDir), [], 'ни установщика, ни .part');
  }
});

test('закреплённый SHA-256 (7-Zip, TaskbarX): совпал — принят, не совпал — отказ и файл удалён; подпись при этом не читается', async () => {
  const good = signedApp({ id: 'z', fileName: 'z.exe', trust: { kind: 'sha256', sha256: sha('payload') } });
  const ok = await harness([good], { 'https://dl.example.com/t.exe': () => bodyOf('payload') });
  assert.equal((await ok.provider.ensureAll()).length, 1);
  assert.deepEqual(ok.signatureReads, []);
  const bad = await harness([good], { 'https://dl.example.com/t.exe': () => bodyOf('payload-tampered') });
  await assert.rejects(bad.provider.ensureAll(), code('installer-hash'));
  assert.ok(!existsSync(path.join(bad.cacheDir, 'z.exe')));
});

test('скачивание: перенаправление на чужой хост, на http, цикл перенаправлений — отказ', async () => {
  const routes: Array<[string, Record<string, () => Response>, string]> = [
    ['чужой хост', { 'https://dl.example.com/t.exe': () => bodyOf('', 302, { location: 'https://evil.example.org/t.exe' }) }, 'installer-host'],
    ['http', { 'https://dl.example.com/t.exe': () => bodyOf('', 302, { location: 'http://dl.example.com/t.exe' }) }, 'installer-host'],
    ['локальный адрес', { 'https://dl.example.com/t.exe': () => bodyOf('', 301, { location: 'https://127.0.0.1/t.exe' }) }, 'installer-host'],
    ['цикл', { 'https://dl.example.com/t.exe': () => bodyOf('', 302, { location: 'https://dl.example.com/t.exe' }) }, 'installer-download'],
    ['без Location', { 'https://dl.example.com/t.exe': () => bodyOf('', 302) }, 'installer-download'],
  ];
  for (const [label, map, errorCode] of routes) {
    const h = await harness([signedApp()], map);
    await assert.rejects(h.provider.ensureAll(), code(errorCode), label);
  }
  // Подмена самого адреса приложения (не https) тоже не проходит.
  const insecure = await harness([signedApp({ url: 'http://dl.example.com/t.exe' })], {});
  await assert.rejects(insecure.provider.ensureAll(), code('installer-host'));
});

test('скачивание: ошибка сайта, пустой файл, сбой сети, слишком большой файл — понятные ошибки', async () => {
  const cases: Array<[string, () => Response, string]> = [
    ['404', () => bodyOf('', 404), 'installer-download'],
    ['пустой', () => bodyOf('', 200), 'installer-download'],
    ['огромный по заголовку', () => bodyOf('x', 200, { 'content-length': String(10 * 1024 * 1024 * 1024) }), 'installer-size'],
  ];
  for (const [label, route, errorCode] of cases) {
    const h = await harness([signedApp()], { 'https://dl.example.com/t.exe': route });
    await assert.rejects(h.provider.ensureAll(), code(errorCode), label);
  }
  const net = await harness([signedApp()], {});
  await assert.rejects(net.provider.ensureAll(), code('installer-download'));
});

test('кэш: свежий проверенный файл не качается заново; подменённый в кэше — удаляется и качается снова; устаревший — качается', async () => {
  const cacheDir = await mkdtemp(path.join(root, 'cache-'));
  const routes = { 'https://dl.example.com/t.exe': () => bodyOf('fresh') };
  const first = await harness([signedApp()], routes, undefined, { cacheDir });
  await first.provider.ensureAll();
  const second = await harness([signedApp()], routes, undefined, { cacheDir });
  await second.provider.ensureAll();
  assert.deepEqual(second.fetched, [], 'взято из кэша');
  // Подмена в кэше: подпись больше не проходит.
  const tampered = await harness([signedApp()], routes, (file) => (path.basename(file).includes('.part') ? { status: 'Valid', subject: 'O=Test Org' } : { status: 'HashMismatch', subject: 'O=Test Org' }), { cacheDir });
  await tampered.provider.ensureAll();
  assert.equal(tampered.fetched.length, 1);
  // Устарел.
  const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
  await utimes(path.join(cacheDir, 't-setup.exe'), old, old);
  const stale = await harness([signedApp()], routes, undefined, { cacheDir });
  await stale.provider.ensureAll();
  assert.equal(stale.fetched.length, 1);
});

// ---- обои ----

test('обои: нет файла — undefined; настоящий JPEG/PNG принимается', async () => {
  const empty = await mkdtemp(path.join(root, 'w-'));
  assert.equal(await findWallpaper(empty), undefined);
  const jpg = await mkdtemp(path.join(root, 'w-'));
  await writeFile(path.join(jpg, 'wallpaper.jpg'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)]));
  assert.equal((await findWallpaper(jpg))?.isoName, 'wallpaper.jpg');
  const png = await mkdtemp(path.join(root, 'w-'));
  await writeFile(path.join(png, 'wallpaper.png'), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)]));
  assert.equal((await findWallpaper(png))?.isoName, 'wallpaper.png');
});

test('обои: PNG под именем .jpg принимается и получает расширение .png', async () => {
  const dir = await mkdtemp(path.join(root, 'w-'));
  await writeFile(path.join(dir, 'wallpaper.jpg'), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)]));
  const found = await findWallpaper(dir);
  assert.equal(found?.isoName, 'wallpaper.png');
  assert.equal(found?.filePath, path.join(dir, 'wallpaper.jpg'));
});

test('обои: не картинка под видом .jpg/.png, gif, пустой, больше 20 МБ, папка — понятная ошибка', async () => {
  const cases: Array<[string, string, Buffer | 'dir']> = [
    ['текст', 'wallpaper.jpg', Buffer.from('<script>alert(1)</script>')],
    ['exe', 'wallpaper.png', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100)])],
    ['gif под .jpg', 'wallpaper.jpg', Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(100)])],
    ['пустой', 'wallpaper.jpg', Buffer.alloc(0)],
    ['слишком большой', 'wallpaper.jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(WALLPAPER_MAX_BYTES)])],
    ['папка', 'wallpaper.jpg', 'dir'],
  ];
  for (const [label, name, content] of cases) {
    const dir = await mkdtemp(path.join(root, 'w-'));
    if (content === 'dir') await mkdir(path.join(dir, name));
    else await writeFile(path.join(dir, name), content);
    await assert.rejects(findWallpaper(dir), code('bad-wallpaper'), label);
  }
});

// ---- скрипты гостя ----

test('скрипт гостя: только ASCII (иначе PowerShell 5.1 прочтёт в ANSI), CRLF, ничего не качает', () => {
  for (const script of [buildGuestSetupScript(), buildGuestSetupScript({ wallpaperName: 'wallpaper.jpg' })]) {
    assert.ok(!/[^\x00-\x7f]/.test(script));
    assert.ok(/\r\n/.test(script) && !/[^\r]\n/.test(script));
    // Адреса поисковика Chrome пишутся в политику, а не скачиваются: их убираем из проверки.
    const withoutSearchUrls = script.replace(/'https:\/\/www\.google\.com\/(?:search\?q|complete\/search\?output=chrome&q)=\{searchTerms\}'/g, "''");
    assert.ok(!/https?:|Invoke-WebRequest|DownloadFile|bitsadmin|curl|wget/i.test(withoutSearchUrls));
  }
});

test('скрипт гостя: программы, Firefox по умолчанию через DISM, ярлыки, тёмная тема и панель задач в кусте Default', () => {
  const script = buildGuestSetupScript({ wallpaperName: 'wallpaper.jpg' });
  for (const app of TEMPLATE_APPS) assert.ok(script.includes(`Id='${app.id}'`), app.id);
  for (const needle of ['Import-DefaultAppAssociations', 'FirefoxHTML-', 'FirefoxURL-', '"http"', 'NTUSER.DAT', 'Expand-Archive']) {
    assert.ok(script.includes(needle.replace('"http"', "'http'")), needle);
  }
  const hive = Object.fromEntries(DEFAULT_USER_VALUES.map((v) => [`${v.key.split('\\').pop()}/${v.name}`, v.data]));
  assert.equal(hive['Personalize/AppsUseLightTheme'], '0');
  assert.equal(hive['Personalize/SystemUsesLightTheme'], '0');
  assert.equal(hive['Search/SearchboxTaskbarMode'], '1', 'поиск только значком');
  assert.equal(hive['Personalize/EnableTransparency'], '1');
  assert.equal(hive['{645FF040-5081-101B-9F08-00AA002F954E}/(default)'], 'Recycle Bin', 'Корзина по-английски, как у владельца');
  assert.equal(hive['Advanced/TaskbarGlomLevel'], '0', 'кнопки без подписей');
  assert.equal(hive['Advanced/TaskbarSmallIcons'], '0');
  assert.equal(hive['Advanced/ShowTaskViewButton'], '0');
  assert.equal(hive['Feeds/ShellFeedsTaskbarViewMode'], '2');
  assert.equal(hive['People/PeopleBand'], '0');
  assert.equal(hive['PenWorkspace/PenWorkspaceButtonDesiredVisibility'], '0');
  assert.equal(hive['1.7/TipbandDesiredVisibility'], '0');
  assert.equal(hive['Explorer/HideSCAMeetNow'], '1');
  assert.ok(hive['Run/TaskbarX']?.includes('TaskbarX.exe'), 'центрирование значков у каждого пользователя при входе');
  assert.ok(!DEFAULT_USER_VALUES.some((v) => /Accent|ColorPrevalence/i.test(v.name)), 'цвет акцента не трогаем');
});

test('скрипт гостя: пояс, язык, регион, раскладки НЕ трогаются; Firefox без расширений и настроек отпечатка', () => {
  const everything = buildGuestSetupScript({ wallpaperName: 'wallpaper.png' }) + buildTemplatePostInstallScript() + JSON.stringify(DEFAULT_USER_VALUES);
  assert.ok(!/tzutil|TimeZone|Set-WinUser|Set-Culture|Set-WinSystemLocale|Set-WinHomeLocation|Control Panel\\International|LocaleName|GeoId|resistFingerprinting|user\.js|prefs\.js|extensions/i.test(everything));
});

test('скрипт гостя: браузеры открываются чисто (policies.json Firefox, initial_preferences и политики Chrome)', () => {
  const script = buildGuestSetupScript();
  assert.ok(script.includes('policies.json') && script.includes('SkipTermsOfUse'));
  assert.ok(script.includes('initial_preferences') && script.includes('master_preferences') && script.includes('skip_first_run_ui'));
  assert.ok(script.includes("'%ProgramFiles%\\Mozilla Firefox\\distribution'") && script.includes("'%ProgramFiles%\\Google\\Chrome\\Application'"));
  const embedded = [...script.matchAll(/-Value '(\{.*?\})'(?: \}|;)/g)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>);
  assert.equal(embedded.length, 2, 'JSON Firefox и Chrome валидны');
  assert.deepEqual(embedded[0], JSON.parse(JSON.stringify(FIREFOX_POLICIES)));
  assert.equal(FIREFOX_POLICIES.policies.DontCheckDefaultBrowser, true);
  assert.equal(FIREFOX_POLICIES.policies.OverrideFirstRunPage, '');
  assert.equal(CHROME_INITIAL_PREFERENCES.distribution.make_chrome_default, false);
  assert.equal(CHROME_POLICIES.DefaultBrowserSettingEnabled, 0);
  assert.ok(!('BrowserSignin' in CHROME_POLICIES) && !script.includes('BrowserSignin'), 'вход в аккаунт Chrome остаётся доступен');
  assert.ok(script.includes("$failed += 'firefox-policies'") && script.includes("$failed += 'chrome-preferences'"));
  assert.ok(DESKTOP_SHORTCUTS_KEPT.includes('Google Chrome'), 'ярлык Chrome на столе создаём сами, поэтому свой от установщика не нужен');
});

test('скрипт гостя: обои — только если есть файл; путь и тип из константы', () => {
  assert.ok(buildGuestSetupScript().includes("Log 'no custom wallpaper'"));
  const withWall = buildGuestSetupScript({ wallpaperName: 'wallpaper.png' });
  assert.ok(withWall.includes("'wallpaper.png'") && withWall.includes("SetHive 'Control Panel\\Desktop' 'Wallpaper'"));
  assert.ok(!buildGuestSetupScript().includes('Control Panel\\Desktop'));
});

test('скрипт гостя: значения с кавычкой или не-ASCII отвергаются, а не вставляются в скрипт', () => {
  const evil: TemplateApp = { id: 'x', title: 'x', group: 'system', label: { en: 'x', ru: 'x' }, fileName: "x'; calc; '.exe", url: 'https://a.example/x', allowedHosts: [], trust: { kind: 'sha256' as const, sha256: 'a'.repeat(64) }, guest: { program: '{file}', args: '/S' }, installedPaths: ['C:\\x.exe'] };
  assert.doesNotThrow(() => buildGuestSetupScript({ apps: [evil] }), 'одинарная кавычка экранируется удвоением');
  assert.ok(buildGuestSetupScript({ apps: [evil] }).includes("x''; calc; ''.exe"));
  assert.throws(() => buildGuestSetupScript({ apps: [{ ...evil, installedPaths: ['C:\\Файл.exe'] }] }));
  assert.throws(() => buildGuestSetupScript({ apps: [{ ...evil, id: 'a\nb' }] }));
});

test('панель задач: закреплены Проводник, VS Code, Firefox, Telegram; Edge, магазин, Chrome не закреплены', () => {
  const xml = buildTaskbarLayoutXml();
  const taskbar = xml.slice(xml.indexOf('<taskbar:TaskbarPinList>'), xml.indexOf('</taskbar:TaskbarPinList>'));
  assert.ok(taskbar.includes('Microsoft.Windows.Explorer'));
  for (const name of ['Visual Studio Code.lnk', 'Firefox.lnk', 'Telegram.lnk']) assert.ok(taskbar.includes(name), name);
  assert.ok(!/Edge|Store|Chrome/i.test(taskbar));
  assert.ok(xml.includes('PinListPlacement="Replace"'));
});

test('Пуск: две группы маленьких плиток 1x1 без названий, ширина 8 (программы и система), без рекламных плиток, раскладка не заблокирована', () => {
  const xml = buildTaskbarLayoutXml();
  const start = xml.slice(xml.indexOf('<StartLayoutCollection>'), xml.indexOf('</StartLayoutCollection>'));
  assert.equal((start.match(/<start:Group /g) ?? []).length, 2);
  for (const name of ['Firefox.lnk', 'Google Chrome.lnk', 'Telegram.lnk', 'VLC.lnk', '7-Zip.lnk', 'Visual Studio Code.lnk', 'GitHub Desktop.lnk', 'Microsoft.Windows.Explorer', 'immersivecontrolpanel', 'Microsoft.WindowsStore']) {
    assert.ok(start.includes(name), name);
  }
  assert.ok(!/Git\.lnk|TaskbarX|Edge/i.test(start));
  assert.ok(!/LayoutCustomizationRestrictionType/.test(xml), 'пользователь может менять плитки');
  assert.ok((start.match(/Size="1x1"/g) ?? []).length === 10 && !/Size="(2x2|4x2|4x4)"/.test(start), 'все плитки маленькие');
  assert.equal((start.match(/<start:Group Name="">/g) ?? []).length, 2, 'группы без названий');
  assert.ok(xml.includes('StartTileGroupCellWidth="8"') && xml.includes('GroupCellWidth="8"'));
  assert.ok(!/Column="(8|9|\d\d)"/.test(start), 'плитки в пределах ширины 8');
  // Плитки не накладываются: у каждой своя клетка в группе.
  for (const group of start.split('<start:Group ').slice(1)) {
    const cells = [...group.matchAll(/Column="(\d+)" Row="(\d+)"/g)].map((m) => `${m[1]},${m[2]}`);
    assert.equal(new Set(cells).size, cells.length);
  }
});

test('Telegram: переносится из папки временного пользователя в Program Files, всем пользователям даётся изменение (самообновление)', () => {
  const telegram = TEMPLATE_APPS.find((a) => a.id === 'telegram')!;
  assert.deepEqual(telegram.relocate, { from: '%APPDATA%\\Telegram Desktop', to: '%ProgramFiles%\\Telegram Desktop' });
  assert.deepEqual(telegram.installedPaths, ['%ProgramFiles%\\Telegram Desktop\\Telegram.exe']);
  const script = buildGuestSetupScript();
  assert.ok(script.includes("RelocateFrom='%APPDATA%\\Telegram Desktop'"));
  assert.ok(script.includes('icacls.exe') && script.includes('S-1-5-32-545'));
  assert.ok(!/Users\\Default\\AppData\\Roaming/.test(script), 'копия в профиль Default больше не делается: ярлык вёл бы на путь временного пользователя');
  assert.ok(TEMPLATE_APPS.every((a) => !('perUserFolder' in a)));
});

test('программы: у каждой с плиткой или ярлыком — свой ярлык «Пуск», Git и TaskbarX без значков; проверка установки по любому из путей', () => {
  const script = buildGuestSetupScript();
  for (const app of TEMPLATE_APPS) assert.ok((app.installedPaths.length > 0 || app.installedProgram) && script.includes(`Id='${app.id}'`), app.id);
  const named = TEMPLATE_APPS.filter((a) => a.startMenuName).map((a) => a.id);
  assert.deepEqual(named, ['firefox', 'chrome', 'telegram', '7zip', 'vlc', 'vscode', 'github-desktop']);
  const desktop = TEMPLATE_APPS.find((a) => a.id === 'github-desktop')!;
  assert.equal(desktop.installedProgram, 'GitHub Desktop Deployment Tool', 'MSI ставит развёртыватель, сама программа появится при первом входе');
  assert.ok(desktop.shortcutTarget?.startsWith('%LOCALAPPDATA%'));
  assert.ok(script.includes('function FirstExisting') && script.includes('function MakeLink'));
});

test('Chrome: в ярлыках флаг без экрана выбора поисковика; у остальных программ аргументов у ярлыка нет', () => {
  const chrome = TEMPLATE_APPS.find((a) => a.id === 'chrome')!;
  assert.equal(chrome.shortcutArguments, '--disable-search-engine-choice-screen');
  assert.deepEqual(TEMPLATE_APPS.filter((a) => a.shortcutArguments).map((a) => a.id), ['chrome']);
  const script = buildGuestSetupScript();
  assert.ok(script.includes("LinkArgs='--disable-search-engine-choice-screen'"));
  assert.ok(script.includes('$lnk.Arguments = $linkArgs'), 'аргументы ставятся в ярлык, который ведёт прямо на программу');
});

test('скрипт шаблона: политики — без телеметрии и рекламы, обновления не выключены, а только без автоустановки и автоперезагрузки', () => {
  const script = buildTemplatePostInstallScript();
  assert.match(script, /WindowsUpdate\\AU" \/v NoAutoUpdate \/t REG_DWORD \/d 0 /);
  assert.match(script, /WindowsUpdate\\AU" \/v AUOptions \/t REG_DWORD \/d 2 /);
  assert.match(script, /WindowsUpdate\\AU" \/v NoAutoRebootWithLoggedOnUsers \/t REG_DWORD \/d 1 /);
  assert.ok(!/NoAutoUpdate \/t REG_DWORD \/d 1/.test(script), 'обновления насовсем не выключаем');
  assert.ok(!/AutoDownload/.test(script), 'автообновление программ магазина остаётся штатным');
  for (const needle of ['AllowTelemetry', 'LetAppsRunInBackground', 'EnableFeeds', 'DisableFileSyncNGSC', 'HideSCAMeetNow', 'CreateDesktopShortcutDefault', 'NoStartMenuMorePrograms', 'sc config DiagTrack start= disabled', 'sc config dmwappushservice start= disabled']) {
    assert.ok(script.includes(needle), needle);
  }
});

test('скрипт шаблона: список приложений — мусор убирается, Магазин, Защитник, калькулятор, фото, скриншоты, Edge остаются', () => {
  for (const junk of ['Microsoft.BingNews', 'Microsoft.BingWeather', 'Microsoft.GetHelp', 'Microsoft.Getstarted', 'Microsoft.MicrosoftSolitaireCollection', 'Microsoft.Xbox', 'Microsoft.People', 'Microsoft.SkypeApp', 'Microsoft.MicrosoftOfficeHub', 'Microsoft.WindowsFeedbackHub', 'Microsoft.WindowsMaps', 'Microsoft.549981C3F5F10', 'MicrosoftTeams', 'king.com']) {
    assert.ok(REMOVED_APP_PACKAGES.includes(junk), junk);
  }
  for (const kept of ['WindowsStore', 'WindowsCalculator', 'Windows.Photos', 'ScreenSketch', 'SecHealth', 'Defender', 'MicrosoftEdge', 'DesktopAppInstaller', 'StorePurchaseApp']) {
    assert.ok(!REMOVED_APP_PACKAGES.some((name) => name.includes(kept) || kept.includes(name)), kept);
  }
});

test('скрипт шаблона: диск с программами ищется, сбой установки — без метки sysprep (ВМ гасится, хост видит отказ)', () => {
  const script = buildTemplatePostInstallScript();
  const marker = script.indexOf('WORKBAY-TPL-SYSPREP');
  const failed = script.indexOf('\r\n:failed\r\n');
  assert.ok(script.includes('workbay-setup.ps1') && script.includes('goto :failed'));
  assert.ok(marker > 0 && failed > marker, 'метка стоит до раздела сбоя и не пишется в нём');
  assert.ok(!script.slice(failed).includes('WORKBAY-TPL-SYSPREP'));
  assert.ok(script.indexOf('goto :failed') < marker, 'проверка результата установки — до метки');
  assert.ok(script.indexOf('sysprep.exe') > script.indexOf('goto :failed'));
});

// ---- шаблон: ISO приложений, порядок, отказ ----

interface BuildEnv {
  builder: TemplateBuilder;
  calls: string[];
  home: string;
  entries: string[];
  iso: string;
  report: () => Promise<string | undefined>;
}

async function builderEnv(options: { badInstaller?: boolean; wallpaper?: 'jpg' | 'fake-jpg' } = {}): Promise<BuildEnv> {
  const home = await mkdtemp(path.join(root, 'b-'));
  const calls: string[] = [];
  const entries: string[] = [];
  if (options.wallpaper === 'jpg') await writeFile(path.join(home, 'wallpaper.jpg'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(64)]));
  if (options.wallpaper === 'fake-jpg') await writeFile(path.join(home, 'wallpaper.jpg'), 'definitely not a jpeg');
  let logFile = '';
  let state: 'running' | 'stopped' = 'running';
  const vbox: TemplateBuilderDeps['vbox'] = {
    listVmNames: async () => [],
    detectWindows: async () => ({ osTypeId: 'Windows10_64', version: '10.0.19045', language: 'en-US', proImageIndex: 3, installSupported: true }),
    createTemplateVm: async (_f, _r, log) => {
      calls.push('createTemplateVm');
      logFile = log;
    },
    installUnattended: async () => {
      calls.push('installUnattended');
    },
    attachExtraDvd: async () => {
      calls.push('attachExtraDvd');
    },
    start: async () => {
      calls.push('start');
      await writeFile(logFile, '=== APPX\nWORKBAY-TPL-SYSPREP\n');
      state = 'stopped';
      return 'started';
    },
    getVmInfo: async (name) => ({ name, state, rawState: state, settings: new Map() }),
    restoreTemplateSettings: async () => {
      calls.push('restoreTemplateSettings');
    },
    finalizeTemplate: async () => {
      calls.push('finalizeTemplate');
    },
    stop: async () => {
      calls.push('stop');
    },
    deleteTemplateVm: async () => {
      calls.push('deleteTemplateVm');
    },
  };
  const installers = {
    ensureAll: async () => {
      calls.push('installers');
      if (options.badInstaller) throw new ProfileError('installer-signature', 'подпись не прошла');
      const out = [];
      for (const app of TEMPLATE_APPS) {
        const filePath = path.join(home, `cached-${app.fileName}`);
        await writeFile(filePath, app.id);
        out.push({ app, filePath });
      }
      return out;
    },
  };
  const iso = path.join(home, 'win.iso');
  const handle = await open(iso, 'w');
  await handle.truncate(1024 * 1024 * 1024);
  await handle.close();
  const builder = new TemplateBuilder({
    vbox, home, vmsFolder: path.join(home, 'vms'), installers, images: { register: async () => undefined }, pollIntervalMs: 5,
    writeIso: async (list, out, label) => {
      calls.push('writeIso');
      entries.push(...list.map((e) => e.path), `label:${label}`);
      await writeFile(out, 'iso');
    },
  });
  return { builder, calls, home, entries, iso, report: () => readFile(path.join(home, 'template-report.log'), 'utf8').catch(() => undefined) };
}

test('шаблон: установщики и обои проверяются ДО создания ВМ; диск с программами подключается до старта; отчёт сохраняется', async () => {
  const env = await builderEnv({ wallpaper: 'jpg' });
  await env.builder.build(env.iso);
  assert.deepEqual(env.calls, ['installers', 'writeIso', 'createTemplateVm', 'installUnattended', 'attachExtraDvd', 'start', 'restoreTemplateSettings', 'finalizeTemplate']);
  for (const name of ['workbay-setup.ps1', 'LayoutModification.xml', 'wallpaper.jpg', ...TEMPLATE_APPS.map((a) => a.fileName), 'label:WBAPPS']) {
    assert.ok(env.entries.includes(name), name);
  }
  assert.ok((await env.report())?.includes('WORKBAY-TPL-SYSPREP'), 'отчёт шаблона остался в папке данных');
  assert.ok(!existsSync(path.join(env.home, 'template-build')));
});

test('шаблон: без файла обоев — обоев на диске нет (стандартные обои Windows)', async () => {
  const env = await builderEnv();
  await env.builder.build(env.iso);
  assert.ok(!env.entries.some((e) => e.startsWith('wallpaper')));
});

test('шаблон: установщик не прошёл проверку — ВМ даже не создаётся', async () => {
  const env = await builderEnv({ badInstaller: true });
  await assert.rejects(env.builder.build(env.iso), code('installer-signature'));
  assert.deepEqual(env.calls, ['installers']);
});

test('шаблон: фальшивые обои — отказ до создания ВМ', async () => {
  const env = await builderEnv({ wallpaper: 'fake-jpg' });
  await assert.rejects(env.builder.build(env.iso), code('bad-wallpaper'));
  assert.ok(!env.calls.includes('createTemplateVm'));
});

// ---- VirtualBox: дополнительный привод, имя шаблона ----

test('порт для диска с программами: следующий после самого большого занятого порта SATA', () => {
  const settings = parseMachineReadable(['"SATA-0-0"="D:\\t.vdi"', '"SATA-1-0"="D:\\win.iso"', '"SATA-2-0"="C:\\aux.viso"', '"SATA-ImageUUID-2-0"="1"', '"IDE-5-0"="x"'].join('\n'));
  assert.equal(nextFreePort(settings, 'SATA'), 3);
  // showvminfo перечисляет все порты контроллера, пустые — «none»: они не занятые.
  const withEmpty = parseMachineReadable(['"SATA-0-0"="D:\\t.vdi"', '"SATA-1-0"="C:\\aux.viso"', ...Array.from({ length: 28 }, (_, i) => `"SATA-${i + 2}-0"="none"`)].join('\n'));
  assert.equal(nextFreePort(withEmpty, 'SATA'), 2);
  assert.equal(nextFreePort(new Map(), 'SATA'), 0);
});

test('оркестратор: ISO приложений подключается на новый порт SATA командой storageattach, имя шаблона проверяется', async () => {
  const state = showVmInfo('workbay-template', 'poweroff', []) + '"SATA-0-0"="D:\\t.vdi"\n"SATA-1-0"="D:\\win.iso"\n"SATA-2-0"="C:\\aux.viso"\n';
  const fake = new FakeVBoxRunner({ 'showvminfo workbay-template': state });
  const orch = new VBoxOrchestrator(fake, { vboxManagePath: 'x', version: '7.2.0', warnings: [] });
  await orch.attachExtraDvd('workbay-template', 'D:\\data\\workbay-apps.iso');
  assert.deepEqual(fake.calls.at(-1), ['storageattach', 'workbay-template', '--storagectl', 'SATA', '--port', '8', '--device', '0', '--type', 'dvddrive', '--medium', 'D:\\data\\workbay-apps.iso']);
  await assert.rejects(orch.attachExtraDvd('workbay-template', '--evil'));
});

test('имя шаблона: WORKBAY_TEMPLATE_NAME принимается только в виде workbay-template… из безопасных символов', async () => {
  const saved = process.env[TEMPLATE_NAME_ENV];
  try {
    const load = async (value: string | undefined, n: number) => {
      if (value === undefined) delete process.env[TEMPLATE_NAME_ENV];
      else process.env[TEMPLATE_NAME_ENV] = value;
      return (await import(`../src/constants.ts?case=${n}`)).TEMPLATE_VM_NAME as string;
    };
    assert.equal(await load('workbay-template-next', 1), 'workbay-template-next');
    assert.equal(await load(undefined, 2), TEMPLATE_DEFAULT_VM_NAME);
    for (const [i, bad] of ['--evil', 'other-vm', 'workbay-template next', 'workbay-template;x', 'workbay-template-' + 'a'.repeat(60)].entries()) {
      assert.equal(await load(bad, 10 + i), TEMPLATE_DEFAULT_VM_NAME, bad);
    }
  } finally {
    if (saved === undefined) delete process.env[TEMPLATE_NAME_ENV];
    else process.env[TEMPLATE_NAME_ENV] = saved;
  }
});

// ---- разбор настоящим PowerShell ----

test('скрипты гостя разбираются настоящим PowerShell без синтаксических ошибок', async () => {
  const dir = await mkdtemp(path.join(root, 'ps-'));
  for (const [name, script] of [['with-wall.ps1', buildGuestSetupScript({ wallpaperName: 'wallpaper.jpg' })], ['no-wall.ps1', buildGuestSetupScript()]] as const) {
    const file = path.join(dir, name);
    await writeFile(file, script);
    // Путь — через переменную окружения, не в тексте команды.
    const parser = '$e=$null;$t=$null;[void][Management.Automation.Language.Parser]::ParseFile($env:WB_PS_FILE,[ref]$t,[ref]$e); if($e.Count -gt 0){$e|ForEach-Object{$_.Message};exit 1}';
    const out = await new Promise<{ code: number; text: string }>((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', parser], { env: { ...process.env, WB_PS_FILE: file } }, (error, stdout) => {
        resolve({ code: error ? 1 : 0, text: stdout });
      });
    });
    assert.equal(out.code, 0, out.text);
  }
});

test('скачивание: сбой сети повторяется (до 3 раз) и проходит; отказ по подписи не повторяется', async () => {
  let calls = 0;
  const flaky = await harness([signedApp()], {
    'https://dl.example.com/t.exe': () => {
      calls++;
      if (calls < 3) throw new Error('connection reset');
      return bodyOf('ok-after-retries');
    },
  });
  const [item] = await flaky.provider.ensureAll();
  assert.equal(await readFile(item!.filePath, 'utf8'), 'ok-after-retries');
  assert.equal(calls, 3);
  let badCalls = 0;
  const fake = await harness([signedApp()], { 'https://dl.example.com/t.exe': () => { badCalls++; return bodyOf('x'); } }, { status: 'NotSigned', subject: '' });
  await assert.rejects(fake.provider.ensureAll(), code('installer-signature'));
  assert.equal(badCalls, 1, 'подделку повторно не качаем');
});

test('хосты: «*» пускает зеркала по имени, но не IP-адреса и не локальные имена', () => {
  for (const ok of ['mirror.freedif.org', 'ftp.fau.de']) assert.ok(hostAllowed(ok, ['*']), ok);
  for (const bad of ['127.0.0.1', '10.0.0.5', '[::1]', 'localhost', 'printer.local', 'x.localhost']) assert.ok(!hostAllowed(bad, ['*']), bad);
  assert.ok(hostAllowed('files.cdn.example.com', ['.cdn.example.com']) && !hostAllowed('evilcdn.example.com', ['.cdn.example.com']));
  assert.ok(!hostAllowed('a.example.org', ['a.example.com']));
});

test('guest setup script logs to its own file; postinstall appends it to the main log', () => {
  const guest = buildGuestSetupScript();
  assert.match(guest, /workbay-setup\.log/);
  assert.doesNotMatch(guest, /workbay-postinstall\.log/);
  const cmd = buildTemplatePostInstallScript();
  assert.match(cmd, /type %SystemDrive%\\workbay-setup\.log >> %WORKBAY_LOG%/);
});

test('postinstall saves the apps script exit code before appending its log', () => {
  const lines = buildTemplatePostInstallScript().split(/\r?\n/);
  const run = lines.findIndex((l) => l.startsWith('powershell ') && l.includes('workbay-setup.ps1'));
  assert.equal(lines[run + 1], 'set WB_RC=%errorlevel%');
  assert.match(lines[run + 2]!, /^type .*workbay-setup\.log/);
  assert.equal(lines[run + 3], 'if not "%WB_RC%"=="0" goto :failed');
});

test('выбор программ: скачиваются и проверяются только переданные; закреплённые Node.js и Python идут по https с хешем на свой хост', async () => {
  const a = signedApp({ id: 'a', fileName: 'a.exe', url: 'https://dl.example.com/a.exe' });
  const b = signedApp({ id: 'b', fileName: 'b.exe', url: 'https://dl.example.com/b.exe' });
  const h = await harness([a, b], { 'https://dl.example.com/a.exe': () => bodyOf('A'), 'https://dl.example.com/b.exe': () => bodyOf('B') });
  const got = await h.provider.ensureAll([b]);
  assert.deepEqual(got.map((x) => x.app.id), ['b']);
  assert.deepEqual(h.fetched, ['https://dl.example.com/b.exe']);
  for (const id of ['nodejs', 'python']) {
    const app = TEMPLATE_APPS.find((x) => x.id === id)!;
    assert.equal(app.trust.kind, 'sha256', id);
    assert.equal(new URL(app.url).protocol, 'https:');
    assert.ok(!app.allowedHosts.includes('*') && app.allowedHosts.length === 1, id);
  }
  assert.match(TEMPLATE_APPS.find((x) => x.id === 'python')!.guest.hasOwnProperty('args') ? (TEMPLATE_APPS.find((x) => x.id === 'python')!.guest as { args: string }).args : '', /InstallAllUsers=1.*PrependPath=1/);
});
