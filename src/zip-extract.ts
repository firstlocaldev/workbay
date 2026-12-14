import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, crc32 } from 'node:zlib';
import { ProfileError } from './errors.ts';

/**
 * Достаёт из ZIP ровно одну запись с нужным расширением в ЗАРАНЕЕ заданный файл. Имя записи на диск не попадает
 * (zip-slip невозможен по построению), небезопасные имена в архиве всё равно отклоняются. Поддержаны stored/deflate и ZIP64.
 * Лимит размера проверяется дважды: по заявленному в архиве и по фактически записанному (заголовок может лгать).
 */

export interface ExtractOptions {
  /** Расширение записи, например «.ova» (без учёта регистра). */
  extension: string;
  destFile: string;
  maxBytes: number;
}

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const EOCD_MIN_SIZE = 22;
const EOCD_SEARCH_BYTES = EOCD_MIN_SIZE + 0xffff;
const LOCATOR64_SIZE = 20;
const CENTRAL_HEADER_SIZE = 46;
const LOCAL_HEADER_SIZE = 30;
const MAX_CENTRAL_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const FLAG_ENCRYPTED = 1;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const EXTRA_ZIP64 = 0x0001;

interface Entry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

const bad = (message: string, code = 'bad-zip'): ProfileError => new ProfileError(code, message);
const BROKEN = 'Архив повреждён или это не ZIP-файл.';
const TOO_LARGE = 'Образ слишком большой.';

function safeNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw bad(BROKEN);
  return Number(value);
}

async function readAt(handle: Awaited<ReturnType<typeof open>>, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw bad(BROKEN);
  return buffer;
}

async function readCentralDirectory(handle: Awaited<ReturnType<typeof open>>, fileSize: number): Promise<{ offset: number; size: number; count: number }> {
  if (fileSize < EOCD_MIN_SIZE) throw bad(BROKEN);
  const tailLength = Math.min(fileSize, EOCD_SEARCH_BYTES);
  const tailStart = fileSize - tailLength;
  const tail = await readAt(handle, tailStart, tailLength);
  let at = -1;
  for (let i = tail.length - EOCD_MIN_SIZE; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD) { at = i; break; }
  }
  if (at < 0) throw bad(BROKEN);
  let count = tail.readUInt16LE(at + 10);
  let size = tail.readUInt32LE(at + 12);
  let offset = tail.readUInt32LE(at + 16);
  if (count === MAX16 || size === MAX32 || offset === MAX32) {
    const locatorAt = tailStart + at - LOCATOR64_SIZE;
    if (locatorAt < 0) throw bad(BROKEN);
    const locator = await readAt(handle, locatorAt, LOCATOR64_SIZE);
    if (locator.readUInt32LE(0) !== SIG_LOCATOR64) throw bad(BROKEN);
    const eocd64At = safeNumber(locator.readBigUInt64LE(8));
    if (eocd64At + 56 > fileSize) throw bad(BROKEN);
    const eocd64 = await readAt(handle, eocd64At, 56);
    if (eocd64.readUInt32LE(0) !== SIG_EOCD64) throw bad(BROKEN);
    count = safeNumber(eocd64.readBigUInt64LE(32));
    size = safeNumber(eocd64.readBigUInt64LE(40));
    offset = safeNumber(eocd64.readBigUInt64LE(48));
  }
  if (count > MAX_ENTRIES || size > MAX_CENTRAL_BYTES || offset + size > fileSize) throw bad(BROKEN);
  return { offset, size, count };
}

/** ZIP64: значения, не поместившиеся в 32 бита (0xFFFFFFFF), лежат в дополнительном поле 0x0001 в порядке «размер, сжатый размер, смещение». */
function applyZip64(extra: Buffer, entry: Entry, raw: { size: number; compressedSize: number; localOffset: number }): void {
  for (let at = 0; at + 4 <= extra.length;) {
    const id = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    const body = extra.subarray(at + 4, at + 4 + length);
    if (id === EXTRA_ZIP64) {
      let cursor = 0;
      const next = (): number => {
        if (cursor + 8 > body.length) throw bad(BROKEN);
        const value = safeNumber(body.readBigUInt64LE(cursor));
        cursor += 8;
        return value;
      };
      if (raw.size === MAX32) entry.size = next();
      if (raw.compressedSize === MAX32) entry.compressedSize = next();
      if (raw.localOffset === MAX32) entry.localOffset = next();
    }
    at += 4 + length;
  }
}

