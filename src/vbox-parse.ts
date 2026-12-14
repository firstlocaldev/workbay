/** Разбор текстового вывода VBoxManage. Формат сверить на живом VirtualBox (см. тетрадь задачи). */

const VM_LIST_LINE = /^"((?:[^"\\]|\\.)*)"\s+\{[0-9a-f-]+\}\s*$/i;
const STORAGE_SLOT_KEY = /^(.+)-(\d+)-(\d+)$/;
const STORAGE_EXTRA_SUFFIXES = ['-ImageUUID', '-tempeject', '-IsEjected', '-hot-pluggable', '-nonrotational', '-discard', '-passthrough'];

/** Привод оптических дисков: контроллер, порт, устройство и что вставлено (путь к ISO или «emptydrive»). */
export interface DvdSlot {
  controller: string;
  port: number;
  device: number;
  medium: string;
}

function unquote(text: string): string {
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
}

/** `showvminfo --machinereadable`: строки `ключ="значение"` или `ключ=значение` (ключи с пробелами тоже в кавычках). */
export function parseMachineReadable(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    values.set(unquote(line.slice(0, separator)), unquote(line.slice(separator + 1)));
  }
  return values;
}

/** `list vms` / `list runningvms`: строки `"имя" {uuid}`; возвращает имена. */
export function parseVmList(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = VM_LIST_LINE.exec(line.trim());
    if (match) names.push(match[1]!.replace(/\\(.)/g, '$1'));
  }
  return names;
}

/**
 * Приводы DVD из настроек ВМ: ключи вида «<контроллер>-<порт>-<устройство>» со значением «emptydrive» или путём к .iso/.viso (виртуальный ISO, который VirtualBox собирает для автоустановки).
 * Диски (.vdi и т.п.) и служебные ключи (-ImageUUID …) пропускаются.
 */
export function parseDvdSlots(settings: ReadonlyMap<string, string>): DvdSlot[] {
  const controllers = new Set<string>();
  for (const [key, value] of settings) if (/^storagecontrollername\d+$/.test(key)) controllers.add(value);
  const slots: DvdSlot[] = [];
  for (const [key, value] of settings) {
    const match = STORAGE_SLOT_KEY.exec(key);
    if (!match) continue;
    const controller = match[1]!;
    if (!controllers.has(controller) || STORAGE_EXTRA_SUFFIXES.some((suffix) => controller.endsWith(suffix))) continue;
    if (value !== 'emptydrive' && !/\.v?iso$/i.test(value)) continue;
    slots.push({ controller, port: Number(match[2]), device: Number(match[3]), medium: value });
  }
  return slots;
}

/** Первый свободный порт контроллера (после самого большого занятого): для дополнительного привода. showvminfo перечисляет и пустые порты (значение «none») — они не считаются занятыми. */
export function nextFreePort(settings: ReadonlyMap<string, string>, controller: string): number {
  let next = 0;
  for (const key of settings.keys()) {
    const match = STORAGE_SLOT_KEY.exec(key);
    if (match && match[1] === controller && settings.get(key) !== 'none') next = Math.max(next, Number(match[2]) + 1);
  }
  return next;
}

/** Результат `unattended detect --machine-readable`: ключи и значения как есть; поля, которые мы используем, достаём отдельно. */
export interface DetectedWindows {
  osTypeId: string;
  version: string;
  /** Язык носителя, например «en-US». */
  language: string;
  /** Номер образа «Windows 10 Pro», если ISO содержит несколько редакций и они опознаны. */
  proImageIndex: number | undefined;
  installSupported: boolean;
}

const EXCLUDED_EDITIONS = /education|workstation|\bN\b|single language|enterprise|home|образоват|рабочих станций|домашн|одного языка/i;

export function parseUnattendedDetect(text: string): DetectedWindows {
  const settings = parseMachineReadable(text);
  const names = new Map<number, string>();
  for (const [key, value] of settings) {
    // Живой VirtualBox 7.2: ImageIndex<N>="Windows 10 Pro (10.0.19041.2965 / x64 / ru-RU)"; запасной вариант — ImageName<N>.
    const match = /^Image(?:Index|Name)(\d+)$/i.exec(key);
    if (match) names.set(Number(match[1]), value);
  }
  let proImageIndex: number | undefined;
  for (const [index, name] of names) {
    if (/\bpro\b/i.test(name) && !EXCLUDED_EDITIONS.test(name)) {
      proImageIndex = index;
      break;
    }
  }
  return {
    osTypeId: settings.get('OSTypeId') ?? '',
    version: settings.get('OSVersion') ?? '',
    language: (settings.get('OSLanguages') ?? '').split(/[\s,]+/)[0] ?? '',
    proImageIndex,
    installSupported: (settings.get('IsInstallSupported') ?? 'true').toLowerCase() !== 'false',
  };
}
