import path from 'node:path';
import {
  GATEWAY_IDE_ALPINE_SLOT,
  GATEWAY_IDE_BASE_SLOT,
  GATEWAY_IDE_SEED_SLOT,
  GATEWAY_MEMORY_MB,
  GATEWAY_UART_IO_BASE,
  GATEWAY_UART_IRQ,
  MB_PER_GB,
  TEMPLATE_CPUS,
  TEMPLATE_DISK_FILE_NAME,
  TEMPLATE_DISK_GB,
  TEMPLATE_MEMORY_MB,
  TEMPLATE_VIDEO_MEMORY_MB,
  TEMPLATE_VM_NAME,
  VBOX_DISK_CONTROLLER_NAME,
  VBOX_DVD_CONTROLLER_NAME,
  VBOX_GATEWAY_OS_TYPE,
  VBOX_MAX_NICS,
  VBOX_NIC_TYPE,
  VBOX_OS_TYPE,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import type { Fingerprint } from './fingerprint.ts';
import { acpiOemFor, OPTICAL_DRIVE } from './fingerprint-data.ts';
import { isImageId } from './image-catalog.ts';
import { profilePaths } from './paths.ts';
import { profileHardwareCommands, profileWindowCommands } from './vbox-window.ts';
import { assertValidProfileId } from './profile-id.ts';
import { assertPositiveInt } from './profile.ts';

/**
 * Сборщик команд VBoxManage. Каждая функция возвращает массив аргументов;
 * запускает их только VBoxRunner через execFile без оболочки.
 */

export interface ProfileVmOptions {
  id: string;
  fingerprint: Fingerprint;
  memoryMb: number;
  cpus: number;
}

const PCBIOS = 'VBoxInternal/Devices/pcbios/0/Config';
const ACPI = 'VBoxInternal/Devices/acpi/0/Config';
const AHCI_PORT0 = 'VBoxInternal/Devices/ahci/0/Config/Port0';
/** SATA-порт DVD-привода клона шаблона (unattended install ставит его на порт 1). */
const AHCI_OPTICAL_PORT = 'VBoxInternal/Devices/ahci/0/Config/Port1';
/** Так VirtualBox понимает «поле пустое» (пустую строку он считает удалением ключа). */
const DMI_EMPTY = '<EMPTY>';
/** Эти ключи VirtualBox читает как числа; остальные — строки. «8715» без префикса string: он тоже считает числом, и ВМ не стартует (VERR_CFGM_NOT_STRING). */
const NUMERIC_EXTRADATA_KEYS: ReadonlySet<string> = new Set([`${PCBIOS}/DmiBIOSReleaseMajor`, `${PCBIOS}/DmiBIOSReleaseMinor`]);
const NUMBER_LIKE = /^(0x[0-9a-f]+|-?\d+)$/i;

export function extraDataValue(key: string, value: string): string {
  return !NUMERIC_EXTRADATA_KEYS.has(key) && NUMBER_LIKE.test(value) ? `string:${value}` : value;
}
const ACPI_OEM_ID_LENGTH = 6;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SAFE_VM_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/;

function assertSafeValue(label: string, value: string): void {
  if (CONTROL_CHARS.test(value) || value.startsWith('-')) {
    throw new ProfileError('bad-value', `Недопустимое значение в поле «${label}».`);
  }
}

function assertSafeVmReference(label: string, value: string): void {
  if (!SAFE_VM_REFERENCE.test(value)) {
    throw new ProfileError('bad-value', `Недопустимое имя «${label}»: допустимы буквы, цифры, пробел, точка, дефис и подчёркивание.`);
  }
}

/** Связанная копия шаблона (свой разностный диск) в папке профиля. */
export function cloneFromTemplateArgs(templateName: string, snapshotName: string, id: string, baseFolder: string): string[] {
  assertValidProfileId(id);
  assertSafeVmReference('шаблон', templateName);
  assertSafeVmReference('снимок шаблона', snapshotName);
  assertSafeValue('папка профиля', baseFolder);
  const { vmName } = profilePaths('.', id);
  return ['clonevm', templateName, '--snapshot', snapshotName, '--options', 'link', '--name', vmName, '--basefolder', baseFolder, '--register'];
}

function modifyVmArgs(options: ProfileVmOptions): string[] {
  const { vmName, intnetName } = profilePaths('.', options.id);
  const args = [
    'modifyvm', vmName,
    '--memory', String(options.memoryMb),
    '--cpus', String(options.cpus),
    '--nic1', 'intnet',
    '--intnet1', intnetName,
    '--nic-type1', VBOX_NIC_TYPE,
    '--macaddress1', options.fingerprint.mac,
    '--cable-connected1', 'on',
    // Видеопамять и IO-APIC как у обычного ПК (ядра и память — из расчёта по хосту).
    '--vram', String(TEMPLATE_VIDEO_MEMORY_MB),
    '--ioapic', 'on',
    '--clipboard-mode', 'disabled',
    '--drag-and-drop', 'disabled',
  ];
  for (let nic = 2; nic <= VBOX_MAX_NICS; nic++) args.push(`--nic${nic}`, 'none');
  // Аппаратные часы по UTC: Windows считает так же (RealTimeIsUniversal), пояс профиля задаёт только отображение.
  args.push('--rtc-use-utc', 'on');
  return args;
}

function extraDataCommands(vmName: string, f: Fingerprint): string[][] {
  const acpi = acpiOemFor(f.system.vendor);
  const entries: Array<[string, string]> = [
    [`${PCBIOS}/DmiSystemVendor`, f.system.vendor],
    [`${PCBIOS}/DmiSystemProduct`, f.system.product],
    [`${PCBIOS}/DmiSystemVersion`, f.system.version],
    [`${PCBIOS}/DmiSystemSerial`, f.system.serial],
    [`${PCBIOS}/DmiSystemSKU`, f.system.sku],
    [`${PCBIOS}/DmiSystemFamily`, f.system.family],
    [`${PCBIOS}/DmiSystemUuid`, f.systemUuid],
    [`${PCBIOS}/DmiBoardVendor`, f.board.vendor],
    [`${PCBIOS}/DmiBoardProduct`, f.board.product],
    [`${PCBIOS}/DmiBoardVersion`, f.board.version],
    [`${PCBIOS}/DmiBoardSerial`, f.board.serial],
    [`${PCBIOS}/DmiBIOSVendor`, f.bios.vendor],
    [`${PCBIOS}/DmiBIOSVersion`, f.bios.version],
    [`${PCBIOS}/DmiBIOSReleaseDate`, f.bios.releaseDate],
    [`${PCBIOS}/DmiBIOSReleaseMajor`, String(f.bios.releaseMajor)],
    [`${PCBIOS}/DmiBIOSReleaseMinor`, String(f.bios.releaseMinor)],
    [`${AHCI_PORT0}/SerialNumber`, f.disk.serial],
    [`${AHCI_PORT0}/ModelNumber`, f.disk.model],
    [`${AHCI_PORT0}/FirmwareRevision`, f.disk.firmware],
    // Строки DMI type 11 «vboxVer_…/vboxRev_…» — явный признак VirtualBox.
    [`${PCBIOS}/DmiOEMVBoxVer`, DMI_EMPTY],
    [`${PCBIOS}/DmiOEMVBoxRev`, DMI_EMPTY],
    // Заголовки таблиц ACPI («VBOX») — под производителя набора железа.
    [`${ACPI}/AcpiOemId`, acpi.oemId.padEnd(ACPI_OEM_ID_LENGTH, ' ')],
    [`${ACPI}/AcpiCreatorId`, acpi.creatorId],
    [`${ACPI}/AcpiOemTabId`, acpi.oemTabId],
    // Привод на время первого запуска выглядит как настоящий, а не «VBOX CD-ROM».
    [`${AHCI_OPTICAL_PORT}/ATAPIVendorId`, OPTICAL_DRIVE.vendorId],
    [`${AHCI_OPTICAL_PORT}/ATAPIProductId`, OPTICAL_DRIVE.productId],
    [`${AHCI_OPTICAL_PORT}/ATAPIRevision`, OPTICAL_DRIVE.revision],
  ];
  const commands: string[][] = [];
  for (const [key, value] of entries) {
    assertSafeValue(key, value);
    // Пустое значение в VBoxManage удаляет ключ, а нам нужно «не задано» — пропускаем.
    if (value !== '') commands.push(['setextradata', vmName, key, extraDataValue(key, value)]);
  }
  return commands;
}

/** Память и ядра выключенной ВМ профиля. */
export function setResourcesArgs(vmName: string, memoryMb: number, cpus: number): string[] {
  assertPositiveInt('память (МБ)', memoryMb);
  assertPositiveInt('ядра', cpus);
  return ['modifyvm', checkedVmName(vmName), '--memory', String(memoryMb), '--cpus', String(cpus)];
}

export type StartMode = 'gui' | 'headless';
export type StopMode = 'save' | 'poweroff';

/** Имя ВМ, которое приходит снаружи (из CLI): только безопасные символы, не может быть опцией. */
export function checkedVmName(vmName: string): string {
  assertSafeVmReference('ВМ', vmName);
  return vmName;
}

export const listVmsArgs = (): string[] => ['list', 'vms'];
export const listRunningVmsArgs = (): string[] => ['list', 'runningvms'];
export const showVmInfoArgs = (vmName: string): string[] => ['showvminfo', checkedVmName(vmName), '--machinereadable'];
export const startVmArgs = (vmName: string, mode: StartMode): string[] => ['startvm', checkedVmName(vmName), '--type', mode];
export const stopVmArgs = (vmName: string, mode: StopMode): string[] => ['controlvm', checkedVmName(vmName), mode === 'save' ? 'savestate' : 'poweroff'];
/** Забыть сохранённое состояние ВМ (она станет выключенной): так её диски снова можно менять. */
export const discardStateArgs = (vmName: string): string[] => ['discardstate', checkedVmName(vmName)];
/** Сканкоды (по два знака hex) клавиш в ВМ: нажатия и отпускания. */
export function keyboardScancodesArgs(vmName: string, codes: readonly string[]): string[] {
  if (codes.length === 0 || codes.some((code) => !/^[0-9a-f]{2}$/i.test(code))) throw new ProfileError('bad-value', 'Недопустимый сканкод клавиши.');
  return ['controlvm', checkedVmName(vmName), 'keyboardputscancode', ...codes];
}

/** Печать строки в ВМ: только печатные ASCII (раскладку и перевод строки решает вызывающий). Аргумент идёт отдельным элементом, без оболочки. */
export function keyboardStringArgs(vmName: string, text: string): string[] {
  if (text === '' || !/^[\x20-\x7e]+$/.test(text)) throw new ProfileError('bad-value', 'Недопустимые знаки для печати в профиль.');
  return ['controlvm', checkedVmName(vmName), 'keyboardputstring', text];
}
export const unregisterVmArgs = (vmName: string): string[] => ['unregistervm', checkedVmName(vmName), '--delete'];

/** Путь к .ova, который уходит в VBoxManage: абсолютный, .ova, не похож на опцию. */
export function assertOvaPathArg(label: string, value: string): void {
  assertSafeValue(label, value);
  if (!path.win32.isAbsolute(value) || !/\.ova$/i.test(value)) {
    throw new ProfileError('bad-value', `Недопустимый путь «${label}»: нужен полный путь к файлу .ova.`);
  }
}

/** Импорт образа: ВМ с заданным безопасным именем в папку ВМ Workbay. */
export function importApplianceArgs(ovaPath: string, vmName: string, baseFolder: string): string[] {
  assertOvaPathArg('образ', ovaPath);
  if (!isImageId(vmName)) throw new ProfileError('bad-value', 'Недопустимое имя образа.');
  assertSafeValue('папка ВМ', baseFolder);
  return ['import', ovaPath, '--vsys', '0', '--vmname', vmName, '--basefolder', baseFolder];
}

export function takeSnapshotArgs(vmName: string, snapshotName: string): string[] {
  assertSafeVmReference('снимок', snapshotName);
  return ['snapshot', checkedVmName(vmName), 'take', snapshotName];
}

export function restoreSnapshotArgs(vmName: string, snapshotName: string): string[] {
  assertSafeVmReference('снимок', snapshotName);
  return ['snapshot', checkedVmName(vmName), 'restore', snapshotName];
}

/** Путь к ISO, который уходит в VBoxManage: абсолютный, .iso, не похож на опцию. */
export function assertIsoPathArg(label: string, value: string): void {
  assertSafeValue(label, value);
  if (!path.win32.isAbsolute(value) || !/\.iso$/i.test(value)) {
    throw new ProfileError('bad-value', `Недопустимый путь «${label}»: нужен полный путь к файлу .iso.`);
  }
}

/**
 * Шаблон Windows: ВМ без сети, обычный BIOS (DMI-отпечатки профилей действуют только на BIOS), пустой диск.
 * COM1 пишется в файл: по нему хост видит, что Windows дошла до sysprep (после установки порт выключается).
 */
export function buildTemplateVmCommands(baseFolder: string, memoryMb: number, cpus: number, logFile: string): string[][] {
  assertSafeValue('папка ВМ', baseFolder);
  assertSafeValue('лог шаблона', logFile);
  assertPositiveInt('память (МБ)', memoryMb);
  assertPositiveInt('ядра', cpus);
  const diskFile = path.join(baseFolder, TEMPLATE_VM_NAME, TEMPLATE_DISK_FILE_NAME);
  return [
    ['createvm', '--name', TEMPLATE_VM_NAME, '--ostype', VBOX_OS_TYPE, '--register', '--basefolder', baseFolder],
    [
      'modifyvm', TEMPLATE_VM_NAME, '--memory', String(memoryMb), '--cpus', String(cpus), '--vram', String(TEMPLATE_VIDEO_MEMORY_MB),
      '--firmware', 'bios', '--paravirt-provider', 'none', '--rtc-use-utc', 'on', '--nic1', 'none', '--uart1', GATEWAY_UART_IO_BASE, String(GATEWAY_UART_IRQ), '--uart-mode1', 'file', logFile,
    ],
    ['createmedium', 'disk', '--filename', diskFile, '--size', String(TEMPLATE_DISK_GB * MB_PER_GB), '--format', 'VDI'],
    ['storagectl', TEMPLATE_VM_NAME, '--name', VBOX_DISK_CONTROLLER_NAME, '--add', 'sata', '--controller', 'IntelAhci', '--hostiocache', 'on'],
    ['storageattach', TEMPLATE_VM_NAME, '--storagectl', VBOX_DISK_CONTROLLER_NAME, '--port', '0', '--device', '0', '--type', 'hdd', '--medium', diskFile],
  ];
}

/**
 * После сборки (ВМ выключена, снимка ещё нет): обычные ресурсы шаблона и кэш диска хоста выключен,
 * чтобы клоны профилей не наследовали ни большие значения, ни кэш хоста (при сбое питания он теряет записи).
 */
export function buildTemplateRestoreCommands(): string[][] {
  return [
    setResourcesArgs(TEMPLATE_VM_NAME, TEMPLATE_MEMORY_MB, TEMPLATE_CPUS),
    ['storagectl', TEMPLATE_VM_NAME, '--name', VBOX_DISK_CONTROLLER_NAME, '--hostiocache', 'off'],
  ];
}

export interface GatewayVmOptions {
  id: string;
  /** Загрузочный ISO Alpine. */
  alpineIso: string;
  /** Общий ISO «база» (пакеты и sing-box, без секретов). */
  baseIso: string;
  baseFolder: string;
  /** Файл, в который VirtualBox пишет COM1 шлюза. */
  logFile: string;
}

const attachDvdArgs = (vmName: string, slot: { port: number; device: number }, medium: string): string[] => [
  'storageattach', vmName, '--storagectl', VBOX_DVD_CONTROLLER_NAME, '--port', String(slot.port), '--device', String(slot.device), '--type', 'dvddrive', '--medium', medium,
];

/**
 * Шлюз: адаптер 1 — NAT (выход в интернет), адаптер 2 — внутренняя сеть профиля; без диска.
 * IDE 0:0 — Alpine, 0:1 — общий ISO «база»; ISO настроек (IDE 1:0) подключается только на время старта.
 * Доступ из NAT к localhost хоста закрыт по умолчанию — опцию --nat-localhostreachable не включаем.
 */
export function buildGatewayVmCommands(options: GatewayVmOptions): string[][] {
  assertIsoPathArg('ISO Alpine', options.alpineIso);
  assertIsoPathArg('ISO база', options.baseIso);
  assertSafeValue('папка ВМ', options.baseFolder);
  assertSafeValue('лог шлюза', options.logFile);
  const { gatewayVmName, intnetName } = profilePaths('.', options.id);
  return [
    ['createvm', '--name', gatewayVmName, '--ostype', VBOX_GATEWAY_OS_TYPE, '--register', '--basefolder', options.baseFolder],
    [
      'modifyvm', gatewayVmName, '--memory', String(GATEWAY_MEMORY_MB), '--cpus', '1',
      '--boot1', 'dvd', '--boot2', 'none', '--boot3', 'none', '--boot4', 'none',
      '--nic1', 'nat', '--cable-connected1', 'on',
      '--nic2', 'intnet', '--intnet2', intnetName, '--cable-connected2', 'on',
      '--uart1', GATEWAY_UART_IO_BASE, String(GATEWAY_UART_IRQ), '--uart-mode1', 'file', options.logFile,
      '--audio-enabled', 'off', '--usb-ohci', 'off', '--usb-ehci', 'off', '--usb-xhci', 'off',
    ],
    ['storagectl', gatewayVmName, '--name', VBOX_DVD_CONTROLLER_NAME, '--add', 'ide'],
    attachDvdArgs(gatewayVmName, GATEWAY_IDE_ALPINE_SLOT, options.alpineIso),
    attachDvdArgs(gatewayVmName, GATEWAY_IDE_BASE_SLOT, options.baseIso),
  ];
}

/** ISO настроек профиля (с паролем прокси) — в отдельный слот; убирается сразу после сигнала готовности. */
export function attachGatewaySeedArgs(gatewayVmName: string, seedIso: string): string[] {
  assertIsoPathArg('ISO настроек шлюза', seedIso);
  return attachDvdArgs(checkedVmName(gatewayVmName), GATEWAY_IDE_SEED_SLOT, seedIso);
}

/** Извлечь ISO настроек; force — для случая, когда гость держит привод занятым. */
export function detachGatewaySeedArgs(gatewayVmName: string, force: boolean): string[] {
  const args = attachDvdArgs(checkedVmName(gatewayVmName), GATEWAY_IDE_SEED_SLOT, 'emptydrive');
  return force ? [...args, '--forceunmount'] : args;
}

/** Убрать ISO из реестра VirtualBox (сам файл удаляет хост). */
export function closeDvdMediumArgs(isoPath: string): string[] {
  assertIsoPathArg('ISO', isoPath);
  return ['closemedium', 'dvd', isoPath];
}

/** Настройка ВМ профиля: ресурсы, единственная сеть (внутренняя до шлюза), отпечатки. */
export function buildProfileVmCommands(options: ProfileVmOptions): string[][] {
  assertValidProfileId(options.id);
  assertPositiveInt('память (МБ)', options.memoryMb);
  assertPositiveInt('ядра', options.cpus);
  const { vmName } = profilePaths('.', options.id);
  assertSafeValue('MAC', options.fingerprint.mac);
  return [
    modifyVmArgs(options),
    ...extraDataCommands(vmName, options.fingerprint),
    // Планшет вместо PS/2-мыши, видеорежим как у настоящего ПК, окно без следов VirtualBox (заголовок уточняется при запуске).
    ...profileHardwareCommands(vmName, options.fingerprint),
    ...profileWindowCommands(vmName),
  ];
}

export interface UnattendedInstallOptions {
  isoPath: string;
  user: string;
  /** Файл с паролем: пароль не попадает в аргументы процесса. */
  passwordFile: string;
  /** ll_CC, как требует VirtualBox (en_US). */
  locale: string;
  country: string;
  timeZone: string;
  hostname: string;
  postInstallTemplate: string;
  imageIndex?: number;
}

const LOCALE_UNDERSCORE = /^[a-z]{2,3}_[A-Z]{2}$/;
const COUNTRY_CODE = /^[A-Z]{2}$/;
const TIME_ZONE_NAME = /^[A-Za-z][A-Za-z0-9_/+-]{0,63}$/;
const HOSTNAME_FQDN = /^[a-z0-9][a-z0-9.-]{0,252}$/i;
const ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,19}$/;