function parseEntries(directory: Buffer, count: number): Entry[] {
  const entries: Entry[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + CENTRAL_HEADER_SIZE > directory.length || directory.readUInt32LE(at) !== SIG_CENTRAL) throw bad(BROKEN);
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    const end = at + CENTRAL_HEADER_SIZE + nameLength + extraLength + commentLength;
    if (end > directory.length) throw bad(BROKEN);
    const raw = { compressedSize: directory.readUInt32LE(at + 20), size: directory.readUInt32LE(at + 24), localOffset: directory.readUInt32LE(at + 42) };
    const entry: Entry = {
      name: directory.toString('utf8', at + CENTRAL_HEADER_SIZE, at + CENTRAL_HEADER_SIZE + nameLength),
      flags: directory.readUInt16LE(at + 8),
      method: directory.readUInt16LE(at + 10),
      crc: directory.readUInt32LE(at + 16),
      ...raw,
    };
    applyZip64(directory.subarray(at + CENTRAL_HEADER_SIZE + nameLength, at + CENTRAL_HEADER_SIZE + nameLength + extraLength), entry, raw);
    entries.push(entry);
    at = end;
  }
  return entries;
}

/** Имя записи, которое могло бы выйти за папку распаковки: абсолютное, с буквой диска, с «..». Мы такие архивы не принимаем вовсе. */
function isUnsafeName(name: string): boolean {
  const normal = name.replace(/\\/g, '/');
  return normal.startsWith('/') || normal.includes(':') || normal.includes('\0') || normal.split('/').includes('..');
}

/** Считает фактически записанное: обрывает на лимите (и на заявленном размере записи) и сверяет CRC в конце. */
class Counter extends Transform {
  bytes = 0;
  crc = 0;
  private readonly limit: number;

  constructor(limit: number) {
    super();
    this.limit = limit;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null, data?: Buffer) => void): void {
    this.bytes += chunk.length;
    if (this.bytes > this.limit) {
      done(bad(TOO_LARGE, 'zip-too-large'));
      return;
    }
    this.crc = crc32(chunk, this.crc);
    done(null, chunk);
  }
}

export async function extractSingleEntry(zipPath: string, options: ExtractOptions): Promise<void> {
  try {
    await extract(zipPath, options);
  } catch (error) {
    await rm(options.destFile, { force: true });
    throw error instanceof ProfileError ? error : bad('Не удалось распаковать архив: он повреждён или на диске не хватает места.');
  }
}

async function extract(zipPath: string, options: ExtractOptions): Promise<void> {
  const fileSize = (await stat(zipPath)).size;
  const handle = await open(zipPath, 'r');
  let entry: Entry;
  let dataStart: number;
  try {
    const { offset, size, count } = await readCentralDirectory(handle, fileSize);
    const entries = parseEntries(await readAt(handle, offset, size), count);
    if (entries.some((e) => isUnsafeName(e.name))) throw bad('В архиве есть записи с недопустимыми именами. Архив не принят.');
    const wanted = entries.filter((e) => !e.name.endsWith('/') && e.name.toLowerCase().endsWith(options.extension.toLowerCase()));
    if (wanted.length !== 1) throw bad(`В архиве должен быть ровно один файл ${options.extension}: найдено ${wanted.length}.`);
    entry = wanted[0]!;
    if (entry.flags & FLAG_ENCRYPTED) throw bad('Архив защищён паролем: распакуйте его сами и выберите файл .ova.');
    if (entry.method !== METHOD_STORED && entry.method !== METHOD_DEFLATE) throw bad('Этот способ сжатия не поддерживается. Распакуйте архив сами и выберите файл .ova.');
    if (entry.size > options.maxBytes) throw bad(TOO_LARGE, 'zip-too-large');
    if (entry.compressedSize === 0 || entry.size === 0 || entry.localOffset + LOCAL_HEADER_SIZE > fileSize) throw bad(BROKEN);
    if (entry.method === METHOD_STORED && entry.compressedSize !== entry.size) throw bad(BROKEN);
    const local = await readAt(handle, entry.localOffset, LOCAL_HEADER_SIZE);
    if (local.readUInt32LE(0) !== SIG_LOCAL) throw bad(BROKEN);
    dataStart = entry.localOffset + LOCAL_HEADER_SIZE + local.readUInt16LE(26) + local.readUInt16LE(28);
    if (dataStart + entry.compressedSize > fileSize) throw bad(BROKEN);
  } finally {
    await handle.close();
  }

  await mkdir(path.dirname(options.destFile), { recursive: true });
  const counter = new Counter(Math.min(options.maxBytes, entry.size));
  const source = createReadStream(zipPath, { start: dataStart, end: dataStart + entry.compressedSize - 1 });
  const target = createWriteStream(options.destFile, { flags: 'wx' });
  if (entry.method === METHOD_DEFLATE) await pipeline(source, createInflateRaw(), counter, target);
  else await pipeline(source, counter, target);
  if (counter.bytes !== entry.size || counter.crc !== entry.crc) throw bad('Образ в архиве повреждён (не совпала контрольная сумма).');
}
