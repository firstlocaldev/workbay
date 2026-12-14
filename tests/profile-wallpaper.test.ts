import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProfileError } from '../src/errors.ts';
import { generateFingerprint } from '../src/fingerprint.ts';
import { buildFirstBootScript } from '../src/first-boot-script.ts';
import { buildProfileWallpaperLines, profileColor } from '../src/profile-wallpaper-script.ts';
import { createSeededRng } from '../src/rng.ts';
import { deriveWindowsIdentity } from '../src/windows-identity.ts';

const fingerprint = generateFingerprint(createSeededRng('wallpaper'));
const NASTY_NAME = '\'; calc; "$(x)`\nnew';
const SETTINGS = { computerName: fingerprint.computerName, userName: fingerprint.userName, locale: 'de-DE', timeZone: 'W. Europe Standard Time', geoId: 94 };

test('опасное имя не попадает в скрипт в сыром виде, только base64', () => {
  const text = buildProfileWallpaperLines(NASTY_NAME, 'abc-123', fingerprint).join('\r\n');
  const b64 = Buffer.from(NASTY_NAME, 'utf8').toString('base64');
  assert.ok(text.includes(`'${b64}'`));
  assert.ok(!text.includes('calc') && !text.includes('$(x)') && !text.includes('new'));
});

test('base64 декодируется в исходное имя: кириллица, эмодзи, кавычки', () => {
  for (const name of ['Рабочий профиль', 'Shop 🚀 ёж', NASTY_NAME, '']) {
    const text = buildProfileWallpaperLines(name, 'abc-123', fingerprint).join('\n');
    const match = text.match(/FromBase64String\('([A-Za-z0-9+/=]*)'\)/);
    assert.ok(match);
    assert.equal(Buffer.from(match![1]!, 'base64').toString('utf8'), name);
  }
});

test('цвет: один id — один цвет, разные id — обычно разные, значения в 0..255', () => {
  assert.deepEqual(profileColor('abc-123'), profileColor('abc-123'));
  const colors = new Set(Array.from({ length: 20 }, (_, i) => JSON.stringify(profileColor(`profile${i}`))));
  assert.ok(colors.size >= 15);
  for (const c of [profileColor('a'), profileColor('zzzz'), profileColor('0')]) {
    for (const v of [c.r, c.g, c.b]) assert.ok(Number.isInteger(v) && v >= 0 && v <= 255);
  }
});

test('плохой id и плохое разрешение — ProfileError', () => {
  for (const bad of ["x'; calc", '', '-start', 'A', 'a'.repeat(33), 'a b']) {
    assert.throws(() => buildProfileWallpaperLines('n', bad, fingerprint), ProfileError);
  }
  assert.throws(() => buildProfileWallpaperLines('n', 'ok', { screen: { width: 1e9, height: 1 } }), ProfileError);
});

test('фрагмент: размер экрана, try/catch, запись обоев и применение через SystemParametersInfo', () => {
  const text = buildProfileWallpaperLines('Имя', 'abc-123', fingerprint).join('\n');
  assert.match(text, /^try \{/m);
  assert.match(text, /^\} catch/m);
  assert.match(text, new RegExp(`\\$w = ${fingerprint.screen!.width}; \\$h = ${fingerprint.screen!.height}`));
  assert.match(text, /SystemParametersInfo\(20, 0, \$path, 3\)/);
  assert.match(text, /WallpaperStyle -Value '10'/);
  assert.match(text, /TileWallpaper -Value '0'/);
  assert.match(text, /LOCALAPPDATA/);
  assert.match(text, /wallpaper\.jpg/);
});

test('скрипт первого входа содержит обои профиля', () => {
  const identity = deriveWindowsIdentity(fingerprint, '2026-12-14T00:00:00.000Z');
  const script = buildFirstBootScript(SETTINGS, identity, fingerprint, { id: 'abc-123', name: NASTY_NAME });
  assert.match(script, /WbWallpaper/);
  assert.ok(script.includes(Buffer.from(NASTY_NAME, 'utf8').toString('base64')));
  assert.throws(() => buildFirstBootScript(SETTINGS, identity, fingerprint, { id: 'bad id!', name: 'x' }), ProfileError);
});

test('обои с ISO первого запуска: исходник берётся рядом со скриптом (PSScriptRoot), иначе — обои шаблона', () => {
  const withIso = buildProfileWallpaperLines('Имя', 'abc-123', fingerprint, 'wallpaper.jpg').join('\n');
  assert.match(withIso, /Join-Path \$PSScriptRoot 'wallpaper\.jpg'/);
  assert.match(withIso, /Test-Path -LiteralPath \$iso -PathType Leaf/);
  assert.match(withIso, /\$current = \$iso/);
  const without = buildProfileWallpaperLines('Имя', 'abc-123', fingerprint).join('\n');
  assert.ok(!without.includes('PSScriptRoot'));
  assert.match(without, /Control Panel\\Desktop' -ErrorAction SilentlyContinue\)\.Wallpaper/);
});

test('обои с ISO: допустимы только wallpaper.jpg и wallpaper.png (имя идёт в скрипт)', () => {
  for (const bad of ["x'; calc", '../w.jpg', 'wallpaper.gif', '', 'wallpaper.jpg ']) {
    assert.throws(() => buildProfileWallpaperLines('n', 'abc-123', fingerprint, bad), ProfileError, bad);
  }
  assert.doesNotThrow(() => buildProfileWallpaperLines('n', 'abc-123', fingerprint, 'wallpaper.png'));
});

test('скрипт первого входа передаёт имя обоев с ISO в рисование профильных обоев', () => {
  const identity = deriveWindowsIdentity(fingerprint, '2026-12-14T00:00:00.000Z');
  const script = buildFirstBootScript(SETTINGS, identity, fingerprint, { id: 'abc-123', name: 'x' }, 'wallpaper.jpg');
  assert.match(script, /Join-Path \$PSScriptRoot 'wallpaper\.jpg'/);
});