export function unattendedDetectArgs(isoPath: string): string[] {
  assertIsoPathArg('ISO Windows', isoPath);
  return ['unattended', 'detect', `--iso=${isoPath}`, '--machine-readable'];
}

/**
 * Установка Windows без участия человека. Guest Additions не ставим (главный признак ВМ); значения идут одним аргументом с «=».
 * ВМ не запускается: хост сначала подключает диск с программами и только потом стартует её.
 */
export function unattendedInstallArgs(vmName: string, options: UnattendedInstallOptions): string[] {
  assertIsoPathArg('ISO Windows', options.isoPath);
  assertSafeValue('файл пароля', options.passwordFile);
  assertSafeValue('шаблон post-install', options.postInstallTemplate);
  if (!ACCOUNT_NAME.test(options.user)) throw new ProfileError('bad-value', 'Недопустимое имя пользователя Windows.');
  if (!LOCALE_UNDERSCORE.test(options.locale)) throw new ProfileError('bad-value', 'Недопустимый язык установки.');
  if (!COUNTRY_CODE.test(options.country)) throw new ProfileError('bad-value', 'Недопустимая страна установки.');
  if (!TIME_ZONE_NAME.test(options.timeZone)) throw new ProfileError('bad-value', 'Недопустимый часовой пояс установки.');
  if (!HOSTNAME_FQDN.test(options.hostname)) throw new ProfileError('bad-value', 'Недопустимое имя компьютера установки.');
  const args = [
    'unattended', 'install', checkedVmName(vmName),
    `--iso=${options.isoPath}`,
    `--user=${options.user}`,
    `--full-user-name=${options.user}`,
    `--user-password-file=${options.passwordFile}`,
    `--locale=${options.locale}`,
    `--country=${options.country}`,
    `--time-zone=${options.timeZone}`,
    `--hostname=${options.hostname}`,
    '--no-install-additions',
    `--post-install-template=${options.postInstallTemplate}`,
  ];
  if (options.imageIndex !== undefined) {
    assertPositiveInt('номер образа Windows', options.imageIndex);
    args.push(`--image-index=${options.imageIndex}`);
  }
  return args;
}

