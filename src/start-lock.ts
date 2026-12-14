import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { START_LOCK_FILE_NAME, START_LOCK_STALE_MS } from './constants.ts';
import { profilePaths } from './paths.ts';

export type ReleaseLock = () => Promise<void>;

/**
 * Замок «профиль уже запускается»: второй запуск (двойной клик по ярлыку, кнопка в окне и ярлык одновременно) не должен
 * стартовать шлюз и ВМ второй раз. Работает между процессами: файл создаётся только если его ещё нет.
 */
export class StartLock {
  private readonly home: string;
  private readonly now: () => number;

  constructor(home: string, now: () => number = Date.now) {
    this.home = home;
    this.now = now;
  }

  /** Занять замок профиля: функция освобождения или null, если запуск уже идёт. */
  async acquire(id: string): Promise<ReleaseLock | null> {
    const { dir } = profilePaths(this.home, id);
    const file = path.join(dir, START_LOCK_FILE_NAME);
    await mkdir(dir, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await writeFile(file, String(process.pid), { flag: 'wx' });
        return () => rm(file, { force: true });
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
        if (!(await this.isStale(file))) return null;
        await rm(file, { force: true });
      }
    }
    return null;
  }

  private async isStale(file: string): Promise<boolean> {
    try {
      return this.now() - (await stat(file)).mtimeMs > START_LOCK_STALE_MS;
    } catch {
      return true;
    }
  }
}
