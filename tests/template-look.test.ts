import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CURSORS_MAX_FILES, CURSORS_MAX_FILE_BYTES } from '../src/constants.ts';
import { findCursors } from '../src/cursors.ts';
import { buildGuestSetupScript } from '../src/template-guest-script.ts';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'wb-look-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const cur = (extra = 20): Buffer => Buffer.concat([Buffer.from([0, 0, 2, 0]), Buffer.alloc(extra)]);
const ani = (): Buffer => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('ACON'), Buffer.alloc(20)]);

async function cursorsDir(files: Record<string, Buffer | string>): Promise<string> {
  const home = await mkdtemp(path.join(root, 'c-'));
  await mkdir(path.join(home, 'cursors'));
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(home, 'cursors', name), content);
  return home;
}

// ---- обои: подмена файлов темы ----

test('скрипт гостя: обои — подмена img0 (обычные и 4K) и aero.theme, права через takeown/icacls, без политик', () => {
  const script = buildGuestSetupScript({ wallpaperName: 'wallpaper.png' });
  for (const needle of ['Web\\Wallpaper\\Windows\\img0.jpg', 'Web\\4K\\Wallpaper\\Windows', 'img0_*.jpg', 'aero.theme', 'takeown.exe', 'icacls.exe', 'S-1-5-32-544:F', 'System.Drawing', "'(?m)^Wallpaper=.*$'"]) {
    assert.ok(script.includes(needle), needle);
  }
  assert.ok(!/NoChangingWallPaper|System\\Wallpaper|ActiveDesktop/i.test(script), 'пользователь может сменить обои');
  assert.ok(script.includes('$failed += \'wallpaper-theme\''), 'сбой подмены попадает в $failed');
});

test('скрипт гостя: jpg-обои не конвертируются, png — через System.Drawing', () => {
  const script = buildGuestSetupScript({ wallpaperName: 'wallpaper.jpg' });
  assert.ok(script.includes("-notlike '*.jpg'"), 'ветка конвертации зависит от расширения в госте');
  assert.ok(script.includes("'wallpaper.jpg'"));
});

test('скрипт гостя: без обоев ничего в теме не трогает', () => {
  const script = buildGuestSetupScript();
  assert.ok(!script.includes('aero.theme') && !script.includes('img0'));
});

// ---- курсоры ----

test('курсоры: маппинг из scheme.txt, файлы копируются, пишутся (default) и Scheme Source', async () => {
  const home = await cursorsDir({ 'Arrow.cur': cur(), 'Wait.ani': ani(), 'scheme.txt': 'Arrow=Arrow.cur\r\nWait=Wait.ani\r\n' });
  const found = await findCursors(home);
  assert.deepEqual(found?.roles, [{ role: 'Arrow', file: 'Arrow.cur' }, { role: 'Wait', file: 'Wait.ani' }]);
  assert.deepEqual(found?.files.map((f) => f.name), ['Arrow.cur', 'Wait.ani']);
  const script = buildGuestSetupScript({ cursors: { files: ['Arrow.cur', 'Wait.ani'], roles: found!.roles } });
  assert.ok(script.includes("SetHive 'Control Panel\\Cursors' 'Arrow' 'ExpandString' '%SystemRoot%\\Cursors\\Workbay\\Arrow.cur'"));
  assert.ok(script.includes("SetHive 'Control Panel\\Cursors' 'Wait' 'ExpandString' '%SystemRoot%\\Cursors\\Workbay\\Wait.ani'"));
  assert.ok(script.includes("'(default)' 'String' 'Workbay'"));
  assert.ok(script.includes("'Scheme Source' 'DWord' '1'"));
  assert.ok(script.includes('Copy-Item -LiteralPath (Join-Path $cdir \'Arrow.cur\')'));
  assert.ok(!/[^\x00-\x7f]/.test(script));
});