/** DVD-привод ВМ (контроллер и слот берутся из showvminfo); medium — путь к ISO, «emptydrive» (пустой привод) или «none» (убрать привод совсем). */
export function dvdMediumArgs(vmName: string, slot: { controller: string; port: number; device: number }, medium: string): string[] {
  assertSafeVmReference('контроллер', slot.controller);
  if (!Number.isInteger(slot.port) || slot.port < 0 || !Number.isInteger(slot.device) || slot.device < 0) {
    throw new ProfileError('bad-value', 'Недопустимый слот привода.');
  }
  if (medium !== 'emptydrive' && medium !== 'none') assertIsoPathArg('ISO', medium);
  return ['storageattach', checkedVmName(vmName), '--storagectl', slot.controller, '--port', String(slot.port), '--device', String(slot.device), '--type', 'dvddrive', '--medium', medium];
}

export const disableSerialPortArgs = (vmName: string): string[] => ['modifyvm', checkedVmName(vmName), '--uart1', 'off'];

/** Импорт готового Windows как шаблона: имя и папка задаём мы (из файла берётся только содержимое). */
export function importTemplateArgs(ovaPath: string, baseFolder: string): string[] {
  assertOvaPathArg('образ Windows', ovaPath);
  assertSafeValue('папка ВМ', baseFolder);
  return ['import', ovaPath, '--vsys', '0', '--vmname', TEMPLATE_VM_NAME, '--basefolder', baseFolder];
}

/** Настройки, которые в .ova не сохраняются, а клонам нужны (как у шаблона, собранного из ISO). */
export const importedImageSettingsArgs = (vmName: string): string[] => ['modifyvm', checkedVmName(vmName), '--paravirt-provider', 'none', '--rtc-use-utc', 'on'];
export const importedTemplateSettingsArgs = (): string[] => importedImageSettingsArgs(TEMPLATE_VM_NAME);
