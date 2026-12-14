import { rm } from 'node:fs/promises';
import {
  FIRST_BOOT_ANSWER_FILE_NAME, FIRST_BOOT_ISO_LABEL, FIRST_BOOT_POLL_INTERVAL_MS, FIRST_BOOT_SCRIPT_NAME, FIRST_BOOT_TIMEOUT_MS,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import { writeIso } from './iso.ts';
import { profilePaths } from './paths.ts';
import type { Profile } from './profile.ts';
import type { TarEntry } from './tar.ts';
import type { VBoxOrchestrator } from './vbox.ts';
import { buildFirstBootScript } from './first-boot-script.ts';
import { loadWallpaper, type WallpaperLoader } from './wallpaper.ts';
import { deriveWindowsIdentity } from './windows-identity.ts';
import { buildFirstBootAnswerFile, firstBootSettingsFor } from './windows-unattend.ts';

export interface FirstBootDeps {
  vbox: Pick<VBoxOrchestrator, 'insertIntoEmptyDvd' | 'ejectDvd' | 'removeDvdDrive' | 'start' | 'stop' | 'getVmInfo' | 'takeCleanSnapshot'>;
  /** Папка данных (WORKBAY_HOME). */
  home: string;
  writeIso?: (entries: readonly TarEntry[], outPath: string, label: string) => Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
  progress?: (line: string) => void;
  /** Текущие обои программы: ложатся на ISO, профиль рисуется поверх них. Нет — берутся свои из папки данных. */
  wallpaper?: WallpaperLoader;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Первый запуск ВМ профиля, ещё без интернета (шлюз выключен): Windows находит на втором ISO файл ответов (Unattend.xml в корне),
 * получает имя ПК, пояс, язык, свой SID/MachineGuid, проходит OOBE без вопросов и выключается. После этого — снимок «clean».
 * Метод проверен только в части генерации файлов; поведение настоящей Windows сверяется на живой установке.
 */
export class FirstBoot {
  private readonly deps: FirstBootDeps;

  constructor(deps: FirstBootDeps) {
    this.deps = deps;
  }

  async run(profile: Profile): Promise<void> {
    const { vmName, firstBootIsoFile } = profilePaths(this.deps.home, profile.id);
    const settings = firstBootSettingsFor(profile);
    const answer = buildFirstBootAnswerFile(settings);
    const wallpaper = await (this.deps.wallpaper ?? (() => loadWallpaper(this.deps.home)))();
    const script = buildFirstBootScript(settings, deriveWindowsIdentity(profile.fingerprint, profile.createdAt), profile.fingerprint, profile, wallpaper?.isoName);
    const make = this.deps.writeIso ?? writeIso;
    await make(
      [
        { path: FIRST_BOOT_ANSWER_FILE_NAME, mode: 0o644, content: answer },
        { path: FIRST_BOOT_SCRIPT_NAME, mode: 0o644, content: script },
        ...(wallpaper ? [{ path: wallpaper.isoName, mode: 0o644, content: wallpaper.content }] : []),
      ],
      firstBootIsoFile,
      FIRST_BOOT_ISO_LABEL,
    );

    let failure: unknown;
    let slot: Awaited<ReturnType<FirstBootDeps['vbox']['insertIntoEmptyDvd']>> | undefined;
    try {
      slot = await this.deps.vbox.insertIntoEmptyDvd(vmName, firstBootIsoFile);
      this.deps.progress?.('Первый запуск Windows профиля (несколько минут, без интернета)…');
      await this.deps.vbox.start(vmName, 'headless');
      await this.waitStopped(vmName);
    } catch (error) {
      failure = error;
      await this.deps.vbox.stop(vmName, 'poweroff').catch(() => undefined);
    }
    // Диск с файлом ответов больше не нужен ни при каком исходе.
    if (slot) await this.deps.vbox.ejectDvd(vmName, slot, firstBootIsoFile).catch(() => undefined);
    await rm(firstBootIsoFile, { force: true });
    if (failure !== undefined) throw failure;
    // Привод больше не нужен: без него в Windows нет «VBOX CD-ROM». Снимок «clean» берётся уже без привода.
    if (slot) await this.deps.vbox.removeDvdDrive(vmName, slot);
    await this.deps.vbox.takeCleanSnapshot(profile.id);
  }

  private async waitStopped(vmName: string): Promise<void> {
    const timeoutMs = this.deps.timeoutMs ?? FIRST_BOOT_TIMEOUT_MS;
    const intervalMs = this.deps.pollIntervalMs ?? FIRST_BOOT_POLL_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    while ((await this.deps.vbox.getVmInfo(vmName)).state !== 'stopped') {
      if (Date.now() >= deadline) {
        throw new ProfileError('first-boot-timeout', `Windows профиля не завершила первую настройку за ${Math.round(timeoutMs / 60000)} мин. Профиль не создан.`);
      }
      await sleep(intervalMs);
    }
  }
}
