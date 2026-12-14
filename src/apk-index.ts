import { ProfileError } from './errors.ts';

/** Запись пакета из APKINDEX Alpine (только нужные поля). */
export interface ApkPackage {
  name: string;
  version: string;
  depends: string[];
  provides: string[];
  /** Ставится автоматически, когда установлены все перечисленные (например, «*-openrc» при openrc). */
  installIf: string[];
}

const SAFE_PACKAGE_FIELD = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** Разбор текстового APKINDEX: блоки через пустую строку, строки «X:значение». */
export function parseApkIndex(text: string): Map<string, ApkPackage> {
  const packages = new Map<string, ApkPackage>();
  for (const block of text.split(/\r?\n\r?\n/)) {
    const fields = new Map<string, string>();
    for (const line of block.split(/\r?\n/)) {
      if (line.length > 2 && line[1] === ':') fields.set(line[0]!, line.slice(2));
    }
    const name = fields.get('P');
    const version = fields.get('V');
    if (!name || !version) continue;
    const list = (key: string): string[] => (fields.get(key) ?? '').split(' ').filter(Boolean);
    packages.set(name, { name, version, depends: list('D'), provides: list('p'), installIf: list('i') });
  }
  return packages;
}

/** Имя файла пакета в репозитории; поля проверяются, чтобы из индекса не пришёл путь. */
export function apkFileName(pkg: ApkPackage): string {
  if (!SAFE_PACKAGE_FIELD.test(pkg.name) || !SAFE_PACKAGE_FIELD.test(pkg.version)) {
    throw new ProfileError('bad-apk-index', 'Индекс пакетов Alpine содержит недопустимое имя пакета.');
  }
  return `${pkg.name}-${pkg.version}.apk`;
}

/** Имя зависимости без ограничения версии: «foo=1.2», «foo>1» -> «foo». */
const dependencyName = (dep: string): string => dep.replace(/[<>=~].*$/, '');

/**
 * Что apk поставит для `roots` поверх уже установленного `installed` (по именам):
 * зависимости (в том числе «so:…», «cmd:…», «/bin/sh» через provides) и пакеты install_if.
 * Возвращает только недостающие пакеты — их файлы и надо положить в репозиторий.
 * `preferred` — кого брать из нескольких поставщиков одной зависимости (по умолчанию — установленные).
 */
export function resolveApkClosure(
  index: Map<string, ApkPackage>,
  roots: readonly string[],
  installed: ReadonlySet<string>,
  preferred: ReadonlySet<string> = installed,
): ApkPackage[] {
  const providers = new Map<string, string[]>();
  for (const pkg of index.values()) {
    for (const provided of pkg.provides) {
      const key = dependencyName(provided);
      providers.set(key, [...(providers.get(key) ?? []), pkg.name]);
    }
  }
  // Из нескольких поставщиков («/bin/sh»: busybox-binsh, bash-binsh) берём предпочтительный (уже стоящий).
  const resolveName = (dep: string): string => {
    const wanted = dependencyName(dep);
    if (index.has(wanted)) return wanted;
    const candidates = providers.get(wanted) ?? [];
    const name = candidates.find((n) => preferred.has(n)) ?? candidates[0];
    if (!name) throw new ProfileError('apk-missing', `В индексе Alpine нет пакета для «${wanted}».`);
    return name;
  };

  const present = new Set(installed);
  const result: ApkPackage[] = [];
  const add = (dep: string): void => {
    if (dep.startsWith('!')) return;
    const name = resolveName(dep);
    if (present.has(name)) return;
    present.add(name);
    const pkg = index.get(name)!;
    result.push(pkg);
    pkg.depends.forEach(add);
  };
  roots.forEach(add);

  // install_if (условия — среди ставящихся или уже стоящих) до неподвижной точки: новый пакет может включить ещё один.
  for (let changed = true; changed;) {
    changed = false;
    for (const pkg of index.values()) {
      if (present.has(pkg.name) || pkg.installIf.length === 0) continue;
      if (pkg.installIf.every((dep) => present.has(dependencyName(dep)) || preferred.has(dependencyName(dep)))) {
        add(pkg.name);
        changed = true;
      }
    }
  }
  return result;
}

/** Установленное в системе после `roots` (имена, вместе со всеми зависимостями). */
export function installedAfter(index: Map<string, ApkPackage>, roots: readonly string[]): Set<string> {
  return new Set(resolveApkClosure(index, roots, new Set()).map((pkg) => pkg.name));
}
