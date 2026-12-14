import { execFile } from 'node:child_process';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { IMAGE_PATH_MAX_LENGTH, TEMPLATE_IMPORT_DIR_NAME, TEMPLATE_IMPORT_MIN_BYTES, TEMPLATE_VM_NAME } from './constants.ts';
import { ProfileError } from './errors.ts';
import { systemTarPath } from './iso.ts';
import type { VBoxOrchestrator } from './vbox.ts';

/** Распаковка zip. По умолчанию — системный tar Windows (bsdtar читает zip). */
export interface ArchiveTool {
  list(archive: string): Promise<string[]>;
  extractAll(archive: string, destination: string): Promise<void>;
}

export interface TemplateImporterDeps {
  vbox: Pick<VBoxOrchestrator, 'listVmNames' | 'importTemplateVm' | 'finalizeTemplate' | 'deleteTemplateVm'>;
  /** Папка данных (WORKBAY_HOME): временная распаковка лежит в ней. */
  home: string;
  vmsFolder: string;
  progress?: (line: string) => void;
  archive?: ArchiveTool;
  /** Минимальный размер файла (проверка «скачан целиком»); в тестах уменьшается. */
  minBytes?: number;
}

const TAR_TIMEOUT_MS = 60 * 60_000;
const TAR_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 200;

function runTar(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(systemTarPath(), args, { shell: false, windowsHide: true, timeout: TAR_TIMEOUT_MS, maxBuffer: TAR_MAX_OUTPUT_BYTES }, (error, stdout) => {
      if (error) reject(new ProfileError('unzip-failed', 'Не удалось прочитать или распаковать zip-файл. Проверьте, что он скачан целиком, и что на диске хватает места.'));
      else resolve(stdout);
    });
  });
}

export const systemArchiveTool: ArchiveTool = {
  async list(archive) {
    return (await runTar(['-tf', archive])).split(/\r?\n/).filter((line) => line !== '');
  },
  async extractAll(archive, destination) {
    // -P не передаётся: tar сам не выходит из папки назначения; имена до распаковки проверяет TemplateImporter.
    await runTar(['-xf', archive, '-C', destination]);
  },
};

/** Путь к .ova/.zip от человека — до того как он уйдёт дальше: не опция, не сетевой, существующий обычный файл разумного размера. */
export async function checkedReadyImage(raw: string, minBytes = TEMPLATE_IMPORT_MIN_BYTES): Promise<{ file: string; kind: 'ova' | 'zip' }> {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed === '' || trimmed.length > IMAGE_PATH_MAX_LENGTH || trimmed.startsWith('-') || /[\u0000-\u001f]/.test(trimmed)) {
    throw new ProfileError('bad-image', 'Укажите путь к файлу готового Windows: .zip или .ova.');
  }
  // Сетевые пути не принимаем: при обращении к ним Windows отправляет в сеть данные для входа.
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) throw new ProfileError('bad-image', 'Сетевые пути не поддерживаются: скопируйте файл на этот компьютер.');
  const ext = /\.(ova|zip)$/i.exec(trimmed)?.[1]?.toLowerCase();
  if (!ext) throw new ProfileError('bad-image', 'Нужен файл готового Windows с расширением .zip или .ova.');
  const full = path.resolve(trimmed);
  let info;
  try {
    info = await stat(full);
  } catch {
    throw new ProfileError('bad-image', 'Файл не найден. Проверьте путь.');
  }
  if (!info.isFile()) throw new ProfileError('bad-image', 'Указанный путь — не файл.');
  if (info.size < minBytes) throw new ProfileError('bad-image', 'Файл слишком мал для готового Windows. Скачайте его целиком.');
  return { file: full, kind: ext as 'ova' | 'zip' };
}

/** Имена внутри архива: только вложенные относительные пути (без «..», абсолютных путей и дисков). */
export function assertSafeArchiveNames(names: readonly string[]): void {
  if (names.length === 0 || names.length > MAX_ARCHIVE_ENTRIES) throw new ProfileError('bad-archive', 'В zip-файле неожиданное содержимое. Нужен архив с одним файлом .ova.');
  for (const name of names) {
    const parts = name.split(/[\\/]/);
    if (path.win32.isAbsolute(name) || /^[a-zA-Z]:/.test(name) || /[\u0000-\u001f]/.test(name) || parts.includes('..')) {
      throw new ProfileError('bad-archive', 'В zip-файле небезопасные пути. Распаковка отменена.');
    }
  }
}

/**
 * «Готовый Windows»: шаблон берётся из готового образа (.ova или .zip с одним .ova) через VBoxManage import,
 * затем так же, как у собранного шаблона: пустые приводы, снимок «base». Образ и временные файлы нигде не запоминаются.
 */
export class TemplateImporter {
  private readonly deps: TemplateImporterDeps;

  constructor(deps: TemplateImporterDeps) {
    this.deps = deps;
  }

  async import(rawPath: string): Promise<void> {
    const { file, kind } = await checkedReadyImage(rawPath, this.deps.minBytes);
    if ((await this.deps.vbox.listVmNames()).includes(TEMPLATE_VM_NAME)) {
      throw new ProfileError('template-exists', 'Шаблон Windows уже есть. Чтобы импортировать заново, сначала удалите виртуальную машину «workbay-template» в VirtualBox.');
    }
    const say = this.deps.progress ?? (() => undefined);
    const workDir = path.join(path.resolve(this.deps.home), TEMPLATE_IMPORT_DIR_NAME);
    try {
      let ova = file;
      if (kind === 'zip') {
        say('Распаковываю zip (несколько минут, нужно место на диске)…');
        ova = await this.unpack(file, workDir);
      }
      say('Импортирую Windows в VirtualBox (10–30 минут)…');
      await this.deps.vbox.importTemplateVm(ova, this.deps.vmsFolder);
      // Импортируется ровно то, что пришло в файле: убедимся, что ВМ с нужным именем появилась.
      if (!(await this.deps.vbox.listVmNames()).includes(TEMPLATE_VM_NAME)) {
        throw new ProfileError('import-failed', 'VirtualBox не создал шаблон из этого файла. Проверьте, что это готовый Windows для Workbay.');
      }
      await this.deps.vbox.finalizeTemplate();
    } catch (error) {
      // Недоделанный шаблон не оставляем: иначе создание профиля приняло бы его за готовый.
      if ((await this.deps.vbox.listVmNames().catch((): string[] => [])).includes(TEMPLATE_VM_NAME)) await this.deps.vbox.deleteTemplateVm().catch(() => undefined);
      throw error;
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
    say('Готовый Windows импортирован как шаблон.');
  }

  /** Распаковывает во временную папку и возвращает единственный .ova из архива. */
  private async unpack(zip: string, workDir: string): Promise<string> {
    const archive = this.deps.archive ?? systemArchiveTool;
    const names = await archive.list(zip);
    assertSafeArchiveNames(names);
    if (names.filter((name) => /\.ova$/i.test(name)).length !== 1) {
      throw new ProfileError('bad-archive', 'В zip-файле должен быть ровно один файл .ova.');
    }
    await rm(workDir, { recursive: true, force: true });
    await mkdir(workDir, { recursive: true });
    await archive.extractAll(zip, workDir);
    const found = await findOva(workDir);
    if (!found) throw new ProfileError('bad-archive', 'После распаковки файл .ova не найден.');
    return found;
  }
}

async function findOva(dir: string): Promise<string | undefined> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && /\.ova$/i.test(entry.name)) return full;
    if (entry.isDirectory()) {
      const nested = await findOva(full);
      if (nested) return nested;
    }
  }
  return undefined;
}
