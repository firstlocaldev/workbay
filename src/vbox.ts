import { PROFILE_CLEAN_SNAPSHOT, SHARED_FILES_SLOT, TEMPLATE_APPS_DVD_MIN_PORT, TEMPLATE_BASE_SNAPSHOT, TEMPLATE_VM_NAME, VBOX_DISK_CONTROLLER_NAME } from './constants.ts';
import { ProfileError } from './errors.ts';
import { isImageId } from './image-catalog.ts';
import { profilePaths } from './paths.ts';
import {
  attachGatewaySeedArgs,
  buildGatewayVmCommands,
  buildProfileVmCommands,
  buildTemplateRestoreCommands,
  buildTemplateVmCommands,
  checkedVmName,
  keyboardScancodesArgs,
  keyboardStringArgs,
  cloneFromTemplateArgs,
  closeDvdMediumArgs,
  detachGatewaySeedArgs,
  discardStateArgs,
  importedTemplateSettingsArgs,
  importTemplateArgs,
  disableSerialPortArgs,
  dvdMediumArgs,
  importApplianceArgs,
  importedImageSettingsArgs,
  listRunningVmsArgs,
  listVmsArgs,
  restoreSnapshotArgs,
  setResourcesArgs,
  showVmInfoArgs,
  startVmArgs,
  stopVmArgs,
  takeSnapshotArgs,
  unattendedDetectArgs,
  unattendedInstallArgs,
  unregisterVmArgs,
  type GatewayVmOptions,
  type ProfileVmOptions,
  type StartMode,
  type StopMode,
  type UnattendedInstallOptions,
} from './vbox-commands.ts';
import { profileHardwareCommands, profileWindowCommands } from './vbox-window.ts';
import type { Fingerprint } from './fingerprint.ts';
import { checkEnvironment, locateVBoxManage, type EnvironmentReport, type FileExists, type HyperVProbe } from './vbox-environment.ts';
import { nextFreePort, parseDvdSlots, parseMachineReadable, parseUnattendedDetect, parseVmList, type DetectedWindows, type DvdSlot } from './vbox-parse.ts';
import { VBoxRunner, type VBoxCommandRunner } from './vbox-runner.ts';

export type { VBoxCommandRunner } from './vbox-runner.ts';

/** Упрощённое состояние ВМ: running — работает; stopped — выключена; saved — сохранено состояние; other — переходное/на паузе. */
export type VmState = 'running' | 'stopped' | 'saved' | 'other';

export interface VmInfo {
  name: string;
  state: VmState;
  /** Состояние как его назвал VirtualBox (VMState). */
  rawState: string;
  settings: Map<string, string>;
}

export type StartResult = 'started' | 'already-running';

const STOPPED_RAW_STATES = new Set(['poweroff', 'aborted', 'aborted-saved']);
const MAX_NICS_TO_CHECK = 8;
const SHARED_DISC_STOPPED_MESSAGE = 'Выключите профиль, чтобы передать файлы.';

function toVmState(raw: string): VmState {
  if (raw === 'running') return 'running';
  if (raw === 'saved') return 'saved';
  if (STOPPED_RAW_STATES.has(raw)) return 'stopped';
  return 'other';
}

export interface ConnectOptions {
  fileExists?: FileExists;
  env?: Record<string, string | undefined>;
  hyperV?: HyperVProbe;
}

/**
 * Управление ВМ профилей через VBoxManage. Все вызовы — массивами аргументов через переданный runner;
 * в тестах runner заменяется записывающим объектом.
 */
export class VBoxOrchestrator {
  readonly environment: EnvironmentReport;
  private readonly runner: VBoxCommandRunner;

  constructor(runner: VBoxCommandRunner, environment: EnvironmentReport) {
    this.runner = runner;
    this.environment = environment;
  }

