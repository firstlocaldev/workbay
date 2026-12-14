import os from 'node:os';
import { statfs } from 'node:fs/promises';
import {
  HOST_CPUS_PER_PROFILE_CPU,
  HOST_RESERVE_CPUS,
  HOST_RESERVE_MEMORY_MB,
  MEMORY_WARN_SHARE,
  PROFILE_MEMORY_SLIDER_STEP_MB,
  MAX_PROFILE_MEMORY_SHARE,
  MB_PER_GB,
  MEMORY_STEP_MB,
  MIN_FREE_DISK_GB,
  MIN_HOST_MEMORY_MB,
  MIN_PROFILE_CPUS,
  MIN_PROFILE_MEMORY_MB,
  TEMPLATE_BUILD_MAX_CPUS,
  TEMPLATE_BUILD_MAX_MEMORY_MB,
  TEMPLATE_BUILD_RESERVE_CPUS,
  TEMPLATE_CPUS,
  TEMPLATE_MEMORY_MB,
} from './constants.ts';
import { ProfileError } from './errors.ts';

export interface HostInfo {
  memoryMb: number;
  freeDiskGb: number;
  cpus: number;
}

export interface ProfileResources {
  memoryMb: number;
  cpus: number;
}

/** Память и ядра профиля: не больше 25% памяти хоста, но не меньше 4 ГБ. Человеку вопросов не задаём. */
export function pickProfileResources(host: HostInfo): ProfileResources {
  assertHostInfo(host);
  if (host.memoryMb < MIN_HOST_MEMORY_MB) {
    throw new ProfileError('low-memory', `Мало оперативной памяти: нужно не меньше ${MIN_HOST_MEMORY_MB / MB_PER_GB} ГБ.`);
  }
  if (host.freeDiskGb < MIN_FREE_DISK_GB) {
    throw new ProfileError('low-disk', `Мало места на диске: нужно не меньше ${MIN_FREE_DISK_GB} ГБ свободно, сейчас ${Math.floor(host.freeDiskGb)} ГБ.`);
  }
  const share = Math.floor((host.memoryMb * MAX_PROFILE_MEMORY_SHARE) / MEMORY_STEP_MB) * MEMORY_STEP_MB;
  return {
    memoryMb: Math.max(MIN_PROFILE_MEMORY_MB, share),
    cpus: Math.max(MIN_PROFILE_CPUS, Math.floor(host.cpus / HOST_CPUS_PER_PROFILE_CPU)),
  };
}

/**
 * Ресурсы ВМ на время сборки шаблона: ядра = логические − 2 (от 2 до 8), память = половина свободной (от 4 ГБ до 8 ГБ).
 * Слабый ПК получает прежние минимум (2 ядра, 4 ГБ). Значения из системы: нечисло или отрицательное — минимум.
 */
export function pickTemplateBuildResources(hostCpus: number, freeMemoryMb: number): ProfileResources {
  const cpus = Number.isFinite(hostCpus) ? Math.floor(hostCpus) - TEMPLATE_BUILD_RESERVE_CPUS : 0;
  const half = Number.isFinite(freeMemoryMb) && freeMemoryMb > 0 ? Math.floor(freeMemoryMb / 2 / MEMORY_STEP_MB) * MEMORY_STEP_MB : 0;
  return {
    cpus: Math.min(TEMPLATE_BUILD_MAX_CPUS, Math.max(TEMPLATE_CPUS, cpus)),
    memoryMb: Math.min(TEMPLATE_BUILD_MAX_MEMORY_MB, Math.max(TEMPLATE_MEMORY_MB, half)),
  };
}

/** Читает данные настоящего хоста; диск — тот, где лежат профили. */
export async function detectHost(profilesRoot: string): Promise<HostInfo> {
  const fsStats = await statfs(profilesRoot);
  return {
    memoryMb: Math.floor(os.totalmem() / (MB_PER_GB * MB_PER_GB)),
    freeDiskGb: (fsStats.bavail * fsStats.bsize) / MB_PER_GB ** 3,
    cpus: os.availableParallelism(),
  };
}

/** Границы ползунков «Память» и «Ядра» (считает сервер, окно их только показывает). */
export interface ResourceLimits {
  memory: { minMb: number; maxMb: number; stepMb: number };
  cpus: { min: number; max: number };
}

function assertHostInfo(host: HostInfo): void {
  for (const value of [host.memoryMb, host.freeDiskGb, host.cpus]) {
    if (!Number.isFinite(value) || value < 0) {
      throw new ProfileError('bad-host-info', 'Не удалось определить память или свободное место компьютера.');
    }
  }
}

/** Память: от 4 ГБ до «память ПК − 8 ГБ», шаг 1 ГБ; ядра: от 2 до «ядра ПК − 2». Слабый ПК: максимум равен минимуму. */
export function profileLimits(host: HostInfo): ResourceLimits {
  assertHostInfo(host);
  const step = PROFILE_MEMORY_SLIDER_STEP_MB;
  const memoryMax = Math.floor((host.memoryMb - HOST_RESERVE_MEMORY_MB) / step) * step;
  return {
    memory: { minMb: MIN_PROFILE_MEMORY_MB, maxMb: Math.max(MIN_PROFILE_MEMORY_MB, memoryMax), stepMb: step },
    cpus: { min: MIN_PROFILE_CPUS, max: Math.max(MIN_PROFILE_CPUS, Math.floor(host.cpus) - HOST_RESERVE_CPUS) },
  };
}

/** Числа от окна не принимаются на веру: целые, в границах, память кратна шагу. */
export function assertResourcesWithin(limits: ResourceLimits, memoryMb: unknown, cpus: unknown): void {
  const { memory, cpus: cpuLimits } = limits;
  const gb = (mb: number) => mb / MB_PER_GB;
  if (typeof memoryMb !== 'number' || !Number.isSafeInteger(memoryMb) || memoryMb < memory.minMb || memoryMb > memory.maxMb || memoryMb % memory.stepMb !== 0) {
    throw new ProfileError('bad-resources', `Память профиля — от ${gb(memory.minMb)} до ${gb(memory.maxMb)} ГБ, целыми гигабайтами.`);
  }
  if (typeof cpus !== 'number' || !Number.isSafeInteger(cpus) || cpus < cpuLimits.min || cpus > cpuLimits.max) {
    throw new ProfileError('bad-resources', `Ядер у профиля — от ${cpuLimits.min} до ${cpuLimits.max}.`);
  }
}

export interface MemoryUsage {
  /** Сколько памяти можно отдать профилям: память ПК минус запас хосту. */
  budgetMb: number;
  runningMb: number;
  /** Запущенные профили подходят к пределу. */
  warning: boolean;
}

export function memoryUsage(host: HostInfo, runningMb: number): MemoryUsage {
  const budgetMb = Math.max(0, host.memoryMb - HOST_RESERVE_MEMORY_MB);
  return { budgetMb, runningMb, warning: runningMb > 0 && runningMb >= budgetMb * MEMORY_WARN_SHARE };
}
