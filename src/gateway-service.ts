import { existsSync, rmSync } from 'node:fs';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ALPINE_VERSION, GATEWAY_BASE_ISO_NAME, GATEWAY_CACHE_DIR_NAME, GATEWAY_DIAGNOSTIC_MAX_LINES, GATEWAY_DIAGNOSTIC_MAX_LINE_LENGTH,
  GATEWAY_FAILED_MARKER, GATEWAY_LOG_TAIL_BYTES, GATEWAY_POLL_INTERVAL_MS, GATEWAY_READY_MARKER, GATEWAY_READY_TIMEOUT_MS,
  ALPINE_ISO_SHA256, GATEWAY_VM_STATE_CHECK_EVERY_POLLS, PROFILES_DIR_NAME, SINGBOX_VERSION,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import { buildGatewayBase, buildGatewaySeed, type GatewayBaseResult } from './gateway-build.ts';
import type { GatewayInput } from './gateway-input.ts';
import { resolveGatewayInput } from './gateway-resolve.ts';
import { ALPINE_ISO_NAME, verifySha256File } from './gateway-image.ts';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { profilePaths } from './paths.ts';
import { isValidProfileId } from './profile-id.ts';
import type { Profile } from './profile.ts';
import type { VBoxOrchestrator } from './vbox.ts';

export interface GatewayImagePaths {
  alpineIso: string;
  baseIso: string;
}

/** Что умеет шлюз для CLI: общие образы (один раз), ВМ шлюза профиля и запуск с ожиданием готовности. */
export interface GatewayService {
  /** Общие образы шлюза: строятся при первом вызове, дальше берутся из кэша. Нет сети — понятная ошибка. */
  ensureImages(): Promise<GatewayImagePaths>;
  create(profile: Profile): Promise<void>;
  /** Запускает шлюз без окна и ждёт сигнала готовности. Не вышло — ошибка, шлюз выключен, профиль запускать нельзя. */
  start(profile: Profile): Promise<void>;
  /** Убирает остатки ISO настроек (с паролем) у ВСЕХ профилей: отсоединяет от шлюза и удаляет файл. */
  purgeSeeds(): Promise<void>;
}

export interface GatewayServiceDeps {
  vbox: Pick<VBoxOrchestrator, 'createGatewayVm' | 'attachGatewaySeed' | 'detachGatewaySeed' | 'start' | 'stop' | 'getVmInfo' | 'discardSavedState'>;
  /** Папка данных (WORKBAY_HOME). */
  home: string;
  /** Папка виртуальных машин. */
  vmsFolder: string;
  buildBase?: (cacheDir: string, baseIsoPath: string) => Promise<GatewayBaseResult>;
  buildSeed?: (input: GatewayInput, seedIsoPath: string) => Promise<void>;
  resolveInput?: (input: GatewayInput) => Promise<GatewayInput>;
  readyTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Сообщения для человека («Запускаю шлюз…»). */
  progress?: (line: string) => void;
  /** Ожидаемый хэш Alpine ISO (по умолчанию зашитый; в тестах подменяется). */
  alpineSha256?: string;
  /** Завершение процесса после прерывания (Ctrl+C); в тестах подменяется. */
  exit?: (code: number) => void;
}

const INTERRUPTED_EXIT_CODE = 130;
const HASH_SUFFIX = '.sha256';

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}
const SEED_REMOVE_RETRIES = 10;
const SEED_REMOVE_RETRY_DELAY_MS = 200;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Имя общего ISO несёт версии: после обновления Alpine/sing-box образ соберётся заново. */
export function gatewayBaseIsoName(): string {
  return GATEWAY_BASE_ISO_NAME.replace(/\.iso$/, `-${ALPINE_VERSION}-${SINGBOX_VERSION}.iso`);
}

const markerLine = (marker: string) => new RegExp(`^\\s*${marker}\\s*$`, 'm');

/**
 * Строки диагностики шлюза для человека: хвост лога, без управляющих символов, секреты закрыты, длина ограничена.
 * Лог пишет гость (шлюз): ему не доверяем — режем длину и убираем всё лишнее.
 */
export function sanitizeDiagnostics(logText: string, secrets: readonly string[]): string[] {
  const lines = logText
    .split(/\r?\n/)
    // eslint-disable-next-line no-control-regex
    .map((line) => line.replace(/[\u0000-\u001f\u007f]/g, ' ').trim())
    .filter((line) => line !== '' && !markerLine(GATEWAY_FAILED_MARKER).test(line) && !markerLine(GATEWAY_READY_MARKER).test(line));
  return lines.slice(-GATEWAY_DIAGNOSTIC_MAX_LINES).map((line) => {
    let safe = line;
    for (const secret of secrets) if (secret.length > 0) safe = safe.split(secret).join('***');
    return safe.length > GATEWAY_DIAGNOSTIC_MAX_LINE_LENGTH ? `${safe.slice(0, GATEWAY_DIAGNOSTIC_MAX_LINE_LENGTH)}…` : safe;
  });
}

