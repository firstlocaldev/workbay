import { randomInt } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CURSORS_DIR_NAME, TEMPLATE_APPS_ISO_LABEL, TEMPLATE_APPS_ISO_NAME, TEMPLATE_APPS_LAYOUT_NAME, TEMPLATE_APPS_SCRIPT_NAME, TEMPLATE_BUILD_DIR_NAME, TEMPLATE_BUILD_PASSWORD_LENGTH, TEMPLATE_BUILD_USER, TEMPLATE_CPUS, TEMPLATE_DEFAULT_TIME_ZONE,
  TEMPLATE_HOSTNAME, TEMPLATE_INSTALL_TIMEOUT_MS, TEMPLATE_ISO_MIN_BYTES, TEMPLATE_LOG_FILE_NAME, TEMPLATE_MEMORY_MB,
  TEMPLATE_MIN_FREE_DISK_GB, TEMPLATE_PASSWORD_FILE_NAME, TEMPLATE_POLL_INTERVAL_MS, TEMPLATE_POSTINSTALL_FILE_NAME, TEMPLATE_REPORT_FILE_NAME, TEMPLATE_SYSPREP_MARKER, TEMPLATE_VM_NAME,
  WINDOWS_10_OS_TYPE_PREFIX,
} from './constants.ts';
import { findCursors } from './cursors.ts';
import { ProfileError } from './errors.ts';
import { isImageId, type ImageCatalog } from './image-catalog.ts';
import { writeIso } from './iso.ts';
import { resolveAppSelection, type ResolvedInstaller, type TemplateApp } from './template-apps.ts';
import { buildGuestSetupScript, buildTaskbarLayoutXml } from './template-guest-script.ts';
import { buildTemplatePostInstallScript } from './template-script.ts';
import type { TarEntry } from './tar.ts';
import type { TemplateStepKey } from './template-steps.ts';
import type { VBoxOrchestrator } from './vbox.ts';
import { loadWallpaper, type WallpaperLoader } from './wallpaper.ts';
import { DEFAULT_TEMPLATE_VARIANT, windowsImageTitles, type TemplateVariant } from './windows-choice.ts';

export interface TemplateBuilderDeps {
  vbox: Pick<VBoxOrchestrator, 'listVmNames' | 'createTemplateVm' | 'restoreTemplateSettings' | 'detectWindows' | 'installUnattended' | 'attachExtraDvd' | 'start' | 'finalizeTemplate' | 'getVmInfo' | 'stop' | 'deleteTemplateVm'>;
  /** Папка данных (WORKBAY_HOME). */
  home: string;
  vmsFolder: string;
  /** Скачанные и проверенные установщики программ (ставятся в шаблон с отдельного ISO). */
  installers: { ensureAll(apps?: readonly TemplateApp[]): Promise<ResolvedInstaller[]> };
  /** Готовый шаблон записывается в каталог образов (название «Windows 10 · дата»). */
  images: Pick<ImageCatalog, 'register'>;
  now?: () => Date;
  writeIso?: (entries: readonly TarEntry[], outPath: string, label: string) => Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Ядра и память ВМ на время сборки (по железу ПК); нет — минимум TEMPLATE_CPUS / TEMPLATE_MEMORY_MB. */
  buildResources?: () => { memoryMb: number; cpus: number };
  /** Свободное место (ГБ) на диске папки ВМ; нет — проверка пропускается. */
  freeDiskGb?: () => Promise<number>;
  progress?: (line: string) => void;
  /** Обои для облегчённой сборки (свой файл или обои программы); нет — только свой файл из папки данных. */
  wallpaper?: WallpaperLoader;
}

/** Выбор человека при сборке: вариант Windows (облегчённая по умолчанию). */
export interface TemplateChoice {
  variant?: TemplateVariant;
}

const PASSWORD_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MINUTE_MS = 60_000;
const PROGRESS_EVERY_MS = 5 * MINUTE_MS;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Путь к ISO, который дал человек, — до того как он уйдёт в VBoxManage: непустой, не опция, расширение .iso,
 * существующий обычный файл разумного размера. Возвращает абсолютный путь.
 */