  /** Находит VirtualBox, проверяет версию и Hyper-V. Нет VirtualBox или версия не 7.x — понятная ошибка. */
  static async connect(options: ConnectOptions = {}): Promise<VBoxOrchestrator> {
    const vboxManagePath = await locateVBoxManage(options.fileExists, options.env);
    const runner = new VBoxRunner(vboxManagePath);
    const environment = await checkEnvironment(runner, vboxManagePath, options.hyperV);
    return new VBoxOrchestrator(runner, environment);
  }

  /** Пустой шаблон Windows (ВМ, диск, контроллер, COM1 в файл). Установку и снимок «base» делает TemplateBuilder. */
  async createTemplateVm(baseFolder: string, resources: { memoryMb: number; cpus: number }, logFile: string): Promise<void> {
    await this.runAll(buildTemplateVmCommands(baseFolder, resources.memoryMb, resources.cpus, logFile));
  }

  /** Собранный шаблон (выключен, без снимка): обычные 2 ядра / 4 ГБ и кэш диска хоста выключен. Профили свои ресурсы ставят сами. */
  async restoreTemplateSettings(): Promise<void> {
    await this.runAll(buildTemplateRestoreCommands());
  }

  /** Готовый Windows из .ova как шаблон («workbay-template»). Снимок «base» делает finalizeTemplate. */
  async importTemplateVm(ovaPath: string, baseFolder: string): Promise<void> {
    await this.runner.run(importTemplateArgs(ovaPath, baseFolder));
    await this.runner.run(importedTemplateSettingsArgs());
  }

  /** Убирает шаблон, собранный не до конца (только при сбое его же сборки). */
  async deleteTemplateVm(): Promise<void> {
    await this.runner.run(unregisterVmArgs(TEMPLATE_VM_NAME));
  }

  /** Импорт готового образа (.ova) как ВМ с именем образа; долгая операция. Снимок «base» — takeBaseSnapshot. */
  async importAppliance(ovaPath: string, vmName: string, baseFolder: string): Promise<void> {
    await this.runner.run(importApplianceArgs(ovaPath, vmName, baseFolder));
    await this.runner.run(importedImageSettingsArgs(vmName));
  }

  /** Снимок «base» образа: с него клонируются профили. */
  async takeBaseSnapshot(vmName: string): Promise<void> {
    await this.runner.run(takeSnapshotArgs(vmName, TEMPLATE_BASE_SNAPSHOT));
  }

  /** Убирает образ вместе с дисками (только при сбое его же импорта). */
  async deleteImageVm(vmName: string): Promise<void> {
    if (!isImageId(vmName)) throw new ProfileError('bad-value', 'Недопустимое имя образа.');
    await this.runner.run(unregisterVmArgs(vmName));
  }

  /** Что VirtualBox знает про ISO Windows: версия, язык, редакции. */
  async detectWindows(isoPath: string): Promise<DetectedWindows> {
    return parseUnattendedDetect(await this.runner.run(unattendedDetectArgs(isoPath)));
  }

  /** Готовит установку Windows в шаблоне (диски автоустановки подключаются, ВМ не запускается). */
  async installUnattended(options: UnattendedInstallOptions): Promise<void> {
    await this.runner.run(unattendedInstallArgs(TEMPLATE_VM_NAME, options));
  }

  /** Все DVD-приводы шаблона очищаются (установочные ISO больше не нужны), COM1 выключается; затем снимок «base». */
  async finalizeTemplate(): Promise<void> {
    await this.emptyAllDvds(TEMPLATE_VM_NAME);
    await this.runner.run(disableSerialPortArgs(TEMPLATE_VM_NAME));
    await this.runner.run(takeSnapshotArgs(TEMPLATE_VM_NAME, TEMPLATE_BASE_SNAPSHOT));
  }

  /** Подключает ISO как ещё один DVD-привод шаблона (на новый порт SATA); ВМ должна быть выключена. */
  async attachExtraDvd(vmName: string, isoPath: string): Promise<void> {
    const port = Math.max(nextFreePort((await this.getVmInfo(vmName)).settings, VBOX_DISK_CONTROLLER_NAME), TEMPLATE_APPS_DVD_MIN_PORT);
    await this.runner.run(dvdMediumArgs(vmName, { controller: VBOX_DISK_CONTROLLER_NAME, port, device: 0 }, isoPath));
  }