/** Читает не больше хвоста файла: лог пишет гость, размер ему не доверяем. Нет файла или он занят — пустая строка. */
export async function readLogTail(file: string, maxBytes = GATEWAY_LOG_TAIL_BYTES): Promise<string> {
  let handle;
  try {
    handle = await open(file, 'r');
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export class VBoxGatewayService implements GatewayService {
  private readonly deps: GatewayServiceDeps;
  private readonly buildBase: NonNullable<GatewayServiceDeps['buildBase']>;
  private readonly buildSeed: NonNullable<GatewayServiceDeps['buildSeed']>;
  private readonly resolveInput: NonNullable<GatewayServiceDeps['resolveInput']>;
  private pending: Promise<GatewayImagePaths> | undefined;
  /** Образы из кэша уже сверены с контрольными суммами в этом запуске. */
  private cacheVerified = false;

  constructor(deps: GatewayServiceDeps) {
    this.deps = deps;
    this.buildBase = deps.buildBase ?? buildGatewayBase;
    this.buildSeed = deps.buildSeed ?? buildGatewaySeed;
    this.resolveInput = deps.resolveInput ?? ((input) => resolveGatewayInput(input));
  }

  ensureImages(): Promise<GatewayImagePaths> {
    this.pending ??= this.prepareImages().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async prepareImages(): Promise<GatewayImagePaths> {
    const cacheDir = join(this.deps.home, GATEWAY_CACHE_DIR_NAME);
    const paths: GatewayImagePaths = { alpineIso: join(cacheDir, ALPINE_ISO_NAME), baseIso: join(cacheDir, gatewayBaseIsoName()) };
    // ISO «база» переименовывается в итоговое имя последним: раз он есть, всё остальное уже скачано и проверено.
    if (existsSync(paths.baseIso) && existsSync(paths.alpineIso)) {
      await this.verifyCache(paths);
      return paths;
    }

    this.deps.progress?.('Готовлю образы шлюза (один раз на этом ПК, скачивание около 100 МБ)…');
    const partial = `${paths.baseIso}.part`;
    try {
      await mkdir(cacheDir, { recursive: true });
      await this.buildBase(cacheDir, partial);
      await rename(partial, paths.baseIso);
      await writeFile(`${paths.baseIso}${HASH_SUFFIX}`, await sha256Of(paths.baseIso));
    } catch (error) {
      await rm(partial, { force: true }).catch(() => undefined);
      if (error instanceof ProfileError && error.code !== 'download-failed') throw error;
      // fetch при обрыве сети бросает TypeError, наш downloadFile — ProfileError('download-failed').
      if (error instanceof ProfileError || error instanceof TypeError) {
        throw new ProfileError('gateway-image', 'Не удалось скачать образы шлюза (нужны один раз). Проверьте подключение к интернету и повторите.');
      }
      throw new ProfileError('gateway-image', 'Не удалось собрать образы шлюза. Повторите; если не помогло — проверьте свободное место на диске.');
    }
    return paths;
  }

  /** Образы из кэша лежат на диске, куда может писать кто-то ещё: перед использованием сверяем хэш (раз за запуск). */
  private async verifyCache(paths: GatewayImagePaths): Promise<void> {
    if (this.cacheVerified) return;
    const changed = new ProfileError('hash-mismatch', 'Образ шлюза в кэше изменён или повреждён. Удалите папку gateway-cache в папке данных, образы скачаются заново.');
    try {
      await verifySha256File(paths.alpineIso, this.deps.alpineSha256 ?? ALPINE_ISO_SHA256);
      await verifySha256File(paths.baseIso, (await readFile(`${paths.baseIso}${HASH_SUFFIX}`, 'utf8')).trim());
    } catch {
      throw changed;
    }
    this.cacheVerified = true;
  }

  async create(profile: Profile): Promise<void> {
    const images = await this.ensureImages();
    const { gatewayLogFile } = profilePaths(this.deps.home, profile.id);
    await this.deps.vbox.createGatewayVm({ id: profile.id, ...images, baseFolder: profile.vmsFolder ?? this.deps.vmsFolder, logFile: gatewayLogFile });
  }

  async start(profile: Profile): Promise<void> {
    const paths = profilePaths(this.deps.home, profile.id);
    // Остатки прерванного запуска (файл настроек с паролем) убираем в первую очередь — даже если шлюз уже работает.
    await this.purgeSeed(profile.id);
    const { state } = await this.deps.vbox.getVmInfo(paths.gatewayVmName);
    if (state === 'running') return;
    // У шлюза нет ничего ценного в памяти: «сохранённое» состояние не даёт менять диски, поэтому сбрасываем (старт — с нуля).
    if (state === 'saved') await this.deps.vbox.discardSavedState(paths.gatewayVmName);

    this.deps.progress?.('Запускаю шлюз профиля…');
    // Старый лог: в нём мог остаться старый READY.
    await rm(paths.gatewayLogFile, { force: true });

    // Прерывание (Ctrl+C, завершение процесса) не должно оставить пароль на диске.
    const interrupt = (): void => {
      void this.abort(profile, paths.gatewayVmName, paths.gatewaySeedFile)
        .then(() => this.removeSeed(paths.gatewaySeedFile))
        .catch(() => undefined)
        .finally(() => (this.deps.exit ?? process.exit)(INTERRUPTED_EXIT_CODE));
    };
    const lastResort = (): void => rmSync(paths.gatewaySeedFile, { force: true });
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    process.once('exit', lastResort);
    try {
      await this.startGuarded(profile, paths);
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
      process.off('exit', lastResort);
    }
  }

  private async startGuarded(profile: Profile, paths: ReturnType<typeof profilePaths>): Promise<void> {
    let failure: unknown;
    try {
      const input = await this.resolveInput({ proxy: profile.proxy, ...(profile.proxyUdp === true ? { proxyUdp: true } : {}) });
      await this.buildSeed(input, paths.gatewaySeedFile);
      await this.deps.vbox.attachGatewaySeed(profile.id, paths.gatewaySeedFile);
      await this.deps.vbox.start(paths.gatewayVmName, 'headless');
      await this.waitReady(profile, paths.gatewayVmName, paths.gatewayLogFile);
      // Пароль нужен шлюзу только при загрузке: диск с ним убираем сразу, файл удаляем ниже.
      await this.deps.vbox.detachGatewaySeed(profile.id, paths.gatewaySeedFile);
    } catch (error) {
      failure = error;
      await this.abort(profile, paths.gatewayVmName, paths.gatewaySeedFile);
    }
    let removal: unknown;
    try {
      await this.removeSeed(paths.gatewaySeedFile);
    } catch (error) {
      removal = error;
    }
    if (failure !== undefined) throw failure;
    if (removal !== undefined) {
      await this.deps.vbox.stop(paths.gatewayVmName, 'poweroff').catch(() => undefined);
      throw removal;
    }
  }

  /** Остаток ISO настроек одного профиля: отсоединить (шлюз мог остаться запущенным) и удалить. */
  private async purgeSeed(id: string): Promise<void> {
    const paths = profilePaths(this.deps.home, id);
    if (existsSync(paths.gatewaySeedFile)) await this.deps.vbox.detachGatewaySeed(id, paths.gatewaySeedFile).catch(() => undefined);
    await this.removeSeed(paths.gatewaySeedFile);
  }

  async purgeSeeds(): Promise<void> {
    let ids: string[];
    try {
      ids = (await readdir(join(this.deps.home, PROFILES_DIR_NAME))).filter(isValidProfileId);
    } catch {
      return;
    }
    for (const id of ids) await this.purgeSeed(id);
  }

  /** Шлюз не запустился: выключаем и убираем диск настроек, чтобы профиль не остался с работающим «полушлюзом». */
  private async abort(profile: Profile, vmName: string, seedIso: string): Promise<void> {
    await this.deps.vbox.stop(vmName, 'poweroff').catch(() => undefined);
    await this.deps.vbox.detachGatewaySeed(profile.id, seedIso).catch(() => undefined);
  }

  private async removeSeed(seedIso: string): Promise<void> {
    try {
      await rm(seedIso, { force: true, maxRetries: SEED_REMOVE_RETRIES, retryDelay: SEED_REMOVE_RETRY_DELAY_MS });
    } catch {
      throw new ProfileError('seed-not-removed', 'Не удалось удалить временный файл настроек шлюза. Закройте программы, которые могут его держать, и повторите запуск.');
    }
  }

  private async waitReady(profile: Profile, vmName: string, logFile: string): Promise<void> {
    const timeoutMs = this.deps.readyTimeoutMs ?? GATEWAY_READY_TIMEOUT_MS;
    const intervalMs = this.deps.pollIntervalMs ?? GATEWAY_POLL_INTERVAL_MS;
    const secrets = [profile.proxy.password ?? '', profile.proxy.username ?? ''];
    const deadline = Date.now() + timeoutMs;
    for (let poll = 1; ; poll++) {
      const log = await readLogTail(logFile);
      if (markerLine(GATEWAY_FAILED_MARKER).test(log)) throw this.failure('Шлюз профиля не запустился.', log, secrets);
      if (markerLine(GATEWAY_READY_MARKER).test(log)) return;
      if (Date.now() >= deadline) throw this.failure(`Шлюз профиля не ответил за ${Math.round(timeoutMs / 1000)} с.`, log, secrets);
      if (poll % GATEWAY_VM_STATE_CHECK_EVERY_POLLS === 0 && (await this.deps.vbox.getVmInfo(vmName)).state !== 'running') {
        throw this.failure('Шлюз профиля неожиданно выключился.', log, secrets);
      }
      await sleep(intervalMs);
    }
  }

  private failure(headline: string, log: string, secrets: readonly string[]): ProfileError {
    const details = sanitizeDiagnostics(log, secrets);
    const tail = details.length > 0 ? `\nДиагностика шлюза:\n${details.map((line) => `  ${line}`).join('\n')}` : '';
    return new ProfileError('gateway-not-ready', `${headline} Профиль не запущен: без шлюза его трафик мог бы пойти мимо прокси.${tail}`);
  }
}