test('курсоры: нет папки или схемы — undefined, скрипт пишет "no custom cursors"', async () => {
  assert.equal(await findCursors(await mkdtemp(path.join(root, 'c-'))), undefined);
  assert.equal(await findCursors(await cursorsDir({ 'Arrow.cur': cur() })), undefined, 'без scheme.txt');
  const script = buildGuestSetupScript();
  assert.ok(script.includes("Log 'no custom cursors'"));
  assert.ok(!script.includes('Control Panel\\Cursors'));
});

test('курсоры: плохие файлы отброшены (расширение, сигнатура, размер, путь, лишние ключи)', async () => {
  const home = await cursorsDir({
    'Good.cur': cur(),
    'Fake.cur': Buffer.from('MZ not a cursor'),
    'Evil.exe': cur(),
    'Fake.ani': Buffer.from('RIFF....WAVE....'),
    'Huge.cur': Buffer.concat([Buffer.from([0, 0, 2, 0]), Buffer.alloc(CURSORS_MAX_FILE_BYTES)]),
    'Empty.cur': Buffer.alloc(0),
    "bad'name.cur": cur(),
    'scheme.txt': ['Arrow=Good.cur', 'Hand=Fake.cur', 'Help=Evil.exe', 'Wait=Fake.ani', 'No=Huge.cur', 'IBeam=Empty.cur', 'SizeAll=..\\..\\Good.cur', 'Bogus=Good.cur', "UpArrow=bad'name.cur", 'Crosshair=Missing.cur'].join('\n'),
  });
  const found = await findCursors(home);
  assert.deepEqual(found?.roles, [{ role: 'Arrow', file: 'Good.cur' }]);
  assert.deepEqual(found?.files.map((f) => f.name), ['Good.cur']);
});

test('курсоры: не больше лимита файлов; ключ задаётся один раз', async () => {
  const files: Record<string, Buffer | string> = {};
  for (let i = 0; i < CURSORS_MAX_FILES + 5; i++) files[`c${String(i).padStart(3, '0')}.cur`] = cur();
  files['scheme.txt'] = 'Arrow=c000.cur\nArrow=c001.cur\nHelp=c044.cur\n';
  const found = await findCursors(await cursorsDir(files));
  assert.deepEqual(found?.roles, [{ role: 'Arrow', file: 'c000.cur' }], 'файл за лимитом не принимается');
});

test('курсоры: значения с не-ASCII или кавычкой не попадают в скрипт неэкранированными', () => {
  assert.throws(() => buildGuestSetupScript({ cursors: { files: ['Ф.cur'], roles: [{ role: 'Arrow', file: 'Ф.cur' }] } }));
  const script = buildGuestSetupScript({ cursors: { files: ["a'b.cur"], roles: [{ role: 'Arrow', file: "a'b.cur" }] } });
  assert.ok(script.includes("a''b.cur"));
});

// ---- Пуск: список программ, значок GitHub Desktop, системные подписи ----

import { buildTaskbarLayoutXml, DEFAULT_USER_VALUES, GITHUB_DESKTOP_SHORTCUT, CHROME_POLICIES, CHROME_STRING_POLICIES, CHROME_INITIAL_PREFERENCES, FIREFOX_POLICIES } from '../src/template-guest-script.ts';
import { TEMPLATE_APPS } from '../src/template-apps.ts';

