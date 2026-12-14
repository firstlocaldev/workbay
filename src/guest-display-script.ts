import { ProfileError } from './errors.ts';
import { screenOf } from './vbox-window.ts';
import type { ScreenMode } from './fingerprint-data.ts';

/**
 * Строки скрипта первого входа: разрешение экрана Windows (штатный вызов ChangeDisplaySettings, без Guest Additions).
 * Видеорежим должен быть среди режимов видеобиоса ВМ (extradata CustomVideoMode1 — см. vbox-window.ts). Не вышло — тихо
 * остаётся прежнее разрешение (скрипт идёт дальше). Значения — только целые числа из отпечатка.
 */
const DM_PELSWIDTH_AND_HEIGHT = 0x180000;
const CDS_UPDATEREGISTRY = 1;
const SCREEN_MIN = 640;
const SCREEN_MAX = 7680;

const DEVMODE_TYPE = [
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'public class WbDisplay {',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]',
  '  public struct DEVMODE {',
  '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;',
  '    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra;',
  '    public int dmFields; public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;',
  '    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;',
  '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;',
  '    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight; public int dmDisplayFlags;',
  '    public int dmDisplayFrequency; public int dmICMMethod; public int dmICMIntent; public int dmMediaType; public int dmDitherType;',
  '    public int dmReserved1; public int dmReserved2; public int dmPanningWidth; public int dmPanningHeight;',
  '  }',
  '  [DllImport("user32.dll", CharSet = CharSet.Ansi)] public static extern bool EnumDisplaySettings(string device, int mode, ref DEVMODE dm);',
  '  [DllImport("user32.dll", CharSet = CharSet.Ansi)] public static extern int ChangeDisplaySettings(ref DEVMODE dm, int flags);',
  '}',
  "'@",
];

export function buildScreenResolutionLines(fingerprint: { screen?: ScreenMode }): string[] {
  const { width, height } = screenOf(fingerprint);
  for (const value of [width, height]) {
    if (!Number.isInteger(value) || value < SCREEN_MIN || value > SCREEN_MAX) {
      throw new ProfileError('bad-value', 'Недопустимое разрешение экрана профиля.');
    }
  }
  return [
    '# Разрешение экрана как у обычного ПК (Guest Additions не нужны).',
    'try {',
    ...DEVMODE_TYPE,
    '  $dm = New-Object WbDisplay+DEVMODE',
    '  $dm.dmSize = [int16][Runtime.InteropServices.Marshal]::SizeOf($dm)',
    '  [void][WbDisplay]::EnumDisplaySettings($null, -1, [ref]$dm)',
    `  $dm.dmPelsWidth = ${width}`,
    `  $dm.dmPelsHeight = ${height}`,
    `  $dm.dmFields = ${DM_PELSWIDTH_AND_HEIGHT}`,
    `  [void][WbDisplay]::ChangeDisplaySettings([ref]$dm, ${CDS_UPDATEREGISTRY})`,
    '} catch {}',
  ];
}