export async function checkedWindowsIso(raw: string): Promise<string> {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed === '' || trimmed.startsWith('-') || /[\u0000-\u001f]/.test(trimmed)) {
    throw new ProfileError('bad-iso', 'Укажите путь к ISO-файлу Windows 10, например: D:\\iso\\Win10_22H2_x64.iso');
  }
  if (!/\.iso$/i.test(trimmed)) throw new ProfileError('bad-iso', 'Нужен файл образа диска с расширением .iso.');
  const full = path.resolve(trimmed);
  let info;
  try {
    info = await stat(full);
  } catch {
    throw new ProfileError('bad-iso', 'Файл ISO не найден. Проверьте путь.');
  }
  if (!info.isFile()) throw new ProfileError('bad-iso', 'Указанный путь — не файл ISO.');
  if (info.size < TEMPLATE_ISO_MIN_BYTES) throw new ProfileError('bad-iso', 'Файл слишком мал для установочного образа Windows. Скачайте образ целиком.');
  return full;
}

/** «en-US» → { locale: «en_US», country: «US» }; непонятный язык — en_US. */
export function installLocale(language: string): { locale: string; country: string } {
  const match = /^([a-z]{2,3})-([A-Z]{2})$/.exec(language);
  return match ? { locale: `${match[1]}_${match[2]}`, country: match[2]! } : { locale: 'en_US', country: 'US' };
}

function randomPassword(): string {
  let out = '';
  for (let i = 0; i < TEMPLATE_BUILD_PASSWORD_LENGTH; i++) out += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  return out;
}

/**
 * Готовит шаблон Windows 10: ВМ, установка из ISO пользователя (VBoxManage unattended, без Guest Additions),
 * скрипт настройки и sysprep внутри, затем снимок «base». Windows и лицензия — пользователя; путь к ISO нигде не хранится.
 */
export class TemplateBuilder {
  private readonly deps: TemplateBuilderDeps;

  constructor(deps: TemplateBuilderDeps) {
    this.deps = deps;
  }

