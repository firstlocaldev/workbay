import { GATEWAY_MEMORY_MB, MB_PER_GB, MIN_FREE_DISK_GB } from './constants.ts';
import type { CreateStepKey } from './create-steps.ts';
import { defaultDriveLetter, describeDrives, parseDriveLetter, vmsFolderForDrive, type DriveOption, type ListDrives } from './drives.ts';
import type { ProfilePaster } from './paste-text.ts';
import { ProfileError } from './errors.ts';
import type { FirstBoot } from './first-boot.ts';
import type { GatewayService } from './gateway-service.ts';
import type { ImageCatalog, ImageInfo } from './image-catalog.ts';
import type { ImageImporter } from './image-import.ts';
import { assertResourcesWithin, memoryUsage, pickProfileResources, profileLimits, type HostInfo, type MemoryUsage, type ProfileResources, type ResourceLimits } from './host-resources.ts';
import { profilePaths } from './paths.ts';
import type { Profile } from './profile.ts';
import type { ProfileStore } from './profile-store.ts';
import { parseProxy } from './proxy.ts';
import type { ProxyProbe, ProxyProbeResult } from './proxy-probe.ts';
import type { SharedFilesDisc } from './shared-files.ts';
import type { StartLock } from './start-lock.ts';
import type { ShortcutManager } from './shortcut.ts';
import type { TemplateImporter } from './template-import.ts';
import type { TemplateBuilder, TemplateChoice } from './template.ts';
import type { VBoxOrchestrator } from './vbox.ts';
import type { WindowsIsoSource } from './windows-iso-download.ts';

/** Всё внешнее, что нужно действиям над профилями (VirtualBox, ярлыки, сеть). Общее для командной строки и окна. */
export interface ServiceDeps {
  store: Pick<ProfileStore, 'create' | 'list' | 'delete' | 'update'>;
  vbox: Pick<
    VBoxOrchestrator,
    | 'environment' | 'listVmNames' | 'listRunningVmNames' | 'getVmInfo' | 'start' | 'stop'
    | 'createProfileVm' | 'takeCleanSnapshot' | 'applyProfileWindow' | 'setProfileResources' | 'resetProfile' | 'deleteProfileVms' | 'verifyProfileIsolation'
  >;
  shortcuts: Pick<ShortcutManager, 'create' | 'remove'>;
  probeProxy: ProxyProbe;
  gateway: GatewayService;
  /** Первый запуск Windows профиля (имя ПК, пояс, язык) и снимок «clean». */
  firstBoot: Pick<FirstBoot, 'run'>;
  template: Pick<TemplateBuilder, 'build'>;
  /** Образы (шаблоны ВМ): список для выбора при создании профиля и добавление нового из .ova/.zip. */
  images: Pick<ImageCatalog, 'list' | 'get'>;
  imageImport: Pick<ImageImporter, 'import'>;
  /** Диск с файлами из папки ПК («Передать файлы»). */
  sharedFiles: Pick<SharedFilesDisc, 'send' | 'remove'>;
  /** «Вставить текст»: буфер обмена ПК печатается в запущенный профиль. */
  paste?: Pick<ProfilePaster, 'paste'>;
  /** «Готовый Windows»: шаблон из .ova/.zip вместо сборки из ISO. */
  templateImport: Pick<TemplateImporter, 'import'>;
  /** Скачивание ISO Windows 10 с сайта Microsoft (кнопка «Скачать с сайта Microsoft»). */
  windowsIso?: Pick<WindowsIsoSource, 'download' | 'existing'>;
  detectHost: () => Promise<HostInfo>;
  /** Замок «профиль уже запускается» (нет — повторный запуск не отсекается по замку). */
  startLock?: Pick<StartLock, 'acquire'>;
  /** Папка ВМ по умолчанию (в папке данных): для профилей без выбранного диска. */
  vmsFolder: string;
  /** Локальные несъёмные диски и их свободное место. */
  listDrives: ListDrives;
  /** Создаёт папку ВМ на выбранном диске (доступ только текущему пользователю). */
  ensureFolder: (folder: string) => Promise<void>;
}

