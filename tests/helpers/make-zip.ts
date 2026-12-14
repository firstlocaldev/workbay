import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipEntry {
  name: string;
  data: Buffer;
  /** 0 — без сжатия, 8 — deflate (по умолчанию). */
  method?: 0 | 8;
  /** Подменить заявленный несжатый размер (лживый заголовок). */
  declaredSize?: number;
  /** Подменить CRC. */
  crc?: number;
  /** Признак шифрования (бит 0). */
  encrypted?: boolean;
}

export interface ZipOptions {
  /** Писать размеры и смещения в ZIP64-полях (как архиваторы для файлов > 4 ГБ). */
  zip64?: boolean;
}

function u16(value: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(value);
  return b;
}
function u32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value >>> 0);
  return b;
}
function u64(value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value));
  return b;
}

/** Небольшой писатель ZIP для тестов (локальные заголовки, центральный каталог, по желанию ZIP64). */
export function makeZip(entries: readonly ZipEntry[], options: ZipOptions = {}): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 8;
    const body = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const crc = entry.crc ?? crc32(entry.data);
    const size = entry.declaredSize ?? entry.data.length;
    const flags = entry.encrypted ? 1 : 0;
    const extraLocal = Buffer.alloc(0);
    const local = Buffer.concat([
      u32(0x04034b50), u16(45), u16(flags), u16(method), u16(0), u16(0x21), u32(crc),
      u32(body.length), u32(size), u16(name.length), u16(extraLocal.length), name, extraLocal,
    ]);
    parts.push(local, body);
    const extraCentral = options.zip64
      ? Buffer.concat([u16(0x0001), u16(24), u64(size), u64(body.length), u64(offset)])
      : Buffer.alloc(0);
    central.push(Buffer.concat([
      u32(0x02014b50), u16(45), u16(45), u16(flags), u16(method), u16(0), u16(0x21), u32(crc),
      u32(options.zip64 ? 0xffffffff : body.length), u32(options.zip64 ? 0xffffffff : size), u16(name.length), u16(extraCentral.length),
      u16(0), u16(0), u16(0), u32(0), u32(options.zip64 ? 0xffffffff : offset), name, extraCentral,
    ]));
    offset += local.length + body.length;
  }
  const centralBuffer = Buffer.concat(central);
  const centralOffset = offset;
  const tail: Buffer[] = [centralBuffer];
  if (options.zip64) {
    const eocd64Offset = centralOffset + centralBuffer.length;
    tail.push(
      Buffer.concat([u32(0x06064b50), u64(44), u16(45), u16(45), u32(0), u32(0), u64(entries.length), u64(entries.length), u64(centralBuffer.length), u64(centralOffset)]),
      Buffer.concat([u32(0x07064b50), u32(0), u64(eocd64Offset), u32(1)]),
    );
  }
  tail.push(Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(options.zip64 ? 0xffff : entries.length), u16(options.zip64 ? 0xffff : entries.length),
    u32(options.zip64 ? 0xffffffff : centralBuffer.length), u32(options.zip64 ? 0xffffffff : centralOffset), u16(0),
  ]));
  return Buffer.concat([...parts, ...tail]);
}
