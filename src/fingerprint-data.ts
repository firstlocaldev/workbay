/**
 * Справочники для генератора отпечатков.
 *
 * Шаблоны серийников: `#` — цифра, `@` — буква A-Z, `*` — буква или цифра,
 * `~` — символ сервисного тега Dell (цифры и согласные), остальное — как есть.
 * Наборы собраны вручную по типичным данным серийных ПК; перед выкаткой стоит
 * сверить их с реальными дампами DMI.
 */

export interface HardwareSet {
  id: string;
  system: { vendor: string; product: string; version: string; family: string; sku: string; serialTemplate: string };
  board: { vendor: string; product: string; version: string; serialTemplate: string };
  bios: { vendor: string; version: string; releaseDate: string; releaseMajor: number; releaseMinor: number };
}

export const HARDWARE_SETS: readonly HardwareSet[] = [
  {
    id: 'dell-optiplex-7090',
    system: { vendor: 'Dell Inc.', product: 'OptiPlex 7090', version: '', family: 'OptiPlex', sku: '0A5C', serialTemplate: '~~~~~~~' },
    board: { vendor: 'Dell Inc.', product: '0H3F7J', version: 'A00', serialTemplate: '/~~~~~~~/CN#############/' },
    bios: { vendor: 'Dell Inc.', version: '1.12.0', releaseDate: '03/15/2022', releaseMajor: 1, releaseMinor: 12 },
  },
  {
    id: 'dell-inspiron-3891',
    system: { vendor: 'Dell Inc.', product: 'Inspiron 3891', version: '', family: 'Inspiron', sku: '0A8D', serialTemplate: '~~~~~~~' },
    board: { vendor: 'Dell Inc.', product: '0V1Y9M', version: 'A00', serialTemplate: '/~~~~~~~/CN#############/' },
    bios: { vendor: 'Dell Inc.', version: '1.9.0', releaseDate: '08/24/2022', releaseMajor: 1, releaseMinor: 9 },
  },
  {
    id: 'hp-prodesk-400-g7',
    system: { vendor: 'HP', product: 'HP ProDesk 400 G7 Microtower PC', version: '', family: '103C_53307F HP ProDesk', sku: '8VR58EA#ACB', serialTemplate: 'CZC#######' },
    board: { vendor: 'HP', product: '8715', version: 'KBC Version 06.2E.00', serialTemplate: 'PBSHM0A######' },
    bios: { vendor: 'HP', version: 'S09 Ver. 02.10.00', releaseDate: '11/10/2022', releaseMajor: 2, releaseMinor: 10 },
  },
  {
    id: 'hp-pavilion-tp01',
    system: { vendor: 'HP', product: 'HP Pavilion Desktop TP01-2xxx', version: '', family: '103C_5335KV HP Pavilion', sku: '2Z0R7EA#ACB', serialTemplate: 'CZC#######' },
    board: { vendor: 'HP', product: '8767', version: 'KBC Version 41.1E.00', serialTemplate: 'PBTKM0A######' },
    bios: { vendor: 'AMI', version: 'F.23', releaseDate: '07/18/2022', releaseMajor: 5, releaseMinor: 17 },
  },
  {
    id: 'lenovo-thinkcentre-m70s',
    system: { vendor: 'LENOVO', product: '11DB0049RU', version: 'ThinkCentre M70s', family: 'ThinkCentre M70s', sku: 'LENOVO_MT_11DB_BU_Think_FM_ThinkCentre M70s', serialTemplate: 'PF@#@@##' },
    board: { vendor: 'LENOVO', product: '3138', version: 'SDK0J40697 WIN', serialTemplate: 'L1HF#######' },
    bios: { vendor: 'LENOVO', version: 'M3CKT22A', releaseDate: '09/09/2021', releaseMajor: 1, releaseMinor: 22 },
  },
  {
    id: 'lenovo-ideacentre-3',
    system: { vendor: 'LENOVO', product: '90N6003LRU', version: 'IdeaCentre 3 07ADA05', family: 'IdeaCentre 3 07ADA05', sku: 'LENOVO_MT_90N6_BU_idea_FM_IdeaCentre 3 07ADA05', serialTemplate: 'MJ@#@@##' },
    board: { vendor: 'LENOVO', product: 'LNVNB161216', version: 'SDK0Q40100 WIN', serialTemplate: 'PF#@#@#@' },
    bios: { vendor: 'LENOVO', version: 'O4XKT21A', releaseDate: '03/01/2021', releaseMajor: 1, releaseMinor: 21 },
  },
  {
    id: 'asus-prime-b450',
    system: { vendor: 'ASUS', product: 'System Product Name', version: 'System Version', family: 'ASUS MB', sku: 'SKU', serialTemplate: '*#@@@#@*###@#' },
    board: { vendor: 'ASUSTeK COMPUTER INC.', product: 'PRIME B450M-K II', version: 'Rev X.0x', serialTemplate: '2#@@@#@#####' },
    bios: { vendor: 'American Megatrends Inc.', version: '1804', releaseDate: '12/08/2022', releaseMajor: 5, releaseMinor: 17 },
  },
  {
    id: 'asus-vivo-aio-v241',
    system: { vendor: 'ASUSTeK COMPUTER INC.', product: 'V241EAK', version: '1.0', family: 'Vivo AiO', sku: '', serialTemplate: '@#@@##@#####' },
    board: { vendor: 'ASUSTeK COMPUTER INC.', product: 'V241EAK', version: 'Rev 1.xx', serialTemplate: 'BSN#@##@#####@#' },
    bios: { vendor: 'American Megatrends International, LLC.', version: 'V241EAK.311', releaseDate: '10/20/2021', releaseMajor: 5, releaseMinor: 19 },
  },
  {
    id: 'msi-b550-a-pro',
    system: { vendor: 'Micro-Star International Co., Ltd.', product: 'MS-7C56', version: '1.0', family: 'To be filled by O.E.M.', sku: 'To be filled by O.E.M.', serialTemplate: '07C56#########' },
    board: { vendor: 'Micro-Star International Co., Ltd.', product: 'B550-A PRO (MS-7C56)', version: '1.0', serialTemplate: 'K#########' },
    bios: { vendor: 'American Megatrends International, LLC.', version: 'A.A0', releaseDate: '09/14/2022', releaseMajor: 5, releaseMinor: 17 },
  },
  {
    id: 'msi-pro-dp21',
    system: { vendor: 'Micro-Star International Co., Ltd.', product: 'MS-B0A4', version: '1.0', family: 'PRO DP21 11M', sku: 'To be filled by O.E.M.', serialTemplate: '07B0A4#########' },
    board: { vendor: 'Micro-Star International Co., Ltd.', product: 'PRO DP21 11M (MS-B0A4)', version: '1.0', serialTemplate: 'BSN#@##@#####@#' },
    bios: { vendor: 'American Megatrends International, LLC.', version: 'E B0A4IMS.103', releaseDate: '06/22/2022', releaseMajor: 5, releaseMinor: 24 },
  },
  {
    id: 'acer-aspire-tc-895',
    system: { vendor: 'Acer', product: 'Aspire TC-895', version: 'V:1.0', family: 'Aspire', sku: 'Aspire TC-895_1234_1.0', serialTemplate: 'DTBE#EC00######@@####' },
    board: { vendor: 'Acer', product: 'Aspire TC-895', version: 'V:1.0', serialTemplate: 'DBBE#11001######' },
    bios: { vendor: 'Insyde Corp.', version: 'R01-A0', releaseDate: '12/01/2020', releaseMajor: 1, releaseMinor: 0 },
  },
  {
    id: 'gigabyte-b550m-ds3h',
    system: { vendor: 'Gigabyte Technology Co., Ltd.', product: 'B550M DS3H', version: 'Default string', family: 'B550 MB', sku: '', serialTemplate: '@@#########' },
    board: { vendor: 'Gigabyte Technology Co., Ltd.', product: 'B550M DS3H', version: 'x.x', serialTemplate: 'SN2###0######' },
    bios: { vendor: 'American Megatrends International, LLC.', version: 'F15d', releaseDate: '08/19/2022', releaseMajor: 5, releaseMinor: 17 },
  },
];

