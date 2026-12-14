import { createHash } from 'node:crypto';
import type { Fingerprint } from './fingerprint.ts';

/**
 * «Реестровые» отпечатки Windows, одинаковые у всех клонов шаблона: дата установки, ProductId, идентификатор SQM,
 * GUID профиля оборудования. Значения выводятся из отпечатка профиля детерминированно (повтор даёт то же самое),
 * у разных профилей они разные. Применяются скриптом первого запуска.
 */
export interface WindowsIdentity {
  /** Секунды Unix: значение InstallDate. */
  installDateUnix: number;
  /** FILETIME (100 нс с 1601): значение InstallTime. Строкой — число не помещается в безопасное целое JS. */
  installTimeFileTime: string;
  productId: string;
  sqmMachineId: string;
  hwProfileGuid: string;
  /** Серийный номер тома NTFS: 16 hex-цифр (8 байт загрузочного сектора, смещение 0x48). `vol` показывает младшие 32 бита. */
  volumeSerial: string;
  /** Подпись диска MBR: 8 hex-цифр, не 0 (команда diskpart `uniqueid disk id=`). */
  diskSignature: string;
}

const SECONDS_PER_DAY = 86_400;
const FILETIME_UNIX_EPOCH_SECONDS = 11_644_473_600n;
const FILETIME_TICKS_PER_SECOND = 10_000_000n;
const MIN_AGE_DAYS = 45;
const AGE_SPREAD_DAYS = 600;
const PRODUCT_ID_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function digest(fingerprint: Fingerprint, purpose: string): Buffer {
  return createHash('sha256').update(`workbay-identity:${purpose}:${fingerprint.systemUuid}:${fingerprint.mac}`).digest();
}

function guidFrom(bytes: Buffer): string {
  const hex = bytes.subarray(0, 16).toString('hex').toUpperCase();
  const variant = '89AB'[bytes[8]! % 4]!;
  return `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}}`;
}

/** Первые `count` байт — hex заглавными; нулевое значение (недопустимо для подписи и серийника) заменяется единицей. */
function hexFrom(bytes: Buffer, count: number): string {
  const head = Buffer.from(bytes.subarray(0, count));
  if (head.every((b) => b === 0)) head[count - 1] = 1;
  return head.toString('hex').toUpperCase();
}

function digits(bytes: Buffer, from: number, count: number): string {
  let out = '';
  for (let i = 0; i < count; i++) out += String(bytes[from + i]! % 10);
  return out;
}

export function deriveWindowsIdentity(fingerprint: Fingerprint, createdAt: string): WindowsIdentity {
  const date = digest(fingerprint, 'install-date');
  const created = Math.floor(Date.parse(createdAt) / 1000);
  const ageDays = MIN_AGE_DAYS + (date.readUInt32BE(0) % AGE_SPREAD_DAYS);
  const installDateUnix = created - ageDays * SECONDS_PER_DAY - (date.readUInt32BE(4) % SECONDS_PER_DAY);
  const product = digest(fingerprint, 'product-id');
  const suffix = [0, 1, 2].map((i) => PRODUCT_ID_LETTERS[product[10 + i]! % PRODUCT_ID_LETTERS.length]).join('');
  return {
    installDateUnix,
    installTimeFileTime: String((BigInt(installDateUnix) + FILETIME_UNIX_EPOCH_SECONDS) * FILETIME_TICKS_PER_SECOND),
    productId: `00330-8${digits(product, 0, 4)}-${digits(product, 4, 5)}-AA${suffix}`,
    sqmMachineId: guidFrom(digest(fingerprint, 'sqm-machine-id')),
    hwProfileGuid: guidFrom(digest(fingerprint, 'hw-profile-guid')),
    ...deriveVolumeIds(fingerprint),
  };
}

/** Серийник тома и подпись диска: зависят только от отпечатка (не от даты создания), поэтому годятся и для проверки уникальности. */
export function deriveVolumeIds(fingerprint: Fingerprint): Pick<WindowsIdentity, 'volumeSerial' | 'diskSignature'> {
  return {
    volumeSerial: hexFrom(digest(fingerprint, 'volume-serial'), 8),
    diskSignature: hexFrom(digest(fingerprint, 'disk-signature'), 4),
  };
}
