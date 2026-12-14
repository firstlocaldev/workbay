import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { APP_NAME, TOKEN_HEADER } from './app-server.ts';

/** Где слушает уже запущенное приложение и его токен (файл лежит в папке данных, доступной только текущему пользователю). */
export interface InstanceInfo {
  port: number;
  token: string;
  pid: number;
}

const FILE_NAME = 'app-instance.json';
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const PING_TIMEOUT_MS = 2_000;

type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** Файл «приложение уже запущено»: по нему второй запуск находит первое и просто открывает окно. */
export class InstanceFile {
  private readonly file: string;

  constructor(home: string) {
    this.file = path.join(path.resolve(home), FILE_NAME);
  }

  async read(): Promise<InstanceInfo | undefined> {
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8')) as Partial<InstanceInfo> | null;
      if (data && Number.isInteger(data.port) && data.port! > 0 && data.port! < 65536 && typeof data.token === 'string' && TOKEN_PATTERN.test(data.token) && Number.isInteger(data.pid)) {
        return { port: data.port!, token: data.token, pid: data.pid! };
      }
    } catch {
      // нет файла или он испорчен — считаем, что приложение не запущено
    }
    return undefined;
  }

  async write(info: InstanceInfo): Promise<void> {
    const temporary = `${this.file}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(info));
    await rename(temporary, this.file);
  }

  /** Убирает файл, только если он наш (иначе можно стереть запись нового запуска). */
  async removeIfOwn(pid: number): Promise<void> {
    if ((await this.read())?.pid === pid) await rm(this.file, { force: true });
  }
}

/** Отвечает ли по записанному адресу именно Workbay (а не что-то случайное на том же порту). */
export async function isInstanceAlive(info: InstanceInfo, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${info.port}/api/ping`, {
      headers: { [TOKEN_HEADER]: info.token },
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { app?: unknown };
    return body.app === APP_NAME;
  } catch {
    return false;
  }
}
