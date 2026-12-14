import { ProfileError } from './errors.ts';
import type { WindowsIdentity } from './windows-identity.ts';

/**
 * Фрагмент скрипта первого входа: уникальные серийный номер тома C: и подпись диска.
 * Все клоны шаблона имеют один и тот же (`vol C:`, подпись MBR) — по ним профили можно связать.
 * Встроенных средств для серийника тома нет, поэтому он переписывается сырой записью в загрузочный сектор NTFS
 * (смещение 0x48, 8 байт) и в его копию в последнем секторе раздела — до выключения ВМ и снимка «clean»;
 * Windows читает серийник при монтировании тома, то есть со следующей загрузки. Подпись диска — встроенный diskpart.
 * Подпись MBR участвует в загрузочной конфигурации (BCD), поэтому после смены BCD перепривязывается к диску.
 */
const HEX8 = /^[0-9A-F]{8}$/;
const HEX16 = /^[0-9A-F]{16}$/;

const CSHARP = `
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class WorkbayVolume {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(SafeFileHandle h, uint code, IntPtr input, uint inputSize, IntPtr output, uint outputSize, out uint returned, IntPtr overlapped);
  static void Put(FileStream fs, long offset, byte[] sector, byte[] serial) {
    Buffer.BlockCopy(serial, 0, sector, 0x48, 8);
    fs.Seek(offset, SeekOrigin.Begin); fs.Write(sector, 0, sector.Length); fs.Flush();
  }
  static byte[] Get(FileStream fs, long offset, int size) {
    var sector = new byte[size]; fs.Seek(offset, SeekOrigin.Begin);
    if (fs.Read(sector, 0, size) != size) throw new IOException("short read");
    if (System.Text.Encoding.ASCII.GetString(sector, 3, 8) != "NTFS    ") throw new IOException("not NTFS at " + offset);
    return sector;
  }
  public static string SetSerial(string volume, byte[] serial) {
    using (var h = CreateFile(volume, 0xC0000000u, 3u, IntPtr.Zero, 3u, 0u, IntPtr.Zero)) {
      if (h.IsInvalid) throw new IOException("open " + volume + ": " + Marshal.GetLastWin32Error());
      uint ret; DeviceIoControl(h, 0x90083u, IntPtr.Zero, 0u, IntPtr.Zero, 0u, out ret, IntPtr.Zero);
      using (var fs = new FileStream(h, FileAccess.ReadWrite, 512, false)) {
        var head = Get(fs, 0, 512);
        int bytesPerSector = BitConverter.ToUInt16(head, 0x0B);
        if (bytesPerSector != 512 && bytesPerSector != 4096) throw new IOException("sector size " + bytesPerSector);
        head = Get(fs, 0, bytesPerSector);
        long backup = (long)BitConverter.ToUInt64(head, 0x28) * bytesPerSector;
        var tail = Get(fs, backup, bytesPerSector);
        Put(fs, 0, head, serial); Put(fs, backup, tail, serial);
        var a = Get(fs, 0, bytesPerSector); var b = Get(fs, backup, bytesPerSector);
        for (int i = 0; i < 8; i++) if (a[0x48 + i] != serial[i] || b[0x48 + i] != serial[i]) throw new IOException("verify failed");
        return "ok";
      }
    }
  }
}
`;

export function buildVolumeIdLines(identity: Pick<WindowsIdentity, 'volumeSerial' | 'diskSignature'>): string[] {
  if (!HEX16.test(identity.volumeSerial) || !HEX8.test(identity.diskSignature) || /^0+$/.test(identity.diskSignature)) {
    throw new ProfileError('bad-value', 'Недопустимые значения для первого запуска Windows.');
  }
  return [
    '# Серийник тома C: (сырая запись в загрузочный сектор и его копию) и подпись диска.',
    '$volResult = "volume-id:"',
    'try {',
    `  Add-Type -TypeDefinition @'${CSHARP.replace(/\n/g, '\r\n')}'@`,
    `  $serial = [byte[]](0..7 | ForEach-Object { [Convert]::ToByte('${identity.volumeSerial}'.Substring($_ * 2, 2), 16) })`,
    '  $volResult += " serial=" + [WorkbayVolume]::SetSerial("\\\\.\\C:", $serial)',
    '} catch { $volResult += " serial=FAILED(" + $_.Exception.Message + ")" }',
    'function SetDiskId($number, $id) {',
    '  $dp = Join-Path $env:TEMP "workbay-diskid.txt"',
    '  Set-Content -Path $dp -Value @("select disk $number", "uniqueid disk id=$id") -Encoding ASCII',
    '  diskpart /s $dp | Out-Null',
    '  Remove-Item $dp -Force -ErrorAction SilentlyContinue',
    '}',
    '# Подпись MBR записана в BCD: после смены её надо перезаписать, иначе Windows не загрузится (0xc000000e).',
    'function FixBcd($store, $bootLetter) {',
    '  $ok = $true',
    '  foreach ($e in @(@("{bootmgr}", "device", "partition=${bootLetter}:"), @("{default}", "device", "partition=C:"), @("{default}", "osdevice", "partition=C:"))) {',
    '    bcdedit /store $store /set $e[0] $e[1] $e[2] | Out-Null',
    '    if ($LASTEXITCODE -ne 0) { $ok = $false }',
    '  }',
    '  return $ok',
    '}',
    'try {',
    '  $n = (Get-Partition -DriveLetter C).DiskNumber',
    "  $oldId = '{0:X8}' -f [uint32](Get-Disk -Number $n).Signature",
    '  $sys = Get-Partition -DiskNumber $n | Where-Object { $_.IsActive } | Select-Object -First 1',
    '  $letter = [string]$sys.DriveLetter',
    '  $mounted = $false',
    "  if (-not $letter -or $letter -eq [string][char]0) { Add-PartitionAccessPath -DiskNumber $n -PartitionNumber $sys.PartitionNumber -AccessPath 'S:'; $letter = 'S'; $mounted = $true }",
    '  $store = "${letter}:\\Boot\\BCD"',
    "  if (-not (Test-Path $store)) { throw 'BCD not found' }",
    `  SetDiskId $n '${identity.diskSignature}'`,
    '  if (-not (FixBcd $store $letter)) {',
    '    SetDiskId $n $oldId; FixBcd $store $letter | Out-Null',
    '    throw "BCD update failed, signature restored"',
    '  }',
    "  if ($mounted) { Remove-PartitionAccessPath -DiskNumber $n -PartitionNumber $sys.PartitionNumber -AccessPath 'S:' }",
    '  $volResult += " disk=" + (Get-Disk -Number $n).Signature',
    '} catch { $volResult += " disk=FAILED(" + $_.Exception.Message + ")" }',
  ];
}
