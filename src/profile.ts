import { PROFILE_NAME_MAX_LENGTH } from './constants.ts';
import { ProfileError } from './errors.ts';
import type { Fingerprint } from './fingerprint.ts';
import type { ProxyConfig } from './proxy.ts';

export interface Profile {
  id: string;
  /** Имя для людей. В пути и в команды не попадает. */
  name: string;
  proxy: ProxyConfig;
  /** Прокси умеет UDP (только SOCKS5); не указано — нет. */
  proxyUdp?: boolean;
  /** Страна выходного IP прокси (ISO, «DE») и пояс («Europe/Berlin») — из проверки прокси; по ним Windows профиля настраивается при первом запуске. */
  country?: string;
  timezone?: string;
  /** Папка ВМ профиля на выбранном диске (`D:\\Workbay\\vms`); нет — старый профиль, ВМ в папке данных. */
  vmsFolder?: string;
  /** Образ (шаблон ВМ), из которого сделан профиль; у старых профилей — `workbay-template`. */
  imageId: string;
  /** Раскладки клавиатуры Windows (id из keyboard-layouts); нет — английская и русская. */
  keyboardLayouts?: string[];
  fingerprint: Fingerprint;
  memoryMb: number;
  cpus: number;
  createdAt: string;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const TIMEZONE_PATTERN = /^[A-Za-z0-9_+/-]{1,64}$/;

export interface ProfileGeo {
  country?: string;
  timezone?: string;
}

/** Страна и пояс сохраняются только в проверенном виде; неподходящее значение отбрасывается (профиль получит нейтральные настройки). */
export function pickGeo(raw: ProfileGeo): ProfileGeo {
  return {
    ...(typeof raw.country === 'string' && COUNTRY_PATTERN.test(raw.country) ? { country: raw.country } : {}),
    ...(typeof raw.timezone === 'string' && TIMEZONE_PATTERN.test(raw.timezone) ? { timezone: raw.timezone } : {}),
  };
}

export function assertPositiveInt(label: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ProfileError('bad-value', `Значение «${label}» должно быть целым числом больше нуля.`);
  }
}

/** Имя — любое, но без управляющих символов и не пустое. */
export function normalizeProfileName(raw: string): string {
  const name = typeof raw === 'string' ? raw.replace(CONTROL_CHARS, ' ').trim() : '';
  if (!name) throw new ProfileError('bad-name', 'Укажите имя профиля.');
  if (name.length > PROFILE_NAME_MAX_LENGTH) {
    throw new ProfileError('bad-name', `Имя профиля слишком длинное: не больше ${PROFILE_NAME_MAX_LENGTH} знаков.`);
  }
  return name;
}