export interface DiskModel {
  model: string;
  firmware: string;
  serialTemplate: string;
}

export const DISK_MODELS: readonly DiskModel[] = [
  { model: 'Samsung SSD 970 EVO Plus 500GB', firmware: '2B2QEXM7', serialTemplate: 'S4EVNX0M######A' },
  { model: 'Samsung SSD 860 EVO 500GB', firmware: 'RVT04B6Q', serialTemplate: 'S3Z2NB0K######A' },
  { model: 'WDC WDS500G2B0A-00SM50', firmware: '415020WD', serialTemplate: '2##########@' },
  { model: 'WDC WD10EZEX-08WN4A0', firmware: '02.01A02', serialTemplate: 'WD-WCC6Y#@@@###' },
  { model: 'KINGSTON SA400S37480G', firmware: 'SBFK71E0', serialTemplate: '50026B7783######' },
  { model: 'CT500MX500SSD1', firmware: 'M3CR033', serialTemplate: '21##E3******' },
  { model: 'Samsung SSD 980 PRO 1TB', firmware: '5B2QGXA7', serialTemplate: 'S5GXNX0R######K' },
  { model: 'ST1000DM010-2EP102', firmware: 'CC43', serialTemplate: 'Z9A*****' },
];

/** Реальные OUI производителей сетевых карт (не 08:00:27 VirtualBox). Первый байт чётный: одиночный, заводской. */
export const NIC_OUIS: readonly string[] = [
  '3C970E', // Intel
  '001B21', // Intel
  '00E04C', // Realtek
  '180373', // Dell
  '3CD92B', // HP
  '4CCC6A', // Micro-Star
  '1C697A', // Gigabyte
];