  /**
   * appIds — выбор программ человека (id из каталога); нет — набор «Обычный». Незнакомый id — отказ до начала сборки.
   * choice.variant: lite — облегчение и внешний вид (вырезано лишнее, тёмная тема, Пуск, обои и курсоры из папки данных);
   * original — Windows как от Microsoft: только обязательное для сборки и выбранные программы.
   */
  async build(isoArg: string, step: (key: TemplateStepKey) => void = () => undefined, appIds?: readonly string[], choice: TemplateChoice = {}): Promise<void> {
    const variant = choice.variant ?? DEFAULT_TEMPLATE_VARIANT;
    const lite = variant === 'lite';
    const iso = await checkedWindowsIso(isoArg);
    const selected = resolveAppSelection(appIds, variant);
    if ((await this.deps.vbox.listVmNames()).includes(TEMPLATE_VM_NAME)) {
      throw new ProfileError('template-exists', 'Шаблон Windows уже есть. Чтобы собрать заново, сначала удалите виртуальную машину «workbay-template» в VirtualBox.');
    }
    if (this.deps.freeDiskGb) {
      const free = await this.deps.freeDiskGb();
      if (free < TEMPLATE_MIN_FREE_DISK_GB) {
        throw new ProfileError('low-disk', `Мало места на диске ${path.parse(this.deps.vmsFolder).root}: для сборки шаблона нужно не меньше ${TEMPLATE_MIN_FREE_DISK_GB} ГБ свободно, сейчас ${Math.floor(free)} ГБ. Освободите место и повторите.`);
      }
    }
    const detected = await this.deps.vbox.detectWindows(iso);
    if (!detected.installSupported || !detected.osTypeId.startsWith(WINDOWS_10_OS_TYPE_PREFIX)) {
      throw new ProfileError('bad-iso', 'VirtualBox не распознал в этом ISO Windows 10 (нужна 64-битная Windows 10 22H2).');
    }
    const { locale, country } = installLocale(detected.language);
    // Установщики и обои проверяются до создания ВМ: не прошли — шаблон даже не начинается.
    step('download');
    const installers = await this.deps.installers.ensureAll(selected);
    // Скрипт, ярлыки, плитки Пуска и панель задач строятся только из того, что реально лежит на диске с программами.
    const apps = installers.map((installer) => installer.app);
    this.deps.progress?.(`Программы в шаблоне: ${apps.map((app) => app.title).join(', ')}.`);
    // Обои и курсоры — внешний вид: в «оригинальной» файлы из папки данных не читаются и не применяются.
    const wallpaper = lite ? await (this.deps.wallpaper ?? (() => loadWallpaper(this.deps.home)))() : undefined;
    const cursors = lite ? await findCursors(this.deps.home) : undefined;

    const buildDir = path.join(this.deps.home, TEMPLATE_BUILD_DIR_NAME);
    const files = {
      password: path.join(buildDir, TEMPLATE_PASSWORD_FILE_NAME),
      script: path.join(buildDir, TEMPLATE_POSTINSTALL_FILE_NAME),
      log: path.join(buildDir, TEMPLATE_LOG_FILE_NAME),
      appsIso: path.join(buildDir, TEMPLATE_APPS_ISO_NAME),
    };
    await rm(buildDir, { recursive: true, force: true });
    await mkdir(buildDir, { recursive: true });

    let created = false;
    try {
      // Пароль временного пользователя нужен только установке: профили получают свою учётную запись, эта удаляется.
      await writeFile(files.password, randomPassword(), { flag: 'wx' });
      await writeFile(files.script, buildTemplatePostInstallScript(variant));
      const entries: TarEntry[] = [
        {
          path: TEMPLATE_APPS_SCRIPT_NAME,
          mode: 0o644,
          content: buildGuestSetupScript({
            apps,
            variant,
            ...(wallpaper ? { wallpaperName: wallpaper.isoName } : {}),
            ...(cursors ? { cursors: { files: cursors.files.map((f) => f.name), roles: cursors.roles } } : {}),
          }),
        },
      ];
      if (lite) entries.push({ path: TEMPLATE_APPS_LAYOUT_NAME, mode: 0o644, content: buildTaskbarLayoutXml(apps) });
      if (wallpaper) entries.push({ path: wallpaper.isoName, mode: 0o644, content: wallpaper.content });
      for (const file of cursors?.files ?? []) entries.push({ path: `${CURSORS_DIR_NAME}/${file.name}`, mode: 0o644, content: file.content });
      for (const installer of installers) entries.push({ path: installer.app.fileName, mode: 0o644, content: await readFile(installer.filePath) });
      step('disc');
      this.deps.progress?.('Собираю диск с программами для шаблона…');
      await (this.deps.writeIso ?? writeIso)(entries, files.appsIso, TEMPLATE_APPS_ISO_LABEL);
      await this.deps.vbox.createTemplateVm(this.deps.vmsFolder, this.deps.buildResources?.() ?? { memoryMb: TEMPLATE_MEMORY_MB, cpus: TEMPLATE_CPUS }, files.log);
      created = true;
      step('install');
      this.deps.progress?.('Ставлю Windows и программы. Один раз, около 30–40 минут; окна не будет, компьютером можно пользоваться.');
      await this.deps.vbox.installUnattended({
        isoPath: iso,
        user: TEMPLATE_BUILD_USER,
        passwordFile: files.password,
        locale,
        country,
        timeZone: TEMPLATE_DEFAULT_TIME_ZONE,
        hostname: TEMPLATE_HOSTNAME,
        postInstallTemplate: files.script,
        ...(detected.proImageIndex !== undefined ? { imageIndex: detected.proImageIndex } : {}),
      });
      await this.deps.vbox.attachExtraDvd(TEMPLATE_VM_NAME, files.appsIso);
      await this.deps.vbox.start(TEMPLATE_VM_NAME, 'headless');
      await this.waitForShutdown();
      if (!(await this.sysprepStarted(files.log))) {
        throw new ProfileError('template-incomplete', 'Windows установилась, но не дошла до подготовки шаблона (sysprep): возможно, не встала одна из программ. Подробности — в файле template-report.log в папке данных. Шаблон не создан.');
      }
      step('finish');
      await this.deps.vbox.restoreTemplateSettings();
      await this.deps.vbox.finalizeTemplate();
    } catch (error) {
      // Недоделанный шаблон не оставляем: иначе create принял бы его за готовый.
      if (created) await this.discard();
      throw error;
    } finally {
      // Отчёт шаблона (что осталось из приложений, программы, службы) — на память в папке данных; в нём нет паролей.
      await copyFile(files.log, path.join(this.deps.home, TEMPLATE_REPORT_FILE_NAME)).catch(() => undefined);
      await rm(buildDir, { recursive: true, force: true });
      await this.removeInstallFiles();
    }
    await this.registerImage(detected.language, variant);
    this.deps.progress?.('Шаблон Windows готов.');
  }