test('Пуск: список программ скрыт политикой NoStartMenuMorePrograms=1 в кусте Default, старый способ HideAppList убран', () => {
  const v = DEFAULT_USER_VALUES.find((x) => x.name === 'NoStartMenuMorePrograms');
  assert.deepEqual(v && [v.key, v.type, v.data], ['Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'DWord', '1']);
  const script = buildGuestSetupScript();
  assert.ok(script.includes("'NoStartMenuMorePrograms'") && !/HideAppList|PolicyManager/.test(script + buildTaskbarLayoutXml()));
  assert.ok(!script.includes('LayoutCustomizationRestrictionType'));
});

test('Chrome: поисковик Google политиками, английский язык', () => {
  const script = buildGuestSetupScript();
  assert.equal(CHROME_POLICIES.DefaultSearchProviderEnabled, 1);
  assert.equal(CHROME_STRING_POLICIES.DefaultSearchProviderName, 'Google');
  assert.equal(CHROME_STRING_POLICIES.DefaultSearchProviderSearchURL, 'https://www.google.com/search?q={searchTerms}');
  assert.equal(CHROME_STRING_POLICIES.DefaultSearchProviderSuggestURL, 'https://www.google.com/complete/search?output=chrome&q={searchTerms}');
  assert.equal(CHROME_STRING_POLICIES.ApplicationLocaleValue, 'en-US');
  assert.ok(script.includes("-Name 'DefaultSearchProviderEnabled' -Value 1 -PropertyType DWord"));
  assert.ok(script.includes("-Name 'DefaultSearchProviderSearchURL' -Value 'https://www.google.com/search?q={searchTerms}' -PropertyType String"));
  assert.ok(script.includes("-Name 'ApplicationLocaleValue' -Value 'en-US' -PropertyType String"));
  assert.deepEqual(CHROME_INITIAL_PREFERENCES.intl, { accept_languages: 'en-US,en' });
});

test('Firefox: английский язык, но поисковик не трогаем; настройка языка с status default', () => {
  const p = FIREFOX_POLICIES.policies;
  assert.deepEqual(p.RequestedLocales, ['en-US']);
  assert.deepEqual(p.Preferences['intl.accept_languages'], { Value: 'en-US, en', Status: 'default' });
  assert.ok(!/SearchEngines|DefaultSearch/.test(JSON.stringify(FIREFOX_POLICIES)));
});

test('GitHub Desktop: ярлык со стола удаляется после первого входа (RunOnce, без видимого окна)', () => {
  const v = DEFAULT_USER_VALUES.find((x) => x.key.endsWith('\\RunOnce'));
  assert.ok(v && v.type === 'String');
  assert.ok(v.data.includes(GITHUB_DESKTOP_SHORTCUT) && v.data.includes('--headless') && v.data.includes('-WindowStyle Hidden') && v.data.includes('Remove-Item'));
  assert.ok(!v.data.includes('%'), 'переменные раскрываются при настройке шаблона, поэтому путь берём средствами PowerShell');
  assert.ok(buildGuestSetupScript().includes('RunOnce'));
});

test('GitHub Desktop: у ярлыка есть значок из папки установленного развёртывателя, путь значка не с переменной пользователя', () => {
  const gh = TEMPLATE_APPS.find((a) => a.id === 'github-desktop')!;
  assert.equal(gh.iconFolderMask, 'GitHub Desktop*');
  const script = buildGuestSetupScript();
  assert.ok(script.includes("IconMask='GitHub Desktop*'"));
  assert.ok(script.includes('$lnk.IconLocation = $icon'), 'найденный значок используется');
  assert.ok(script.includes('MakeLink $place $target ([bool]$a.LinkTarget) $icon $a.LinkArgs'));
  assert.ok(script.includes("Log ('no icon file for '"), 'нет значка — понятная запись в журнале');
  for (const app of TEMPLATE_APPS.filter((a) => a.id !== 'github-desktop')) assert.equal(app.iconFolderMask, undefined);
});

test('Пуск: системные плитки (Проводник, Параметры, Store) — по ID программы, своих подписей нет', () => {
  const xml = buildTaskbarLayoutXml();
  assert.ok(xml.includes('DesktopApplicationID="Microsoft.Windows.Explorer"'));
  assert.ok(xml.includes('AppUserModelID="windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel"'));
  assert.ok(!/Проводник|Параметры|Explorer\.lnk|Settings\.lnk|DisplayName|Label=/i.test(xml));
});