export const USER_NAMES: readonly string[] = [
  'Alex', 'Dmitry', 'Ivan', 'Sergey', 'Maria', 'Olga', 'Andrey', 'Nikita', 'Elena', 'Pavel',
  'John', 'Mike', 'David', 'Anna', 'Kate', 'Tom', 'Max', 'Artem', 'Denis', 'Irina',
];

/**
 * Заголовки таблиц ACPI настоящих ПК по производителю (по умолчанию VirtualBox отдаёт «VBOX»).
 * oemId — ровно 6 знаков (добиваются пробелами), creatorId и oemTabId — 4 знака; ключ — начало названия производителя DMI.
 */
export interface AcpiOem {
  oemId: string;
  creatorId: string;
  oemTabId: string;
}

const AMI_ACPI: AcpiOem = { oemId: 'ALASKA', creatorId: 'AMI ', oemTabId: 'AMI ' };

const ACPI_OEM_BY_VENDOR: ReadonlyArray<readonly [string, AcpiOem]> = [
  ['dell', { oemId: 'DELL', creatorId: 'ASL ', oemTabId: 'CBX3' }],
  ['hp', { oemId: 'HPQOEM', creatorId: 'ASL ', oemTabId: 'SLIC' }],
  ['lenovo', { oemId: 'LENOVO', creatorId: 'ACPI', oemTabId: 'TC-M' }],
  ['acer', { oemId: 'ACRSYS', creatorId: 'ACRS', oemTabId: 'ACRP' }],
];

/** Заголовок ACPI под производителя набора железа; плата на AMI (ASUS, MSI, Gigabyte и др.) — стандартный AMI. */
export function acpiOemFor(systemVendor: string): AcpiOem {
  const vendor = systemVendor.trim().toLowerCase();
  const found = ACPI_OEM_BY_VENDOR.find(([prefix]) => vendor === prefix || vendor.startsWith(`${prefix} `) || vendor.startsWith(`${prefix}.`));
  return found ? found[1] : AMI_ACPI;
}

/** CD/DVD-привод, который видит Windows на время первого запуска (потом привод убирается совсем). */
export const OPTICAL_DRIVE = { vendorId: 'HL-DT-ST', productId: 'DVDRAM GH24NSD1', revision: 'LY00' } as const;

/** Разрешение экрана Windows профиля. Все — 16:9: картинка масштабируется под окно без искажений. */
export interface ScreenMode {
  width: number;
  height: number;
}

/** Обычное разрешение, если в отпечатке его нет (профили, созданные раньше). */
export const DEFAULT_SCREEN: ScreenMode = { width: 1920, height: 1080 };

/** Частые разрешения настоящих ПК; вес — как часто встречается (1920×1080 — большинство). */
export const SCREEN_MODES: ReadonlyArray<ScreenMode & { weight: number }> = [
  { width: 1920, height: 1080, weight: 6 },
  { width: 1366, height: 768, weight: 2 },
  { width: 1536, height: 864, weight: 2 },
  { width: 2560, height: 1440, weight: 1 },
];
