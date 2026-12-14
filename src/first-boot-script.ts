import { ProfileError } from './errors.ts';
import type { Fingerprint } from './fingerprint.ts';
import { buildKeyboardLayoutLines } from './keyboard-layouts.ts';
import { buildGuestRegistryLines } from './guest-registry-script.ts';
import { buildScreenResolutionLines } from './guest-display-script.ts';
import { buildProfileWallpaperLines } from './profile-wallpaper-script.ts';
import { buildVolumeIdLines } from './volume-id-script.ts';
import type { WindowsIdentity } from './windows-identity.ts';
import type { FirstBootSettings } from './windows-unattend.ts';

/**
 * Скрипт первого входа профиля (workbay-first-boot.ps1 на ISO первого запуска): часы и регион, а также «реестровые» отпечатки,
 * одинаковые у клонов шаблона. В конце пишет в COM1 строку для проверки хостом (если порта нет — молча пропускает).
 * Секретов в строке нет: имя ПК, SID и MachineGuid, время, серийный номер тома.
 */
const TIME_ZONE = /^[A-Za-z0-9 ().,+-]{1,64}$/;
const GUID = /^\{[0-9A-F-]{36}\}$/;
const PRODUCT_ID = /^[0-9A-Z-]{23}$/;
const NT_KEY = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion';

export function buildFirstBootScript(settings: FirstBootSettings, identity: WindowsIdentity, fingerprint: Fingerprint, profile: { id: string; name: string }, isoWallpaperName?: string): string {
  const valid =
    TIME_ZONE.test(settings.timeZone) && Number.isInteger(settings.geoId) &&
    GUID.test(identity.sqmMachineId) && GUID.test(identity.hwProfileGuid) && PRODUCT_ID.test(identity.productId) &&
    Number.isInteger(identity.installDateUnix) && /^\d+$/.test(identity.installTimeFileTime);
  if (!valid) throw new ProfileError('bad-value', 'Недопустимые значения для первого запуска Windows.');
  return [
    "$ErrorActionPreference = 'Continue'",
    `tzutil /s "${settings.timeZone}"`,
    `Set-WinHomeLocation -GeoId ${settings.geoId}`,
    ...buildKeyboardLayoutLines(settings.keyboardLayouts),
    '# Часы: аппаратные часы ВМ идут по UTC (VirtualBox --rtc-use-utc), Windows должна так и считать.',
    "New-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\TimeZoneInformation' -Name RealTimeIsUniversal -PropertyType DWord -Value 1 -Force | Out-Null",
    '# Отпечатки, одинаковые у всех клонов шаблона.',
    `Set-ItemProperty -Path '${NT_KEY}' -Name InstallDate -Type DWord -Value ${identity.installDateUnix}`,
    `Set-ItemProperty -Path '${NT_KEY}' -Name InstallTime -Type QWord -Value ${identity.installTimeFileTime}`,
    `Set-ItemProperty -Path '${NT_KEY}' -Name ProductId -Type String -Value '${identity.productId}'`,
    "New-Item -Path 'HKLM:\\SOFTWARE\\Microsoft\\SQMClient' -Force | Out-Null",
    `Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\SQMClient' -Name MachineId -Type String -Value '${identity.sqmMachineId}'`,
    `Set-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\IDConfigDB\\Hardware Profiles\\0001' -Name HwProfileGuid -Type String -Value '${identity.hwProfileGuid}'`,
    ...buildScreenResolutionLines(fingerprint),
    ...buildProfileWallpaperLines(profile.name, profile.id, fingerprint, isoWallpaperName),
    ...buildVolumeIdLines(identity),
    ...buildGuestRegistryLines(fingerprint),
    '# Строка для проверки на хосте (COM1, если порт подключён).',
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    "$guid = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography').MachineGuid",
    `$install = (Get-ItemProperty '${NT_KEY}').InstallDate`,
    '$vol = ((cmd /c vol C:) -join " ")',
    "$line = \"WORKBAY-FB computer=$env:COMPUTERNAME $volResult sid=$sid machineguid=$guid installdate=$install tz=$((Get-TimeZone).Id) time=$((Get-Date).ToString('o')) utc=$((Get-Date).ToUniversalTime().ToString('o')) $vol\"",
    'try { $p = New-Object System.IO.Ports.SerialPort "COM1",115200; $p.Open(); $p.WriteLine($line); $p.Close() } catch {}',
    '# Выключение здесь же: не полагаемся на следующую команду файла ответов.',
    'shutdown /s /t 20',
    '',
  ].join('\r\n');
}
