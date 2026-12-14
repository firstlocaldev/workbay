import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isValidProfileId } from './profile-id.ts';
import { pickGeo } from './profile.ts';
import type { ProxyProbeResult } from './proxy-probe.ts';

/** Итог последней проверки прокси профиля (только то, что можно показывать: IP выхода, страна, время). */
export interface ProxyCheckRecord {
  ok: boolean;
  /** IP выхода прокси при успешной проверке. */
  ip?: string;
  country?: string;
  /** Причина неудачи (готовый текст проверки, без логина и пароля). */
  reason?: string;
  at: string;
}

const FILE_NAME = 'proxy-checks.json';
const IP_PATTERN = /^[0-9a-f:.]{3,45}$/i;
const REASON_MAX_LENGTH = 200;

/** Память о последних проверках прокси: показывается в списке («IP при последней проверке»). Лежит рядом с профилями, пароля там нет. */
export class ProxyCheckHistory {
  private readonly file: string;
  private records = new Map<string, ProxyCheckRecord>();
  private loaded = false;

  constructor(home: string) {
    this.file = path.join(path.resolve(home), FILE_NAME);
  }

  async get(id: string): Promise<ProxyCheckRecord | undefined> {
    await this.load();
    return this.records.get(id);
  }

  async record(id: string, result: ProxyProbeResult, now: Date = new Date()): Promise<void> {
    if (!isValidProfileId(id)) return;
    await this.load();
    const at = now.toISOString();
    this.records.set(id, result.ok
      ? { ok: true, ip: result.ip, ...pickGeo({ country: result.country }), at }
      : { ok: false, reason: result.reason.slice(0, REASON_MAX_LENGTH), at });
    await this.save();
  }

  async forget(id: string): Promise<void> {
    await this.load();
    if (this.records.delete(id)) await this.save();
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const data: unknown = JSON.parse(await readFile(this.file, 'utf8'));
      if (data === null || typeof data !== 'object' || Array.isArray(data)) return;
      for (const [id, raw] of Object.entries(data)) {
        const record = readRecord(raw);
        if (isValidProfileId(id) && record) this.records.set(id, record);
      }
    } catch {
      // нет файла или он испорчен — начинаем с пустой памяти
    }
  }

  private async save(): Promise<void> {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(Object.fromEntries(this.records)), { flag: 'w' });
      await rename(temporary, this.file);
    } catch {
      await rm(temporary, { force: true });
    }
  }
}

/** Запись из файла берётся только в проверенном виде: файл правит человек или кто угодно на диске. */
function readRecord(raw: unknown): ProxyCheckRecord | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const item = raw as Record<string, unknown>;
  const at = typeof item['at'] === 'string' && !Number.isNaN(Date.parse(item['at'])) ? item['at'] : undefined;
  if (!at) return undefined;
  if (item['ok'] === true && typeof item['ip'] === 'string' && IP_PATTERN.test(item['ip'])) {
    return { ok: true, ip: item['ip'], ...pickGeo({ country: typeof item['country'] === 'string' ? item['country'] : '' }), at };
  }
  if (item['ok'] === false && typeof item['reason'] === 'string') return { ok: false, reason: item['reason'].slice(0, REASON_MAX_LENGTH), at };
  return undefined;
}
