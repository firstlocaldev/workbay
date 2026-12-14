import { ProfileError } from './errors.ts';

/**
 * Что человек выбирает перед сборкой шаблона: язык Windows 10 (для скачивания образа у Microsoft) и вариант сборки.
 * Таблица языков — единственное место: окно, скачивание и названия образов берут язык отсюда.
 */

export interface WindowsLanguage {
  /** Наш код (BCP 47, как отдаёт VirtualBox в OSLanguages); входит в имя скачанного файла. */
  id: string;
  /** Название в окне: на родном языке. */
  label: string;
  /** Короткое название для названия образа (оно не длиннее IMAGE_TITLE_MAX_LENGTH). */
  short: string;
  /** Как язык называет сам Microsoft в списке выпусков (поле Language). */
  microsoft: string;
}

/** Языки Windows 10 22H2, которые Microsoft отдаёт на странице загрузки. */
export const WINDOWS_LANGUAGES: readonly WindowsLanguage[] = [
  { id: 'en-US', label: 'English (United States)', short: 'English (US)', microsoft: 'English' },
  { id: 'en-GB', label: 'English International', short: 'English (Intl)', microsoft: 'English International' },
  { id: 'ru-RU', label: 'Русский', short: 'Русский', microsoft: 'Russian' },
  { id: 'uk-UA', label: 'Українська', short: 'Українська', microsoft: 'Ukrainian' },
  { id: 'de-DE', label: 'Deutsch', short: 'Deutsch', microsoft: 'German' },
  { id: 'fr-FR', label: 'Français', short: 'Français', microsoft: 'French' },
  { id: 'es-ES', label: 'Español', short: 'Español', microsoft: 'Spanish' },
  { id: 'pl-PL', label: 'Polski', short: 'Polski', microsoft: 'Polish' },
  { id: 'pt-BR', label: 'Português (Brasil)', short: 'Português (Brasil)', microsoft: 'Brazilian Portuguese' },
  { id: 'it-IT', label: 'Italiano', short: 'Italiano', microsoft: 'Italian' },
  { id: 'tr-TR', label: 'Türkçe', short: 'Türkçe', microsoft: 'Turkish' },
];

/** Язык из запроса окна: только код из таблицы, всё остальное — отказ. */
export function windowsLanguageById(raw: unknown): WindowsLanguage {
  const found = typeof raw === 'string' ? WINDOWS_LANGUAGES.find((language) => language.id === raw) : undefined;
  if (!found) throw new ProfileError('bad-input', 'Выбран неизвестный язык Windows. Выберите язык из списка.');
  return found;
}

/** Для окна: код и название (адресов и имён Microsoft в окно не отдаём). */
export const windowsLanguagesView = (): Array<{ id: string; label: string }> => WINDOWS_LANGUAGES.map(({ id, label }) => ({ id, label }));

export type TemplateVariant = 'lite' | 'original';
export const DEFAULT_TEMPLATE_VARIANT: TemplateVariant = 'lite';
export type TitleLang = 'ru' | 'en';

/** «Облегчённая» — вырезано лишнее, тёмная тема, свой Пуск; «Оригинальная» — Windows как от Microsoft, делается только необходимое. */
export const TEMPLATE_VARIANT_LABELS: Readonly<Record<TemplateVariant, Readonly<Record<TitleLang, string>>>> = {
  lite: { ru: 'Облегчённая', en: 'Lightweight' },
  original: { ru: 'Оригинальная', en: 'Original' },
};

/** Вариант из запроса (окно, командная строка): lite или original; нет — по умолчанию lite. */
export function parseTemplateVariant(raw: unknown): TemplateVariant {
  if (raw === undefined) return DEFAULT_TEMPLATE_VARIANT;
  if (raw === 'lite' || raw === 'original') return raw;
  throw new ProfileError('bad-input', 'Вариант Windows — «Облегчённая» (lite) или «Оригинальная» (original).');
}

/** Название образа на двух языках: «Windows 10 · <язык> · <вариант> · <дата>». Язык не из таблицы — как его назвал VirtualBox. */
export function windowsImageTitles(languageId: string, variant: TemplateVariant, date: Date): Record<TitleLang, string> {
  const language = WINDOWS_LANGUAGES.find((item) => item.id === languageId)?.short ?? (languageId.trim().slice(0, 20) || 'Windows');
  const day = date.toISOString().slice(0, 10);
  const title = (lang: TitleLang): string => ['Windows 10', language, TEMPLATE_VARIANT_LABELS[variant][lang], day].join(' · ');
  return { ru: title('ru'), en: title('en') };
}