export type ProfileState = 'running' | 'stopped';

/** Профиль для показа: без логина и пароля прокси. */
export interface ProfileSummary {
  id: string;
  name: string;
  state: ProfileState;
  memoryMb: number;
  cpus: number;
  proxy: { scheme: string; host: string; port: number };
  /** Образ, из которого сделан профиль, и его название для показа (образа уже нет в каталоге — его имя). */
  imageId: string;
  imageTitle: string;
  /** То же по-английски (нет — окно показывает imageTitle). */
  imageTitleEn?: string;
  country?: string;
  timezone?: string;
}

/** Что решено до создания: ресурсы ПК и (если выбран диск) папка ВМ на нём. */
export interface CreatePlan {
  resources: ProfileResources;
  /** Выбранный образ (из каталога, не из запроса). */
  image: ImageInfo;
  vmsFolder?: string;
}

export interface DriveChoices {
  drives: DriveOption[];
  /** Доступный диск с наибольшим свободным местом; доступных нет — null. */
  defaultLetter: string | null;
}

export interface NewProfileInput {
  name: string;
  proxyUrl: string;
  proxyUdp: boolean;
  /** Раскладки клавиатуры (id из таблицы); нет — по умолчанию. */
  keyboardLayouts?: string[];
}

const gbText = (mb: number): string => (mb / MB_PER_GB).toFixed(1).replace(/\.0$/, '');

/** Память запущенных профилей вместе со шлюзами (у каждого профиля свой маленький шлюз). */
function runningMemoryMb(profiles: readonly ProfileSummary[]): number {
  return profiles.filter((profile) => profile.state === 'running').reduce((sum, profile) => sum + profile.memoryMb + GATEWAY_MEMORY_MB, 0);
}

function memoryWarningText(usage: MemoryUsage): string {
  return `Запущенные профили занимают ${gbText(usage.runningMb)} из ${gbText(usage.budgetMb)} ГБ памяти, которую можно им отдать: компьютер может начать тормозить.`;
}

