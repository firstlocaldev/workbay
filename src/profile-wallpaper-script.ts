import { createHash } from 'node:crypto';
import { ProfileError } from './errors.ts';
import { assertValidProfileId } from './profile-id.ts';
import { screenOf } from './vbox-window.ts';
import type { ScreenMode } from './fingerprint-data.ts';
import { WALLPAPER_ISO_NAME } from './wallpaper.ts';

/**
 * Строки скрипта первого входа: свои обои у каждого профиля — цвет профиля и крупное имя, чтобы окна легко различались.
 * Имя профиля — произвольный текст пользователя, поэтому в скрипт оно попадает только как base64 от UTF-8 и декодируется
 * в госте. Цвет считается на хосте из id профиля (один id — один цвет), в скрипт идут только числа.
 * Любой сбой рисования — тихий пропуск: первый запуск от обоев не зависит.
 */
const SCREEN_MIN = 640;
const SCREEN_MAX = 7680;
const HUE_DEGREES = 360;
const HUE_SECTORS = 6;
const COLOR_SATURATION = 0.72;
const COLOR_VALUE = 0.9;
const RGB_MAX = 255;
const HASH_BYTES_FOR_HUE = 4;
const BAND_ALPHA = 200;
const BAND_HEIGHT_PERCENT = 16;
const MARGIN_PERCENT = 3;
/** Место под панель задач Windows внизу экрана: полоса с именем стоит над ней. */
const TASKBAR_RESERVE_PERCENT = 5;
const FONT_HEIGHT_PERCENT = 9;
const FONT_MIN_SIZE = 12;
const BACKGROUND_DARK_TOP = [18, 22, 34];
const BACKGROUND_DARK_BOTTOM = [6, 8, 14];
const JPEG_QUALITY = 90;
const SPI_SETDESKWALLPAPER = 20;
const SPIF_UPDATEINIFILE_AND_SENDCHANGE = 3;
const WALLPAPER_STYLE_FILL = '10';
const WALLPAPER_NOT_TILED = '0';

export interface Rgb { r: number; g: number; b: number }

/** Цвет профиля: оттенок из хэша id, насыщенный и яркий (HSV → RGB). Детерминирован. */
export function profileColor(profileId: string): Rgb {
  assertValidProfileId(profileId);
  const hash = createHash('sha256').update(profileId).digest();
  const hue = hash.readUIntBE(0, HASH_BYTES_FOR_HUE) % HUE_DEGREES;
  const sector = hue / (HUE_DEGREES / HUE_SECTORS);
  const chroma = COLOR_VALUE * COLOR_SATURATION;
  const x = chroma * (1 - Math.abs((sector % 2) - 1));
  const base = COLOR_VALUE - chroma;
  const table: [number, number, number][] = [[chroma, x, 0], [x, chroma, 0], [0, chroma, x], [0, x, chroma], [x, 0, chroma], [chroma, 0, x]];
  const [r, g, b] = table[Math.floor(sector) % HUE_SECTORS]!.map((v) => Math.round((v + base) * RGB_MAX));
  return { r: r!, g: g!, b: b! };
}

const WALLPAPER_TYPE = [
  "Add-Type -TypeDefinition @'",
  'using System.Runtime.InteropServices;',
  'public class WbWallpaper {',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int SystemParametersInfo(int action, int param, string value, int flags);',
  '}',
  "'@",
];

/**
 * isoWallpaperName — файл обоев на том же ISO, что и скрипт (wallpaper.jpg / wallpaper.png): профиль рисуется поверх текущих обоев
 * программы, а не тех, что запеклись в шаблон. Нет файла на ISO — берутся обои шаблона.
 */