  /** Сбой записи описания сборку не отменяет: образ и без него виден в списке (по имени ВМ). Имя не по правилам образа не регистрируется. */
  private async registerImage(language: string, variant: TemplateVariant): Promise<void> {
    if (!isImageId(TEMPLATE_VM_NAME)) return;
    const now = (this.deps.now ?? (() => new Date()))();
    // «Windows 10 · <язык> · <вариант> · <дата>»: язык — как его определил VirtualBox по самому ISO (не по выбору в окне).
    const titles = windowsImageTitles(language, variant, now);
    await this.deps.images.register({ id: TEMPLATE_VM_NAME, title: titles.ru, titleEn: titles.en, os: 'windows', createdAt: now.toISOString() }).catch(() => undefined);
  }

  /** VirtualBox оставляет рядом с ВМ файлы автоустановки (в них пароль временного пользователя шаблона): после установки они не нужны. */
  private async removeInstallFiles(): Promise<void> {
    const dir = path.join(this.deps.vmsFolder, TEMPLATE_VM_NAME);
    let names: string[] = [];
    try {
      names = (await readdir(dir)).filter((name) => /^Unattended-/i.test(name));
    } catch {
      return;
    }
    for (const name of names) await rm(path.join(dir, name), { force: true }).catch(() => undefined);
  }

  private async discard(): Promise<void> {
    await this.deps.vbox.stop(TEMPLATE_VM_NAME, 'poweroff').catch(() => undefined);
    await this.deps.vbox.deleteTemplateVm().catch(() => undefined);
  }

  private async sysprepStarted(logFile: string): Promise<boolean> {
    try {
      return (await readFile(logFile, 'utf8')).includes(TEMPLATE_SYSPREP_MARKER);
    } catch {
      return false;
    }
  }

  /** Установка кончается выключением ВМ самим sysprep: ждём состояния «выключена». */
  private async waitForShutdown(): Promise<void> {
    const timeoutMs = this.deps.timeoutMs ?? TEMPLATE_INSTALL_TIMEOUT_MS;
    const intervalMs = this.deps.pollIntervalMs ?? TEMPLATE_POLL_INTERVAL_MS;
    const startedAt = Date.now();
    let nextReport = startedAt + PROGRESS_EVERY_MS;
    while ((await this.deps.vbox.getVmInfo(TEMPLATE_VM_NAME)).state !== 'stopped') {
      const now = Date.now();
      if (now - startedAt >= timeoutMs) {
        throw new ProfileError('template-timeout', `Установка Windows не завершилась за ${Math.round(timeoutMs / MINUTE_MS)} мин. Шаблон не создан.`);
      }
      if (now >= nextReport) {
        this.deps.progress?.(`Windows в шаблоне ещё настраивается (${Math.round((now - startedAt) / MINUTE_MS)} мин)…`);
        nextReport += PROGRESS_EVERY_MS;
      }
      await sleep(intervalMs);
    }
  }
}
