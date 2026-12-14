import { gzipSync } from 'node:zlib';
import { ProfileError } from './errors.ts';

export interface TarEntry {
  /** Путь внутри архива, относительный, без «..». */
  path: string;
  mode: number;
  content?: Buffer | string;
  /** Если задано — запись является символической ссылкой на этот путь. */
  symlink?: string;
}

const BLOCK = 512;
const NAME_MAX = 100;
const DIR_MODE = 0o755;

function checkPath(path: string): void {
  const bad =
    !path || path.length >= NAME_MAX || path.startsWith('/') || path.includes('\0') || path.includes('\\') ||
    path.split('/').some((part) => part === '' || part === '..' || part === '.');
  if (bad) throw new ProfileError('bad-tar-path', 'Недопустимый путь внутри архива шлюза.');
}

function field(text: string, length: number): Buffer {
  const buf = Buffer.alloc(length);
  buf.write(text, 'latin1');
  return buf;
}

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0');
}

function header(name: string, mode: number, size: number, type: string, link: string): Buffer {
  const h = Buffer.alloc(BLOCK);
  const put = (offset: number, buf: Buffer) => buf.copy(h, offset);
  put(0, field(name, 100));
  put(100, field(octal(mode, 8), 8));
  put(108, field(octal(0, 8), 8)); // uid root
  put(116, field(octal(0, 8), 8)); // gid root
  put(124, field(octal(size, 12), 12));
  put(136, field(octal(0, 12), 12)); // mtime 0: архив воспроизводим
  h.fill(0x20, 148, 156);
  put(156, field(type, 1));
  put(157, field(link, 100));
  put(257, field('ustar\0' + '00', 8));
  put(265, field('root', 32));
  put(297, field('root', 32));
  const sum = h.reduce((a, b) => a + b, 0);
  put(148, field(`${octal(sum, 7)}\0 `.slice(0, 8), 8));
  return h;
}

/** Минимальный писатель ustar: владелец root, mtime 0. */
export function buildTar(entries: readonly TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  const dirs = new Set<string>();

  for (const entry of entries) {
    checkPath(entry.path);
    const parts = entry.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = `${parts.slice(0, i).join('/')}/`;
      if (dirs.has(dir)) continue;
      dirs.add(dir);
      blocks.push(header(dir, DIR_MODE, 0, '5', ''));
    }
    if (entry.symlink !== undefined) {
      if (entry.symlink.length >= NAME_MAX || entry.symlink.includes('\0')) {
        throw new ProfileError('bad-tar-path', 'Недопустимый путь ссылки внутри архива шлюза.');
      }
      blocks.push(header(entry.path, entry.mode, 0, '2', entry.symlink));
      continue;
    }
    const data = Buffer.from(entry.content ?? '');
    blocks.push(header(entry.path, entry.mode, data.length, '0', ''));
    blocks.push(data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(blocks);
}

/** ustar + gzip. Достаточно для apkovl Alpine. */
export function buildTarGz(entries: readonly TarEntry[]): Buffer {
  return gzipSync(buildTar(entries), { level: 9 });
}
