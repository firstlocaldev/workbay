import { FIRST_BOOT_DEFAULT_LOCALE, FIRST_BOOT_DEFAULT_TIME_ZONE } from './constants.ts';

/**
 * Язык, раскладка и страна Windows по стране выходного IP прокси. Значения берутся ТОЛЬКО из этих таблиц:
 * то, что пришло из сети (код страны, имя пояса), служит ключом поиска и в файл ответов не попадает.
 * GeoId — идентификаторы Microsoft «Geographical ID»; сверить на живой Windows (влияет только на «регион» в настройках).
 */
export interface WindowsRegion {
  /** BCP 47: язык формата, раскладка и системная локаль. */
  locale: string;
  geoId: number;
}

const REGIONS: Readonly<Record<string, WindowsRegion>> = {
  US: { locale: 'en-US', geoId: 244 }, GB: { locale: 'en-GB', geoId: 242 }, CA: { locale: 'en-CA', geoId: 39 },
  AU: { locale: 'en-AU', geoId: 12 }, NZ: { locale: 'en-NZ', geoId: 183 }, IE: { locale: 'en-IE', geoId: 68 },
  IN: { locale: 'en-IN', geoId: 113 }, SG: { locale: 'en-SG', geoId: 215 }, ZA: { locale: 'en-ZA', geoId: 209 },
  DE: { locale: 'de-DE', geoId: 94 }, AT: { locale: 'de-AT', geoId: 14 }, CH: { locale: 'de-CH', geoId: 223 },
  FR: { locale: 'fr-FR', geoId: 84 }, BE: { locale: 'nl-BE', geoId: 21 }, NL: { locale: 'nl-NL', geoId: 176 },
  ES: { locale: 'es-ES', geoId: 217 }, MX: { locale: 'es-MX', geoId: 166 }, IT: { locale: 'it-IT', geoId: 118 },
  PT: { locale: 'pt-PT', geoId: 193 }, BR: { locale: 'pt-BR', geoId: 32 }, PL: { locale: 'pl-PL', geoId: 191 },
  CZ: { locale: 'cs-CZ', geoId: 75 }, HU: { locale: 'hu-HU', geoId: 109 }, RO: { locale: 'ro-RO', geoId: 200 },
  BG: { locale: 'bg-BG', geoId: 35 }, GR: { locale: 'el-GR', geoId: 98 }, SE: { locale: 'sv-SE', geoId: 221 },
  NO: { locale: 'nb-NO', geoId: 177 }, DK: { locale: 'da-DK', geoId: 61 }, FI: { locale: 'fi-FI', geoId: 77 },
  UA: { locale: 'uk-UA', geoId: 241 }, RU: { locale: 'ru-RU', geoId: 203 }, KZ: { locale: 'kk-KZ', geoId: 137 },
  TR: { locale: 'tr-TR', geoId: 235 }, IL: { locale: 'he-IL', geoId: 117 }, JP: { locale: 'ja-JP', geoId: 122 },
  KR: { locale: 'ko-KR', geoId: 134 }, TH: { locale: 'th-TH', geoId: 227 }, VN: { locale: 'vi-VN', geoId: 251 },
  ID: { locale: 'id-ID', geoId: 111 },
};

const DEFAULT_REGION: WindowsRegion = { locale: FIRST_BOOT_DEFAULT_LOCALE, geoId: REGIONS['US']!.geoId };

/** Страна неизвестна или её нет в таблице — нейтральный en-US. */
export function regionForCountry(country: string | undefined): WindowsRegion {
  return (country !== undefined && Object.hasOwn(REGIONS, country) ? REGIONS[country] : undefined) ?? DEFAULT_REGION;
}

