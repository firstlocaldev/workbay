import { createHash, randomInt } from 'node:crypto';

/** Источник случайности: настоящий в работе, детерминированный в тестах. */
export interface Rng {
  /** Целое от 0 до maxExclusive - 1. */
  int(maxExclusive: number): number;
}

export const systemRng: Rng = {
  int: (maxExclusive) => randomInt(maxExclusive),
};

/** Детерминированный генератор (mulberry32) из строки seed. */
export function createSeededRng(seed: string): Rng {
  let state = createHash('sha256').update(seed).digest().readUInt32LE(0);
  return {
    int(maxExclusive) {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      const unit = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      return Math.floor(unit * maxExclusive);
    },
  };
}

export function pick<T>(rng: Rng, items: readonly T[]): T {
  const item = items[rng.int(items.length)];
  if (item === undefined) throw new Error('pick: пустой список');
  return item;
}

export function randomString(rng: Rng, alphabet: string, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[rng.int(alphabet.length)];
  return out;
}
