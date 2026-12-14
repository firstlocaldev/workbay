import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  INSTALLER_IDLE_TIMEOUT_MS, INSTALLER_MAX_REDIRECTS, TEMPLATE_ISO_MIN_BYTES, WINDOWS_ISO_DIR_NAME, WINDOWS_ISO_DOWNLOAD_ATTEMPTS,
  WINDOWS_ISO_FREE_MARGIN_BYTES, WINDOWS_ISO_MAX_BYTES, WINDOWS_ISO_PART_SUFFIX, WINDOWS_ISO_PROGRESS_STEP_PERCENT,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import { windowsLanguageById, type WindowsLanguage } from './windows-choice.ts';
import { ISO_BLOCKED_MESSAGE, MicrosoftIsoLinks, WINDOWS_ISO_DOWNLOAD_HOSTS, isAllowedMicrosoftUrl } from './windows-iso-links.ts';

export const BYTES_PER_GB = 1024 ** 3;
const gbText = (bytes: number): string => (bytes / BYTES_PER_GB).toFixed(1);
const percentOf = (done: number, total: number): number => Math.floor((done / total) * 100);
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;
const CONTENT_RANGE_UNSATISFIED = /^bytes \*\/(\d+)$/;
const BLOCKED_STATUSES: ReadonlySet<number> = new Set([403, 429, 451]);

/** Имя скачанного файла строится только из нашего кода языка: ничего из ответа Microsoft в путь не попадает. */
export const windowsIsoFileName = (language: WindowsLanguage): string => `Win10_22H2_${language.id}_x64.iso`;

export interface WindowsIsoSourceDeps {
  /** Папка данных (WORKBAY_HOME): образы лежат в её подпапке windows-iso. */
  home: string;
  links?: Pick<MicrosoftIsoLinks, 'resolve'>;
  fetch?: typeof fetch;
  /** Свободное место (байты) на диске папки данных; нет — проверка пропускается. */
  freeBytes?: () => Promise<number>;
  progress?: (line: string) => void;
  /** Границы размера образа; нет — настоящие (TEMPLATE_ISO_MIN_BYTES … WINDOWS_ISO_MAX_BYTES). Задаются только в тестах. */
  limits?: { minBytes: number; maxBytes: number };
}

/**
 * ISO Windows 10 с официального сайта Microsoft: ссылка (windows-iso-links.ts) → скачивание с продолжением в папку данных.
 * Недокачанное лежит как «<имя>.part» и дописывается при повторе. Образ принимается, только когда размер совпал с заявленным.
 */
export class WindowsIsoSource {
  private readonly deps: WindowsIsoSourceDeps;
  private readonly links: Pick<MicrosoftIsoLinks, 'resolve'>;
  private readonly fetchImpl: typeof fetch;
  private readonly min: number;
  private readonly max: number;

  constructor(deps: WindowsIsoSourceDeps) {
    this.deps = deps;
    this.links = deps.links ?? new MicrosoftIsoLinks();
    this.fetchImpl = deps.fetch ?? fetch;
    this.min = deps.limits?.minBytes ?? TEMPLATE_ISO_MIN_BYTES;
    this.max = deps.limits?.maxBytes ?? WINDOWS_ISO_MAX_BYTES;
  }

  private say(line: string): void {
    this.deps.progress?.(line);
  }

  private pathsOf(language: WindowsLanguage): { dir: string; file: string; part: string } {
    const dir = path.join(path.resolve(this.deps.home), WINDOWS_ISO_DIR_NAME);
    const file = path.join(dir, windowsIsoFileName(language));
    return { dir, file, part: `${file}${WINDOWS_ISO_PART_SUFFIX}` };
  }

  private async isComplete(file: string): Promise<boolean> {
    const size = await sizeOf(file);
    return size >= this.min && size <= this.max;
  }

  /** Полный образ этого языка уже скачан — путь к нему, иначе null. */
  async existing(languageId: unknown): Promise<string | null> {
    const { file } = this.pathsOf(windowsLanguageById(languageId));
    return (await this.isComplete(file)) ? file : null;
  }

  /** Скачивает образ (или берёт готовый); итог — путь к файлу. Нет связи или запрет Microsoft — понятная ошибка, недокачанное остаётся. */
  async download(languageId: unknown): Promise<string> {
    const language = windowsLanguageById(languageId);
    const { dir, file, part } = this.pathsOf(language);
    await mkdir(dir, { recursive: true });
    if (await this.isComplete(file)) {
      this.say('Образ Windows 10 на этом языке уже скачан.');
      return file;
    }
    this.say('Прошу у сайта Microsoft официальную ссылку на образ Windows 10…');
    const url = await this.links.resolve(language);
    for (let attempt = 1; ; attempt++) {
      try {
        await this.transfer(url, part, file);
        break;
      } catch (error) {
        // Оборвалось соединение — продолжаем сами с того же места; запрет, размер и место — сразу человеку.
        if (!(error instanceof ProfileError) || error.code !== 'iso-download' || attempt >= WINDOWS_ISO_DOWNLOAD_ATTEMPTS) throw error;
        this.say('Скачивание прервалось, продолжаю с того же места…');
      }
    }
    this.say('Образ скачан, размер совпал с заявленным.');
    return file;
  }

