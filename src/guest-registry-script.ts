import { acpiOemFor } from './fingerprint-data.ts';
import type { Fingerprint } from './fingerprint.ts';
import { ProfileError } from './errors.ts';

/**
 * Фрагмент скрипта первого входа: строки BIOS в реестре гостя (HKLM\HARDWARE\DESCRIPTION\System).
 * VirtualBox кладёт туда «Oracle VirtualBox Version … VGA BIOS» и дату 06/23/99. Раздел HARDWARE создаётся заново
 * при каждой загрузке и закрыт для записи даже администратору и SYSTEM, поэтому ставится задача планировщика «при запуске
 * системы» от SYSTEM: она включает привилегию восстановления (SeRestorePrivilege) и пишет значения в обход проверки прав.
 * Значения берутся из отпечатка профиля. Строку «<OEM> - 1» (SystemBiosVersion) VirtualBox сам строит из AcpiOemId.
 */
const SAFE_TEXT = /^[A-Za-z0-9 .,()_:/+-]{1,64}$/;
const BIOS_DATE = /^\d{2}\/\d{2}\/\d{4}$/;
const SCRIPT_DIR = 'C:\\ProgramData\\Microsoft\\Windows';
const SCRIPT_FILE = 'HwInfoSync.ps1';
const TASK_NAME = 'Microsoft\\Windows\\HwInfoSync';
const VIDEO_BIOS_VERSION = 'Version 2043.0 (Release)';

export interface GuestBiosStrings {
  systemBiosVersion: string[];
  videoBiosVersion: string[];
  systemBiosDate: string;
}

/** Значения реестра из отпечатка: «<OEM> - <дата выпуска цифрами>», версия BIOS набора, дата в формате мм/дд/гг. */
export function guestBiosStrings(f: Fingerprint): GuestBiosStrings {
  if (!BIOS_DATE.test(f.bios.releaseDate)) throw new ProfileError('bad-value', 'Недопустимые значения BIOS для первого запуска Windows.');
  const [month, day, year] = f.bios.releaseDate.split('/') as [string, string, string];
  const strings = {
    systemBiosVersion: [`${acpiOemFor(f.system.vendor).oemId} - ${year}${month}${day}`, `${f.bios.vendor} ${f.bios.version}`.slice(0, 64)],
    videoBiosVersion: [VIDEO_BIOS_VERSION],
    systemBiosDate: `${month}/${day}/${year.slice(-2)}`,
  };
  if (![...strings.systemBiosVersion, ...strings.videoBiosVersion].every((t) => SAFE_TEXT.test(t))) {
    throw new ProfileError('bad-value', 'Недопустимые значения BIOS для первого запуска Windows.');
  }
  return strings;
}

const CSHARP = `
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class WorkbayHw {
  [StructLayout(LayoutKind.Sequential, Pack = 1)]
  struct TokenPrivilege { public int Count; public long Luid; public int Attributes; }
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LookupPrivilegeValue(string system, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TokenPrivilege state, int length, IntPtr previous, IntPtr returned);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern int RegCreateKeyEx(UIntPtr key, string subKey, int reserved, string cls, int options, int sam, IntPtr security, out UIntPtr result, out int disposition);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern int RegSetValueEx(UIntPtr key, string name, int reserved, int type, byte[] data, int length);
  [DllImport("advapi32.dll")] static extern int RegCloseKey(UIntPtr key);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  static void Enable(string name) {
    IntPtr token; var tp = new TokenPrivilege(); tp.Count = 1; tp.Attributes = 2;
    if (!OpenProcessToken(GetCurrentProcess(), 0x28, out token) || !LookupPrivilegeValue(null, name, out tp.Luid) || !AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }
  static void Put(string name, int type, byte[] data) {
    Enable("SeRestorePrivilege");
    UIntPtr key; int disposition;
    int rc = RegCreateKeyEx(new UIntPtr(0x80000002u), @"HARDWARE\\DESCRIPTION\\System", 0, null, 4, 2, IntPtr.Zero, out key, out disposition);
    if (rc != 0) throw new Win32Exception(rc);
    try { rc = RegSetValueEx(key, name, 0, type, data, data.Length); if (rc != 0) throw new Win32Exception(rc); } finally { RegCloseKey(key); }
  }
  public static void SetString(string name, string value) { Put(name, 1, Encoding.Unicode.GetBytes(value + "\\0")); }
  public static void SetMulti(string name, string[] values) { Put(name, 7, Encoding.Unicode.GetBytes(string.Join("\\0", values) + "\\0\\0")); }
}
`;

const psList = (values: string[]) => `@(${values.map((v) => `'${v}'`).join(', ')})`;

export function buildGuestRegistryLines(f: Fingerprint): string[] {
  const s = guestBiosStrings(f);
  const syncScript = [
    `Add-Type -TypeDefinition @'${CSHARP.replace(/\n/g, '\r\n')}'@`,
    `[WorkbayHw]::SetMulti('SystemBiosVersion', ${psList(s.systemBiosVersion)})`,
    `[WorkbayHw]::SetMulti('VideoBiosVersion', ${psList(s.videoBiosVersion)})`,
    `[WorkbayHw]::SetString('SystemBiosDate', '${s.systemBiosDate}')`,
    '',
  ].join('\r\n');
  // Скрипт передаётся в base64: внутри него свой here-string, во внешний он бы не поместился.
  const encoded = Buffer.from(syncScript, 'utf8').toString('base64');
  return [
    '# Строки BIOS в реестре гостя: переписываются при каждой загрузке (раздел HARDWARE временный).',
    `$syncPath = '${SCRIPT_DIR}\\${SCRIPT_FILE}'`,
    `[IO.File]::WriteAllBytes($syncPath, [Convert]::FromBase64String('${encoded}'))`,
    `schtasks /create /f /tn "${TASK_NAME}" /sc onstart /ru SYSTEM /rl highest /tr "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ${SCRIPT_DIR}\\${SCRIPT_FILE}" | Out-Null`,
    'schtasks /run /tn "' + TASK_NAME + '" | Out-Null',
  ];
}
