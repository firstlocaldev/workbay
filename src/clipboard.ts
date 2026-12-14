import { PASTE_MAX_CHARS } from './paste-text.ts';
import { runPowerShell, type PowerShellRunner } from './dpapi.ts';

/** Текст из буфера обмена этого ПК. Скрипт зашит в код; ответ приходит base64 (кодировка консоли ломает русские буквы); лишнее обрезается на месте. */
const READ_SCRIPT =
  "$ErrorActionPreference='Stop'; $t = Get-Clipboard -Raw; if ($null -eq $t) { $t = '' }; " +
  `$t = $t.Substring(0, [Math]::Min($t.Length, ${PASTE_MAX_CHARS + 1})); ` +
  '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t))';

export function readHostClipboard(run: PowerShellRunner = runPowerShell): Promise<string> {
  return run(READ_SCRIPT, '').then((out) => Buffer.from(out.trim(), 'base64').toString('utf8'));
}
