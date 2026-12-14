import { runPowerShell, type PowerShellRunner } from './dpapi.ts';
import { ProfileError } from './errors.ts';

/** Результат проверки цифровой подписи файла средствами Windows (Get-AuthenticodeSignature). */
export interface SignatureInfo {
  /** «Valid», «NotSigned», «HashMismatch», «NotTrusted» … как у Windows. */
  status: string;
  /** Subject сертификата издателя («CN=…, O=…, C=…»); у неподписанного файла пусто. */
  subject: string;
}

export type SignatureReader = (filePath: string) => Promise<SignatureInfo>;

const READ_STDIN = '[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))|ConvertFrom-Json';

// Путь приходит только через stdin; ответ — JSON в base64 (русские буквы в консольной кодировке портятся).
const SIGNATURE_SCRIPT =
  `$ErrorActionPreference='Stop'; $d=${READ_STDIN}; $s=Get-AuthenticodeSignature -LiteralPath $d.path; ` +
  '$subject=""; if($s.SignerCertificate){$subject=$s.SignerCertificate.Subject}; ' +
  '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((@{status=$s.Status.ToString();subject=$subject}|ConvertTo-Json -Compress)))';

export function createSignatureReader(run: PowerShellRunner = runPowerShell): SignatureReader {
  return async (filePath) => {
    const stdin = Buffer.from(JSON.stringify({ path: filePath }), 'utf8').toString('base64');
    let out: string;
    try {
      out = await run(SIGNATURE_SCRIPT, stdin);
    } catch {
      throw new ProfileError('signature-check', 'Не удалось проверить цифровую подпись файла средствами Windows.');
    }
    try {
      const parsed = JSON.parse(Buffer.from(out.trim(), 'base64').toString('utf8')) as { status?: unknown; subject?: unknown };
      return { status: String(parsed.status ?? ''), subject: String(parsed.subject ?? '') };
    } catch {
      throw new ProfileError('signature-check', 'Не удалось разобрать результат проверки подписи файла.');
    }
  };
}

/** Организации (O=…) из Subject сертификата. */
export function subjectOrganizations(subject: string): string[] {
  const found: string[] = [];
  const pattern = /(?:^|,\s*)O=(?:"([^"]*)"|([^,]*))/g;
  for (const match of subject.matchAll(pattern)) found.push((match[1] ?? match[2] ?? '').trim());
  return found;
}

/** Подпись действительна и издатель — ровно ожидаемая организация (не «содержит», а равна). */
export function isSignedBy(info: SignatureInfo, organization: string): boolean {
  return info.status === 'Valid' && subjectOrganizations(info.subject).includes(organization);
}