  /** Вставляет ISO в первый пустой привод ВМ; пустого привода нет — ошибка. Возвращает слот для последующего извлечения. */
  async insertIntoEmptyDvd(vmName: string, isoPath: string): Promise<DvdSlot> {
    const slot = parseDvdSlots((await this.getVmInfo(vmName)).settings).find((s) => s.medium === 'emptydrive');
    if (!slot) throw new ProfileError('no-dvd', 'В виртуальной машине нет свободного привода для диска. Пересоздайте шаблон Windows.');
    await this.runner.run(dvdMediumArgs(vmName, slot, isoPath));
    return slot;
  }

  async ejectDvd(vmName: string, slot: DvdSlot, isoPath: string): Promise<void> {
    await this.runner.run(dvdMediumArgs(vmName, slot, 'emptydrive'));
    await this.closeMediumQuietly(isoPath);
  }

  /** Убирает привод из ВМ совсем: у настоящего ПК после установки не обязательно есть оптический привод, а «VBOX CD-ROM» — признак ВМ. */
  async removeDvdDrive(vmName: string, slot: DvdSlot): Promise<void> {
    await this.runner.run(dvdMediumArgs(vmName, slot, 'none'));
  }

  /** Убрать носитель из реестра VirtualBox; не вышло (например, это .viso) — не беда, диск уже извлечён. */
  private async closeMediumQuietly(mediumPath: string): Promise<void> {
    try {
      await this.runner.run(closeDvdMediumArgs(mediumPath));
    } catch {
      // Носитель остаётся в списке VirtualBox — на работу не влияет.
    }
  }

  private async emptyAllDvds(vmName: string): Promise<void> {
    for (const slot of parseDvdSlots((await this.getVmInfo(vmName)).settings)) {
      if (slot.medium === 'emptydrive') continue;
      await this.runner.run(dvdMediumArgs(vmName, slot, 'emptydrive'));
      await this.closeMediumQuietly(slot.medium);
    }
  }

