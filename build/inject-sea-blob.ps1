param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$Blob
)
# Кладёт blob приложения в ресурс NODE_SEA_BLOB (RCDATA) копии node.exe: то же, что делает postject на Windows.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WorkbayResourceUpdate {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr BeginUpdateResource(string fileName, bool deleteExisting);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool UpdateResource(IntPtr update, IntPtr type, string name, ushort language, byte[] data, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool EndUpdateResource(IntPtr update, bool discard);
}
"@
$data = [System.IO.File]::ReadAllBytes($Blob)
$update = [WorkbayResourceUpdate]::BeginUpdateResource($Exe, $false)
if ($update -eq [IntPtr]::Zero) { throw "BeginUpdateResource: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
$RT_RCDATA = [IntPtr]10
if (-not [WorkbayResourceUpdate]::UpdateResource($update, $RT_RCDATA, 'NODE_SEA_BLOB', 1033, $data, [uint32]$data.Length)) {
  [void][WorkbayResourceUpdate]::EndUpdateResource($update, $true)
  throw "UpdateResource: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
}
if (-not [WorkbayResourceUpdate]::EndUpdateResource($update, $false)) { throw "EndUpdateResource: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