export function buildProfileWallpaperLines(name: string, profileId: string, fingerprint: { screen?: ScreenMode }, isoWallpaperName?: string): string[] {
  if (isoWallpaperName !== undefined && !WALLPAPER_ISO_NAME.test(isoWallpaperName)) throw new ProfileError('bad-value', 'Недопустимое имя обоев.');
  const { width, height } = screenOf(fingerprint);
  for (const value of [width, height]) {
    if (!Number.isInteger(value) || value < SCREEN_MIN || value > SCREEN_MAX) {
      throw new ProfileError('bad-value', 'Недопустимое разрешение экрана профиля.');
    }
  }
  if (typeof name !== 'string') throw new ProfileError('bad-value', 'Недопустимое имя профиля.');
  const color = profileColor(profileId);
  const nameBase64 = Buffer.from(name, 'utf8').toString('base64');
  return [
    '# Обои профиля: цвет из номера профиля и крупное имя (сбой — тихий пропуск).',
    'try {',
    '  Add-Type -AssemblyName System.Drawing',
    `  $name = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${nameBase64}'))`,
    `  $w = ${width}; $h = ${height}`,
    `  $bmp = New-Object System.Drawing.Bitmap $w, $h`,
    '  $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias',
    '  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit',
    '  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    "  $current = (Get-ItemProperty 'HKCU:\\Control Panel\\Desktop' -ErrorAction SilentlyContinue).Wallpaper",
    ...(isoWallpaperName ? [`  $iso = Join-Path $PSScriptRoot '${isoWallpaperName}'`, '  if (Test-Path -LiteralPath $iso -PathType Leaf) { $current = $iso }'] : []),
    '  $drawn = $false',
    '  if ($current -and (Test-Path -LiteralPath $current -PathType Leaf)) {',
    '    try {',
    '      $ms = New-Object System.IO.MemoryStream (,[System.IO.File]::ReadAllBytes($current))',
    '      $src = [System.Drawing.Image]::FromStream($ms)',
    '      $scale = [Math]::Max($w / $src.Width, $h / $src.Height)',
    '      $sw = [int][Math]::Ceiling($src.Width * $scale); $sh = [int][Math]::Ceiling($src.Height * $scale)',
    '      $g.DrawImage($src, [int](($w - $sw) / 2), [int](($h - $sh) / 2), $sw, $sh)',
    '      $src.Dispose(); $ms.Dispose(); $drawn = $true',
    '    } catch {}',
    '  }',
    '  if (-not $drawn) {',
    `    $top = [System.Drawing.Color]::FromArgb(${BACKGROUND_DARK_TOP.join(', ')})`,
    `    $bottom = [System.Drawing.Color]::FromArgb(${BACKGROUND_DARK_BOTTOM.join(', ')})`,
    '    $rect = New-Object System.Drawing.Rectangle 0, 0, $w, $h',
    '    $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, $top, $bottom, 90.0',
    '    $g.FillRectangle($grad, $rect)',
    '    $grad.Dispose()',
    '  }',
    `  $bandH = [int]($h * ${BAND_HEIGHT_PERCENT} / 100)`,
    `  $margin = [int]($w * ${MARGIN_PERCENT} / 100)`,
    `  $bandBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(${BAND_ALPHA}, ${color.r}, ${color.g}, ${color.b}))`,
    `  $bandTop = $h - $bandH - [int]($h * ${TASKBAR_RESERVE_PERCENT} / 100)`,
  '  $g.FillRectangle($bandBrush, 0, $bandTop, $w, $bandH)',
    '  $bandBrush.Dispose()',
    `  $size = [single]($h * ${FONT_HEIGHT_PERCENT} / 100)`,
    '  $maxText = $w - 2 * $margin',
    '  $font = New-Object System.Drawing.Font "Segoe UI Semibold", $size, ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Pixel)',
    `  while ($size -gt ${FONT_MIN_SIZE} -and $g.MeasureString($name, $font).Width -gt $maxText) {`,
    '    $font.Dispose(); $size = $size - 2',
    '    $font = New-Object System.Drawing.Font "Segoe UI Semibold", $size, ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Pixel)',
    '  }',
    '  $fmt = New-Object System.Drawing.StringFormat',
    '  $fmt.Alignment = [System.Drawing.StringAlignment]::Far',
    '  $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center',
    '  $fmt.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap',
    '  $fmt.Trimming = [System.Drawing.StringTrimming]::EllipsisCharacter',
    '  $textRect = New-Object System.Drawing.RectangleF $margin, $bandTop, $maxText, $bandH',
    '  $g.DrawString($name, $font, [System.Drawing.Brushes]::White, $textRect, $fmt)',
    '  $font.Dispose(); $fmt.Dispose(); $g.Dispose()',
    "  $dir = Join-Path $env:LOCALAPPDATA 'Workbay'",
    '  New-Item -ItemType Directory -Path $dir -Force | Out-Null',
    "  $path = Join-Path $dir 'wallpaper.jpg'",
    '  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" }',
    '  $params = New-Object System.Drawing.Imaging.EncoderParameters 1',
    `  $params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]${JPEG_QUALITY})`,
    '  $bmp.Save($path, $codec, $params)',
    '  $bmp.Dispose()',
    "  Set-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop' -Name Wallpaper -Value $path",
    `  Set-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop' -Name WallpaperStyle -Value '${WALLPAPER_STYLE_FILL}'`,
    `  Set-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop' -Name TileWallpaper -Value '${WALLPAPER_NOT_TILED}'`,
    ...WALLPAPER_TYPE,
    `  [void][WbWallpaper]::SystemParametersInfo(${SPI_SETDESKWALLPAPER}, 0, $path, ${SPIF_UPDATEINIFILE_AND_SENDCHANGE})`,
    '} catch { Write-Host "wallpaper skipped: $($_.Exception.Message)" }',
  ];
}