  /**
   * Связанный клон шаблона + свой отпечаток и сеть. Снимок «clean» берётся позже, после первого запуска Windows
   * (takeCleanSnapshot): так сброс возвращает уже настроенную Windows с тем же именем ПК и идентификаторами.
   */
  async createProfileVm(options: ProfileVmOptions, templateName: string, baseFolder: string): Promise<void> {
    const { vmName } = profilePaths('.', options.id);
    // Всё собираем и проверяем до первого вызова: плохие данные не оставляют полусозданной ВМ.
    const commands = [
      cloneFromTemplateArgs(templateName, TEMPLATE_BASE_SNAPSHOT, options.id, baseFolder),
      ...buildProfileVmCommands(options),
    ];
    try {
      await this.runAll(commands);
    } catch (error) {
      await this.runner.run(unregisterVmArgs(vmName)).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Перед каждым запуском окна профиля (старые профили получают то же, что новые): USB-планшет, видеорежим, окно без меню и
   * подсказок, заголовок — имя профиля. Работающую ВМ не трогаем; у «сохранённой» меняется только вид окна (железо менять нельзя).
   * Сбой одной команды запуск не отменяет: это косметика, а не безопасность.
   */
  async applyProfileWindow(profile: { id: string; name: string; fingerprint: Fingerprint; memoryMb: number; cpus: number }): Promise<void> {
    const { vmName } = profilePaths('.', profile.id);
    const { state } = await this.getVmInfo(vmName);
    if (state === 'running') return;
    const commands = [
      // Память и ядра из профиля: откат на снимок «clean» вернул бы значения снимка.
      ...(state === 'stopped' ? [setResourcesArgs(vmName, profile.memoryMb, profile.cpus), ...profileHardwareCommands(vmName, profile.fingerprint)] : []),
      ...profileWindowCommands(vmName, profile.name),
    ];
    for (const args of commands) await this.runner.run(args).catch(() => undefined);
  }

  /** Меняет память и ядра выключенной ВМ профиля. Работает или «сохранена» — отказ: VirtualBox не даёт менять железо. */
  async setProfileResources(id: string, memoryMb: number, cpus: number): Promise<void> {
    const { vmName } = profilePaths('.', id);
    const args = setResourcesArgs(vmName, memoryMb, cpus);
    if ((await this.getVmInfo(vmName)).state !== 'stopped') {
      throw new ProfileError('profile-running', 'Выключите профиль, чтобы изменить память и ядра.');
    }
    await this.runner.run(args);
  }

  /** Отказ, если ВМ профиля не выключена полностью (работает, «сохранена», на паузе): VirtualBox не даёт менять её диски. */
  async assertStopped(id: string, message: string): Promise<void> {
    const { vmName } = profilePaths('.', id);
    if ((await this.getVmInfo(vmName)).state !== 'stopped') throw new ProfileError('profile-running', message);
  }

  /**
   * Подключает ISO как DVD выключенного профиля. Привод берётся готовый (если в ВМ есть слот DVD), иначе добавляется на SATA-порт,
   * где действуют ключи ATAPI (в Windows это «HL-DT-ST DVDRAM…», а не «VBOX CD-ROM»). Предыдущий образ убирает detachSharedDisc.
   */
  async attachSharedDisc(id: string, isoPath: string): Promise<void> {
    const { vmName } = profilePaths('.', id);
    await this.assertStopped(id, SHARED_DISC_STOPPED_MESSAGE);
    const slot = parseDvdSlots((await this.getVmInfo(vmName)).settings)[0] ?? { ...SHARED_FILES_SLOT, medium: 'emptydrive' };
    await this.runner.run(dvdMediumArgs(vmName, slot, isoPath));
  }

  /** Извлекает образ(ы) и убирает привод совсем (как после первого запуска: антидетект). Привода не было — false. */
  async detachSharedDisc(id: string): Promise<boolean> {
    const { vmName } = profilePaths('.', id);
    await this.assertStopped(id, SHARED_DISC_STOPPED_MESSAGE);
    const slots = parseDvdSlots((await this.getVmInfo(vmName)).settings);
    for (const slot of slots) {
      if (slot.medium !== 'emptydrive') await this.ejectDvd(vmName, slot, slot.medium);
      await this.removeDvdDrive(vmName, slot);
    }
    return slots.length > 0;
  }

  /** Снимок «clean»: к нему откатывает сброс профиля. */
  async takeCleanSnapshot(id: string): Promise<void> {
    await this.runner.run(takeSnapshotArgs(profilePaths('.', id).vmName, PROFILE_CLEAN_SNAPSHOT));
  }

  /** Шлюз профиля: NAT наружу + внутренняя сеть профиля, загрузка с ISO Alpine + общий ISO «база», COM1 в файл. */
  async createGatewayVm(options: GatewayVmOptions): Promise<void> {
    const commands = buildGatewayVmCommands(options);
    try {
      await this.runAll(commands);
    } catch (error) {
      await this.runner.run(unregisterVmArgs(profilePaths('.', options.id).gatewayVmName)).catch(() => undefined);
      throw error;
    }
  }

  /** Подключает ISO настроек профиля к шлюзу (IDE 1:0). */
  async attachGatewaySeed(id: string, seedIso: string): Promise<void> {
    await this.runner.run(attachGatewaySeedArgs(profilePaths('.', id).gatewayVmName, seedIso));
  }

  /**
   * Извлекает ISO настроек из работающего шлюза. VirtualBox может отказать, пока гость держит привод, —
   * тогда повторяем с --forceunmount. Возвращает, понадобилась ли принудительность. Файл ISO из реестра VirtualBox убирается.
   */
  async detachGatewaySeed(id: string, seedIso: string): Promise<'plain' | 'forced'> {
    const { gatewayVmName } = profilePaths('.', id);
    const closeArgs = closeDvdMediumArgs(seedIso);
    let how: 'plain' | 'forced' = 'plain';
    try {
      await this.runner.run(detachGatewaySeedArgs(gatewayVmName, false));
    } catch {
      how = 'forced';
      await this.runner.run(detachGatewaySeedArgs(gatewayVmName, true));
    }
    await this.runner.run(closeArgs).catch(() => undefined);
    return how;
  }

  async listVmNames(): Promise<string[]> {
    return parseVmList(await this.runner.run(listVmsArgs()));
  }

  async listRunningVmNames(): Promise<string[]> {
    return parseVmList(await this.runner.run(listRunningVmsArgs()));
  }

  async getVmInfo(vmName: string): Promise<VmInfo> {
    const settings = parseMachineReadable(await this.runner.run(showVmInfoArgs(vmName)));
    const rawState = settings.get('VMState');
    if (!rawState) throw new ProfileError('vbox-parse', 'Не удалось узнать состояние виртуальной машины.');
    return { name: vmName, state: toVmState(rawState), rawState, settings };
  }

  /** Нажать клавиши в запущенной ВМ (сканкоды hex). */
  async typeScancodes(vmName: string, codes: readonly string[]): Promise<void> {
    await this.runner.run(keyboardScancodesArgs(vmName, codes));
  }

  /** Напечатать строку (печатные ASCII) в запущенной ВМ. */
  async typeString(vmName: string, text: string): Promise<void> {
    await this.runner.run(keyboardStringArgs(vmName, text));
  }

  /** Уже работающая ВМ второй раз не запускается. */
  async start(vmName: string, mode: StartMode): Promise<StartResult> {
    checkedVmName(vmName);
    if ((await this.getVmInfo(vmName)).state === 'running') return 'already-running';
    await this.runner.run(startVmArgs(vmName, mode));
    return 'started';
  }

  async stop(vmName: string, mode: StopMode): Promise<void> {
    await this.runner.run(stopVmArgs(vmName, mode));
  }

  /** ВМ в состоянии saved → выключена (память теряется). Для шлюза: ему нечего хранить. */
  async discardSavedState(vmName: string): Promise<void> {
    await this.runner.run(discardStateArgs(vmName));
  }

  /** Сброс профиля = откат на снимок «clean»; отпечатки те же (они в снимке). */
  async resetProfile(id: string): Promise<void> {
    const { vmName } = profilePaths('.', id);
    const info = await this.getVmInfo(vmName);
    if (info.state === 'running' || info.state === 'other') await this.stop(vmName, 'poweroff');
    await this.runner.run(restoreSnapshotArgs(vmName, PROFILE_CLEAN_SNAPSHOT));
  }

  /** Удаляет ВМ профиля и шлюза вместе с дисками; чего уже нет в VirtualBox — пропускает. */
  async deleteProfileVms(id: string): Promise<void> {
    const { vmName, gatewayVmName } = profilePaths('.', id);
    const registered = new Set(await this.listVmNames());
    const running = new Set(await this.listRunningVmNames());
    for (const name of [vmName, gatewayVmName]) {
      if (!registered.has(name)) continue;
      if (running.has(name)) await this.stop(name, 'poweroff');
      await this.runner.run(unregisterVmArgs(name));
    }
  }

  /** По конфигу ВМ: единственный адаптер — внутренняя сеть своего шлюза, остальные выключены. */
  async verifyProfileIsolation(id: string): Promise<void> {
    const { vmName, intnetName } = profilePaths('.', id);
    const { settings } = await this.getVmInfo(vmName);
    const problem = (): never => {
      throw new ProfileError('not-isolated', 'Сеть профиля настроена небезопасно: старт отменён. Пересоздайте профиль.');
    };
    if (settings.get('nic1') !== 'intnet' || settings.get('intnet1') !== intnetName) problem();
    for (let nic = 2; nic <= MAX_NICS_TO_CHECK; nic++) {
      if (settings.get(`nic${nic}`) !== 'none') problem();
    }
  }

  private async runAll(commands: string[][]): Promise<void> {
    for (const args of commands) await this.runner.run(args);
  }
}
