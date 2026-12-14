import { PROFILE_ID_ALPHABET, PROFILE_ID_GENERATED_LENGTH } from './constants.ts';
import { ProfileError } from './errors.ts';
import { randomString, systemRng, type Rng } from './rng.ts';

/** Первый символ — буква или цифра, чтобы id никогда не был похож на опцию командной строки. */
const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function generateProfileId(rng: Rng = systemRng): string {
  return randomString(rng, PROFILE_ID_ALPHABET, PROFILE_ID_GENERATED_LENGTH);
}

export function isValidProfileId(id: unknown): id is string {
  return typeof id === 'string' && PROFILE_ID_PATTERN.test(id);
}

export function assertValidProfileId(id: unknown): asserts id is string {
  if (!isValidProfileId(id)) {
    throw new ProfileError('bad-id', 'Недопустимый номер профиля: разрешены только латинские буквы, цифры и дефис (до 32 знаков).');
  }
}
