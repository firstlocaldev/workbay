import { COMPUTER_NAME_PREFIX, COMPUTER_NAME_SUFFIX_LENGTH } from './constants.ts';
import { DISK_MODELS, HARDWARE_SETS, NIC_OUIS, SCREEN_MODES, USER_NAMES, type ScreenMode } from './fingerprint-data.ts';
import { pick, randomString, systemRng, type Rng } from './rng.ts';
import { deriveVolumeIds } from './windows-identity.ts';

export interface Fingerprint {
  hardwareSetId: string;
  system: { vendor: string; product: string; version: string; family: string; sku: string; serial: string };
  board: { vendor: string; product: string; version: string; serial: string };
  bios: { vendor: string; version: string; releaseDate: string; releaseMajor: number; releaseMinor: number };
  systemUuid: string;
  disk: { model: string; firmware: string; serial: string };
  /** MAC без разделителей, заглавными: 3C970E123456. */
  mac: string;
  computerName: string;
  userName: string;
  /** Разрешение экрана Windows; нет (старый профиль) — 1920×1080. */
  screen?: ScreenMode;
}

const DIGITS = '0123456789';
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const ALNUM = DIGITS + LETTERS;
const DELL_TAG_ALPHABET = '0123456789BCDFGHJKLMNPQRSTVWXYZ';
const HEX = '0123456789abcdef';
const UUID_VARIANTS = '89ab';
const MAC_SUFFIX_LENGTH = 6;
const USER_NAME_SUFFIX_DIGITS = 2;
const MAX_UNIQUE_ATTEMPTS = 100;

/** Подставляет в шаблон случайные символы (см. описание шаблонов в fingerprint-data.ts). */
export function fillTemplate(rng: Rng, template: string): string {
  let out = '';
  for (const ch of template) {
    if (ch === '#') out += randomString(rng, DIGITS, 1);
    else if (ch === '@') out += randomString(rng, LETTERS, 1);
    else if (ch === '*') out += randomString(rng, ALNUM, 1);
    else if (ch === '~') out += randomString(rng, DELL_TAG_ALPHABET, 1);
    else out += ch;
  }
  return out;
}

function generateUuidV4(rng: Rng): string {
  const h = (n: number) => randomString(rng, HEX, n);
  return `${h(8)}-${h(4)}-4${h(3)}-${randomString(rng, UUID_VARIANTS, 1)}${h(3)}-${h(12)}`;
}

/** Разрешение с учётом весов: чаще всего 1920×1080. */
function pickScreen(rng: Rng): ScreenMode {
  let roll = rng.int(SCREEN_MODES.reduce((sum, mode) => sum + mode.weight, 0));
  for (const mode of SCREEN_MODES) {
    if (roll < mode.weight) return { width: mode.width, height: mode.height };
    roll -= mode.weight;
  }
  throw new Error('pickScreen: пустой список');
}

/** Один отпечаток. Без rng — настоящая случайность, с rng (seed) — повторяемый результат для тестов. */
export function generateFingerprint(rng: Rng = systemRng): Fingerprint {
  const set = pick(rng, HARDWARE_SETS);
  const disk = pick(rng, DISK_MODELS);
  return {
    hardwareSetId: set.id,
    system: {
      vendor: set.system.vendor,
      product: set.system.product,
      version: set.system.version,
      family: set.system.family,
      sku: set.system.sku,
      serial: fillTemplate(rng, set.system.serialTemplate),
    },
    board: {
      vendor: set.board.vendor,
      product: set.board.product,
      version: set.board.version,
      serial: fillTemplate(rng, set.board.serialTemplate),
    },
    bios: { ...set.bios },
    systemUuid: generateUuidV4(rng),
    disk: { model: disk.model, firmware: disk.firmware, serial: fillTemplate(rng, disk.serialTemplate) },
    mac: pick(rng, NIC_OUIS) + randomString(rng, '0123456789ABCDEF', MAC_SUFFIX_LENGTH),
    computerName: COMPUTER_NAME_PREFIX + randomString(rng, ALNUM, COMPUTER_NAME_SUFFIX_LENGTH),
    userName: pick(rng, USER_NAMES) + randomString(rng, DIGITS, USER_NAME_SUFFIX_DIGITS),
    screen: pickScreen(rng),
  };
}

/** Поля, которые не должны совпадать у двух профилей. */
function uniqueKeys(f: Fingerprint): string[] {
  const { volumeSerial, diskSignature } = deriveVolumeIds(f);
  return [f.system.serial, f.board.serial, f.systemUuid, f.disk.serial, f.mac, f.computerName, volumeSerial, diskSignature].map((v, i) => `${i}:${v}`);
}

/** Отпечаток, не совпадающий ни по одному уникальному полю с уже существующими. */
export function generateUniqueFingerprint(rng: Rng = systemRng, existing: readonly Fingerprint[] = []): Fingerprint {
  const taken = new Set(existing.flatMap(uniqueKeys));
  for (let attempt = 0; attempt < MAX_UNIQUE_ATTEMPTS; attempt++) {
    const candidate = generateFingerprint(rng);
    if (!uniqueKeys(candidate).some((key) => taken.has(key))) return candidate;
  }
  throw new Error('Не удалось подобрать уникальный отпечаток');
}