  /** Один заход: запрос (с Range, если есть недокачанное), проверка границ и места, запись в .part, переименование после проверки размера. */
  private async transfer(url: string, part: string, file: string): Promise<void> {
    const have = await sizeOf(part);
    const abort = new AbortController();
    const response = await this.open(url, have, abort.signal);
    let offset = have;
    let total: number;
    if (response.status === 206) {
      const range = CONTENT_RANGE.exec(response.headers.get('content-range') ?? '');
      if (!range || Number(range[1]) !== have) {
        await rm(part, { force: true });
        throw new ProfileError('iso-download', 'Сервер Microsoft ответил неожиданно при продолжении.');
      }
      total = Number(range[3]);
    } else if (response.status === 416) {
      const total416 = Number(CONTENT_RANGE_UNSATISFIED.exec(response.headers.get('content-range') ?? '')?.[1] ?? -1);
      if (total416 === have && have >= this.min) {
        await rename(part, file);
        return;
      }
      await rm(part, { force: true });
      throw new ProfileError('iso-download', 'Недокачанный файл не подошёл, качаю заново.');
    } else {
      // Сервер отдал файл целиком (Range не поддержан или скачивания ещё не было): пишем с начала.
      total = Number(response.headers.get('content-length') ?? 0);
      offset = 0;
    }
    if (!Number.isSafeInteger(total) || total < this.min || total > this.max || !response.body) {
      abort.abort();
      throw new ProfileError('iso-size', 'Microsoft прислал файл неожиданного размера: это не образ Windows 10. Скачивание остановлено; скачайте ISO вручную.');
    }
    if (this.deps.freeBytes) {
      const free = await this.deps.freeBytes();
      const need = total - offset + WINDOWS_ISO_FREE_MARGIN_BYTES;
      if (free < need) {
        abort.abort();
        throw new ProfileError('low-disk', `Мало места на диске для образа Windows: нужно ещё около ${gbText(need)} ГБ, свободно ${gbText(free)} ГБ. Освободите место и повторите.`);
      }
    }
    if (offset > 0) this.say(`Продолжаю скачивание образа с места обрыва (${percentOf(offset, total)}%)…`);
    else this.say(`Скачиваю образ Windows 10 (около ${gbText(total)} ГБ). Это долго: окном можно пользоваться как обычно.`);
    await this.write(response, abort, part, offset, total);
    if ((await sizeOf(part)) !== total) throw new ProfileError('iso-download', 'Скачивание закончилось раньше времени.');
    await rename(part, file);
  }

  private async write(response: Response, abort: AbortController, part: string, offset: number, total: number): Promise<void> {
    let received = offset;
    let reported = percentOf(offset, total);
    let idle: NodeJS.Timeout | undefined;
    const watch = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => abort.abort(), INSTALLER_IDLE_TIMEOUT_MS);
    };
    watch();
    const count = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        watch();
        received += chunk.length;
        if (received > total) return callback(new ProfileError('iso-size', 'Microsoft прислал больше данных, чем заявил. Скачивание остановлено.'));
        const percent = percentOf(received, total);
        if (percent >= reported + WINDOWS_ISO_PROGRESS_STEP_PERCENT) {
          reported = percent;
          this.say(`Скачано ${percent}% (${gbText(received)} из ${gbText(total)} ГБ)`);
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), count, createWriteStream(part, { flags: offset > 0 ? 'a' : 'w' }));
    } catch (error) {
      if (error instanceof ProfileError) throw error;
      throw new ProfileError('iso-download', 'Скачивание образа прервалось. Нажмите кнопку ещё раз: скачивание продолжится с того же места.');
    } finally {
      clearTimeout(idle);
    }
  }

  /** Запрос файла: каждый адрес (и каждое перенаправление) — только с серверов Microsoft из белого списка. */
  private async open(first: string, have: number, signal: AbortSignal): Promise<Response> {
    let current = first;
    for (let hop = 0; hop <= INSTALLER_MAX_REDIRECTS; hop++) {
      if (!isAllowedMicrosoftUrl(current, WINDOWS_ISO_DOWNLOAD_HOSTS)) {
        throw new ProfileError('iso-host', 'Ссылка на образ ведёт не на сервер Microsoft. Скачивание остановлено; скачайте ISO вручную.');
      }
      let response: Response;
      try {
        response = await this.fetchImpl(current, { redirect: 'manual', headers: have > 0 ? { range: `bytes=${have}-` } : {}, signal });
      } catch {
        throw new ProfileError('iso-network', 'Нет связи с сервером Microsoft. Проверьте подключение к интернету и нажмите кнопку ещё раз: скачивание продолжится.');
      }
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        try {
          current = new URL(location, current).toString();
        } catch {
          throw new ProfileError('iso-download', 'Сервер Microsoft прислал неверное перенаправление.');
        }
        continue;
      }
      if (response.status === 206 || response.status === 416 || (response.ok && response.status === 200)) return response;
      if (BLOCKED_STATUSES.has(response.status)) throw new ProfileError('iso-blocked', ISO_BLOCKED_MESSAGE);
      throw new ProfileError('iso-microsoft', `Сервер Microsoft не отдал образ (код ${response.status}). Повторите позже или скачайте ISO вручную.`);
    }
    throw new ProfileError('iso-download', 'Слишком много перенаправлений при скачивании образа.');
  }
}

async function sizeOf(file: string): Promise<number> {
  try {
    const info = await stat(file);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