/** «PL» -> «Польша» (словарь ICU в Node); неизвестный код остаётся как есть. */
export function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(['ru'], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * Действия над профилями: создать, запустить, остановить, сбросить, удалить, проверить прокси, подготовить шаблон.
 * Вопросов человеку здесь нет (подтверждения — дело командной строки и окна); сообщения о ходе работы идут в say,
 * итог каждого действия возвращается строкой.
 */
export class ProfileService {
  private readonly deps: ServiceDeps;
  private readonly say: (line: string) => void;
  private readonly reportStep: (key: CreateStepKey) => void;

  /** reportStep — какой шаг создания начался (по ключу из create-steps; окно рисует по нему ход работы). */
  constructor(deps: ServiceDeps, say: (line: string) => void, reportStep: (key: CreateStepKey) => void = () => undefined) {
    this.deps = deps;
    this.say = say;
    this.reportStep = reportStep;
  }

  get warnings(): readonly string[] {
    return this.deps.vbox.environment.warnings;
  }

  /** Windows работает поверх Hyper-V (окно предложит его выключить). */
  get hyperV(): boolean {
    return this.deps.vbox.environment.hyperV === true;
  }

  async list(): Promise<ProfileSummary[]> {
    const profiles = await this.deps.store.list();
    // Прокси здесь не проверяем: лишние запросы через прокси — лишний след. Проверка — отдельное действие.
    const running = new Set(await this.deps.vbox.listRunningVmNames());
    const images = new Map((await this.deps.images.list()).map((image) => [image.id, image]));
    return profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      state: running.has(profilePaths('.', profile.id).vmName) ? 'running' : 'stopped',
      memoryMb: profile.memoryMb,
      cpus: profile.cpus,
      proxy: { scheme: profile.proxy.scheme, host: profile.proxy.host, port: profile.proxy.port },
      imageId: profile.imageId,
      imageTitle: images.get(profile.imageId)?.title ?? profile.imageId,
      ...(images.get(profile.imageId)?.titleEn ? { imageTitleEn: images.get(profile.imageId)!.titleEn! } : {}),
      ...(profile.country ? { country: profile.country } : {}),
      ...(profile.timezone ? { timezone: profile.timezone } : {}),
    }));
  }

  /** Профиль по номеру или по имени; неоднозначное имя — отказ со списком номеров. */
  async find(target: string): Promise<Profile> {
    const profiles = await this.deps.store.list();
    const byId = profiles.find((p) => p.id === target);
    if (byId) return byId;
    const byName = profiles.filter((p) => p.name === target);
    if (byName.length === 1) return byName[0]!;
    if (byName.length > 1) {
      throw new ProfileError('ambiguous', `Профилей с таким именем несколько, укажите номер: ${byName.map((p) => p.id).join(', ')}.`);
    }
    throw new ProfileError('not-found', 'Профиль не найден. Список профилей: list.');
  }

  /** Профиль строго по номеру (имена не сопоставляются): так окно не перепутает профиль с одноимённым номером. */
  async findById(id: string): Promise<Profile> {
    const found = (await this.deps.store.list()).find((profile) => profile.id === id);
    if (!found) throw new ProfileError('not-found', 'Профиль не найден.');
    return found;
  }

  /** Есть ли хотя бы один образ (нет — окно просит ISO). */
  async hasTemplate(): Promise<boolean> {
    return (await this.deps.images.list()).length > 0;
  }

  /** Образы для выбора в форме «Новый профиль»: от нового к старому. */
  images(): Promise<ImageInfo[]> {
    return this.deps.images.list();
  }

  /** «Добавить образ»: .ova или .zip с одним .ova (путь и название проверяет ImageImporter). */
  importImage(file: string, title: string): Promise<ImageInfo> {
    return this.deps.imageImport.import(file, title);
  }

  async buildTemplate(iso: string, step?: (key: string) => void, appIds?: readonly string[], choice?: TemplateChoice): Promise<void> {
    this.sayWarnings();
    await this.deps.template.build(iso, step, appIds, choice);
  }

  /** Скачать ISO Windows 10 выбранного языка с сайта Microsoft; итог — путь к файлу в папке данных. */
  downloadWindowsIso(language: string): Promise<string> {
    return this.windowsIso().download(language);
  }

  /** Образ этого языка уже скачан целиком — путь, иначе null. */
  downloadedWindowsIso(language: string): Promise<string | null> {
    return this.windowsIso().existing(language);
  }

  private windowsIso(): Pick<WindowsIsoSource, 'download' | 'existing'> {
    if (!this.deps.windowsIso) throw new ProfileError('iso-unavailable', 'Скачивание образа Windows недоступно. Скачайте ISO вручную и укажите файл.');
    return this.deps.windowsIso;
  }

  /** Шаблон из готового образа Windows (.ova или .zip с .ova). */
  async importTemplate(imagePath: string): Promise<void> {
    this.sayWarnings();
    await this.deps.templateImport.import(imagePath);
  }

  /** Проверка прокси по готовому адресу (до создания профиля): запрос идёт ЧЕРЕЗ прокси. */
  probe(proxyUrl: string): Promise<ProxyProbeResult> {
    return this.deps.probeProxy(parseProxy(proxyUrl));
  }

  /** Проверка прокси сохранённого профиля. */
  check(profile: Profile): Promise<ProxyProbeResult> {
    return this.deps.probeProxy(profile.proxy);
  }

  /** Границы ползунков «Память» и «Ядра» по железу этого ПК. */
  async resourceLimits(): Promise<ResourceLimits> {
    return profileLimits(await this.deps.detectHost());
  }

  /** Значения ползунков по умолчанию (расчёт по железу), не выходящие за границы; ПК слабый — минимумы. */
  async resourceDefaults(): Promise<ProfileResources> {
    const host = await this.deps.detectHost();
    const limits = profileLimits(host);
    try {
      const picked = pickProfileResources(host);
      return {
        memoryMb: Math.min(limits.memory.maxMb, Math.max(limits.memory.minMb, Math.floor(picked.memoryMb / limits.memory.stepMb) * limits.memory.stepMb)),
        cpus: Math.min(limits.cpus.max, Math.max(limits.cpus.min, picked.cpus)),
      };
    } catch {
      return { memoryMb: limits.memory.minMb, cpus: limits.cpus.min };
    }
  }

  /** Память и ядра выключенного профиля: числа проверяются здесь (окну не верим), сначала VirtualBox, потом файл профиля. */
  async setResources(profile: Profile, memoryMb: number, cpus: number): Promise<string> {
    assertResourcesWithin(await this.resourceLimits(), memoryMb, cpus);
    await this.deps.vbox.setProfileResources(profile.id, memoryMb, cpus);
    await this.deps.store.update(profile.id, { memoryMb, cpus });
    return `Профиль «${profile.name}»: память ${memoryMb / MB_PER_GB} ГБ, ядра ${cpus}.`;
  }

  /** Папка ПК → диск с файлами в выключенном профиле (путь проверяет SharedFilesDisc). */
  sendFiles(profile: Profile, folder: unknown): Promise<string> {
    return this.deps.sharedFiles.send(profile, folder);
  }

  /** Буфер обмена ПК → клавиатура запущенного профиля (ВМ — только этого профиля). */
  pasteText(profile: Profile): Promise<string> {
    if (!this.deps.paste) throw new ProfileError('paste-unavailable', 'Вставка текста недоступна.');
    return this.deps.paste.paste(profile, profilePaths('.', profile.id).vmName);
  }

  removeFiles(profile: Profile): Promise<string> {
    return this.deps.sharedFiles.remove(profile);
  }

  /** Сколько памяти занимают запущенные профили (с их шлюзами) и не пора ли предупредить. */
  async memoryReport(profiles: readonly ProfileSummary[]): Promise<MemoryUsage & { warning: boolean; text: string | null }> {
    const usage = memoryUsage(await this.deps.detectHost(), runningMemoryMb(profiles));
    return { ...usage, text: usage.warning ? memoryWarningText(usage) : null };
  }

  /** Диски для выбора в форме «Новый профиль». */
  async driveChoices(): Promise<DriveChoices> {
    const drives = describeDrives(await this.deps.listDrives());
    return { drives, defaultLetter: defaultDriveLetter(drives) };
  }

  /**
   * Всё, что нужно проверить до создания: ресурсы ПК и образ.
   * imageId — образ профиля: только из каталога (любое другое имя — отказ); не указан — самый новый.
   * letter — диск для ВМ профиля: должен быть в списке самого сервера, место проверяется на нём; без буквы — папка данных.
   */
  async prepareCreate(letter?: string, requested?: ProfileResources, imageId?: string): Promise<CreatePlan> {
    const host = await this.deps.detectHost();
    let vmsFolder: string | undefined;
    if (letter !== undefined) {
      const wanted = parseDriveLetter(letter);
      const drive = (await this.deps.listDrives()).find((candidate) => candidate.letter === wanted);
      if (!drive) throw new ProfileError('bad-drive', `Диск ${wanted}: не найден среди локальных дисков этого компьютера.`);
      if (drive.freeGb < MIN_FREE_DISK_GB) {
        throw new ProfileError('low-disk', `Мало места на диске ${wanted}: нужно не меньше ${MIN_FREE_DISK_GB} ГБ свободно, сейчас ${Math.floor(drive.freeGb)} ГБ. Выберите другой диск.`);
      }
      host.freeDiskGb = drive.freeGb;
      vmsFolder = vmsFolderForDrive(wanted);
    }
    const defaults = pickProfileResources(host);
    if (requested) assertResourcesWithin(profileLimits(host), requested.memoryMb, requested.cpus);
    const resources = requested ?? defaults;
    const available = await this.deps.images.list();
    if (available.length === 0) {
      throw new ProfileError('no-template', 'Шаблон Windows ещё не подготовлен. Сначала подготовьте шаблон из вашего ISO Windows 10 или добавьте готовый образ.');
    }
    const image = imageId === undefined ? available[0]! : await this.deps.images.get(imageId);
    this.sayWarnings();
    return { resources, image, ...(vmsFolder !== undefined ? { vmsFolder } : {}) };
  }

  /** Общие образы шлюза (первый раз — долго, нужен интернет). Командная строка зовёт до вопросов о прокси; окно — внутри шага «Готовлю шлюз». */
  async ensureGatewayImages(): Promise<void> {
    this.say('Готовлю образы шлюза (первый раз — несколько минут, нужен интернет)…');
    await this.deps.gateway.ensureImages();
  }

  /** Создаёт профиль целиком. Проверка прокси уже сделана (probe): страна и пояс из неё определяют язык и часы Windows. */
  async create(input: NewProfileInput, probe: ProxyProbeResult, plan: CreatePlan, onStored?: (profile: Profile) => void): Promise<Profile> {
    const geo = probe.ok ? { country: probe.country, timezone: probe.timezone } : {};
    const { resources } = plan;
    const profile = await this.deps.store.create({
      name: input.name, proxyUrl: input.proxyUrl, proxyUdp: input.proxyUdp, ...geo, ...(input.keyboardLayouts ? { keyboardLayouts: input.keyboardLayouts } : {}), ...resources, imageId: plan.image.id,
      ...(plan.vmsFolder !== undefined ? { vmsFolder: plan.vmsFolder } : {}),
    });
    onStored?.(profile);
    try {
      if (plan.vmsFolder !== undefined) await this.deps.ensureFolder(plan.vmsFolder);
      this.reportStep('clone');
      this.say('Создаю виртуальные машины профиля…');
      await this.deps.vbox.createProfileVm({ id: profile.id, fingerprint: profile.fingerprint, ...resources }, plan.image.id, plan.vmsFolder ?? this.deps.vmsFolder);
      this.reportStep('gateway');
      this.say('Создаю шлюз профиля…');
      await this.deps.gateway.create(profile);
      if (plan.image.os === 'windows') {
        this.reportStep('firstBoot');
        this.say('Первый запуск Windows профиля (несколько минут)…');
        await this.deps.firstBoot.run(profile);
      } else {
        // Настройка имени ПК, пояса и языка делается через ISO настройки Windows: другим системам она не нужна и не подходит.
        this.say('Образ не Windows: первый запуск Windows пропускаю, делаю снимок чистого состояния…');
        await this.deps.vbox.takeCleanSnapshot(profile.id);
      }
      this.reportStep('shortcut');
      await this.deps.shortcuts.create(profile);
    } catch (error) {
      await this.rollbackCreate(profile);
      throw error;
    }
    return profile;
  }

  /** Проверка сети профиля → шлюз без окна (ждём готовности) → профиль в окне. Прокси на старте не проверяется. */
  async start(profile: Profile): Promise<string> {
    const { vmName } = profilePaths('.', profile.id);
    const alreadyStarted = `Профиль «${profile.name}» уже запущен.`;
    // Повторный запуск (двойной клик, кнопка и ярлык одновременно) ничего не перезапускает.
    if ((await this.deps.vbox.listRunningVmNames()).includes(vmName)) return alreadyStarted;
    const release = await this.deps.startLock?.acquire(profile.id);
    if (release === null) return `Профиль «${profile.name}» уже запускается.`;
    try {
      return await this.startUnlocked(profile, vmName);
    } finally {
      await release?.();
    }
  }

  private async startUnlocked(profile: Profile, vmName: string): Promise<string> {
    this.sayWarnings();
    await this.deps.gateway.purgeSeeds();
    await this.deps.vbox.applyProfileWindow(profile);
    await this.warnAboutMemory(profile);
    this.say('Проверяю изоляцию сети профиля…');
    await this.deps.vbox.verifyProfileIsolation(profile.id);
    // Шлюз без окна; профиль не открывается, пока шлюз не подтвердил готовность (иначе трафик мог бы пойти мимо прокси).
    this.say('Запускаю шлюз и жду, пока он поднимет прокси…');
    await this.deps.gateway.start(profile);
    this.say('Открываю Windows профиля…');
    const result = await this.deps.vbox.start(vmName, 'gui');
    return result === 'already-running' ? `Профиль «${profile.name}» уже запущен.` : `Профиль «${profile.name}» запущен.`;
  }

  /** Предупреждение (не запрет): этот профиль вместе с уже запущенными выходит за память, которую можно отдать профилям. */
  private async warnAboutMemory(profile: Profile): Promise<void> {
    try {
      const summaries = await this.list();
      if (summaries.some((s) => s.id === profile.id && s.state === 'running')) return;
      const others = runningMemoryMb(summaries);
      const usage = memoryUsage(await this.deps.detectHost(), others + profile.memoryMb + GATEWAY_MEMORY_MB);
      if (usage.runningMb > usage.budgetMb) this.say(`Внимание: ${memoryWarningText(usage)}`);
    } catch {
      // Предупреждение — удобство: сбой подсчёта запуск не отменяет.
    }
  }

  async stop(profile: Profile, force: boolean): Promise<string> {
    const { vmName, gatewayVmName } = profilePaths('.', profile.id);
    await this.deps.gateway.purgeSeeds();
    const running = new Set(await this.deps.vbox.listRunningVmNames());
    if (!running.has(vmName) && !running.has(gatewayVmName)) return `Профиль «${profile.name}» не запущен.`;
    this.say('Останавливаю профиль…');
    if (running.has(vmName)) await this.deps.vbox.stop(vmName, force ? 'poweroff' : 'save');
    if (running.has(gatewayVmName)) await this.deps.vbox.stop(gatewayVmName, 'poweroff');
    return `Профиль «${profile.name}» остановлен.`;
  }

  /** Возвращает профиль в чистое состояние. Подтверждение — на вызывающем. */
  async reset(profile: Profile): Promise<string> {
    const { gatewayVmName } = profilePaths('.', profile.id);
    this.say('Возвращаю профиль в чистое состояние…');
    await this.deps.vbox.resetProfile(profile.id);
    // Шлюз живёт вместе с профилем: профиль сброшен — шлюз выключаем.
    if ((await this.deps.vbox.listRunningVmNames()).includes(gatewayVmName)) await this.deps.vbox.stop(gatewayVmName, 'poweroff');
    return `Профиль «${profile.name}» сброшен в чистое состояние.`;
  }

  /** Удаляет профиль, его виртуальные машины и ярлык. Подтверждение — на вызывающем. */
  async remove(profile: Profile): Promise<string> {
    // Сначала виртуальные машины: при сбое файлы профиля остаются и удаление можно повторить.
    await this.deps.gateway.purgeSeeds();
    this.say('Удаляю виртуальные машины профиля…');
    await this.deps.vbox.deleteProfileVms(profile.id);
    await this.deps.shortcuts.remove(profile);
    await this.deps.store.delete(profile.id);
    return `Профиль «${profile.name}» удалён.`;
  }

  /** Убирает всё, что успело создаться; ошибки отката не скрывают исходную ошибку. */
  private async rollbackCreate(profile: Profile): Promise<void> {
    await this.deps.shortcuts.remove(profile).catch(() => undefined);
    await this.deps.vbox.deleteProfileVms(profile.id).catch(() => undefined);
    await this.deps.store.delete(profile.id).catch(() => undefined);
  }

  private sayWarnings(): void {
    this.warnings.forEach((warning) => this.say(`Внимание: ${warning}`));
  }
}