/** IANA-пояс (как отдаёт геолокация) → имя пояса Windows (как у `tzutil /l`). По мотивам CLDR windowsZones. */
const TIME_ZONES: Readonly<Record<string, string>> = {
  'Etc/UTC': 'UTC', UTC: 'UTC',
  'Europe/London': 'GMT Standard Time', 'Europe/Dublin': 'GMT Standard Time', 'Europe/Lisbon': 'GMT Standard Time',
  'Europe/Berlin': 'W. Europe Standard Time', 'Europe/Amsterdam': 'W. Europe Standard Time', 'Europe/Rome': 'W. Europe Standard Time',
  'Europe/Vienna': 'W. Europe Standard Time', 'Europe/Stockholm': 'W. Europe Standard Time', 'Europe/Zurich': 'W. Europe Standard Time',
  'Europe/Oslo': 'W. Europe Standard Time', 'Europe/Luxembourg': 'W. Europe Standard Time',
  'Europe/Paris': 'Romance Standard Time', 'Europe/Brussels': 'Romance Standard Time', 'Europe/Copenhagen': 'Romance Standard Time',
  'Europe/Madrid': 'Romance Standard Time',
  'Europe/Prague': 'Central Europe Standard Time', 'Europe/Budapest': 'Central Europe Standard Time', 'Europe/Belgrade': 'Central Europe Standard Time',
  'Europe/Bratislava': 'Central Europe Standard Time',
  'Europe/Warsaw': 'Central European Standard Time', 'Europe/Zagreb': 'Central European Standard Time', 'Europe/Sarajevo': 'Central European Standard Time',
  'Europe/Bucharest': 'GTB Standard Time', 'Europe/Athens': 'GTB Standard Time',
  'Europe/Kyiv': 'FLE Standard Time', 'Europe/Kiev': 'FLE Standard Time', 'Europe/Helsinki': 'FLE Standard Time', 'Europe/Riga': 'FLE Standard Time',
  'Europe/Sofia': 'FLE Standard Time', 'Europe/Tallinn': 'FLE Standard Time', 'Europe/Vilnius': 'FLE Standard Time',
  'Europe/Istanbul': 'Turkey Standard Time', 'Europe/Moscow': 'Russian Standard Time', 'Europe/Minsk': 'Belarus Standard Time',
  'Asia/Dubai': 'Arabian Standard Time', 'Asia/Jerusalem': 'Israel Standard Time', 'Asia/Tashkent': 'West Asia Standard Time',
  'Asia/Almaty': 'Central Asia Standard Time', 'Asia/Kolkata': 'India Standard Time', 'Asia/Calcutta': 'India Standard Time',
  'Asia/Bangkok': 'SE Asia Standard Time', 'Asia/Ho_Chi_Minh': 'SE Asia Standard Time', 'Asia/Saigon': 'SE Asia Standard Time',
  'Asia/Jakarta': 'SE Asia Standard Time', 'Asia/Singapore': 'Singapore Standard Time', 'Asia/Kuala_Lumpur': 'Singapore Standard Time',
  'Asia/Shanghai': 'China Standard Time', 'Asia/Hong_Kong': 'China Standard Time', 'Asia/Taipei': 'Taipei Standard Time',
  'Asia/Tokyo': 'Tokyo Standard Time', 'Asia/Seoul': 'Korea Standard Time',
  'Australia/Sydney': 'AUS Eastern Standard Time', 'Australia/Melbourne': 'AUS Eastern Standard Time', 'Australia/Brisbane': 'E. Australia Standard Time',
  'Australia/Perth': 'W. Australia Standard Time', 'Pacific/Auckland': 'New Zealand Standard Time',
  'America/New_York': 'Eastern Standard Time', 'America/Toronto': 'Eastern Standard Time', 'America/Detroit': 'Eastern Standard Time',
  'America/Chicago': 'Central Standard Time', 'America/Denver': 'Mountain Standard Time', 'America/Phoenix': 'US Mountain Standard Time',
  'America/Los_Angeles': 'Pacific Standard Time', 'America/Vancouver': 'Pacific Standard Time', 'America/Halifax': 'Atlantic Standard Time',
  'America/Mexico_City': 'Central Standard Time (Mexico)', 'America/Sao_Paulo': 'E. South America Standard Time',
  'America/Argentina/Buenos_Aires': 'Argentina Standard Time', 'America/Bogota': 'SA Pacific Standard Time', 'America/Santiago': 'Pacific SA Standard Time',
  'Africa/Johannesburg': 'South Africa Standard Time', 'Africa/Cairo': 'Egypt Standard Time',
};

const WINDOWS_TIME_ZONE_NAME = /^[A-Za-z0-9 ().,+-]{1,64}$/;

/** Неизвестный пояс — UTC (честнее, чем неверный). Возвращаемое имя всегда из таблицы выше. */
export function windowsTimeZone(ianaZone: string | undefined): string {
  const name = ianaZone !== undefined && Object.hasOwn(TIME_ZONES, ianaZone) ? TIME_ZONES[ianaZone] : undefined;
  return name !== undefined && WINDOWS_TIME_ZONE_NAME.test(name) ? name : FIRST_BOOT_DEFAULT_TIME_ZONE;
}
