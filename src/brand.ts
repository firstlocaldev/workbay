/** Автор программы и единственные внешние адреса, которые окно может попросить открыть в браузере (ссылки автора и официальная страница загрузки Windows 10). */

export const AUTHOR = 'firstlocaldev';

export const EXTERNAL_LINKS = {
  telegram: 'https://t.me/firstlocal',
  github: 'https://github.com/firstlocaldev/workbay',
  windows10: 'https://www.microsoft.com/software-download/windows10',
} as const;

export type ExternalLinkId = keyof typeof EXTERNAL_LINKS;

/** Адрес по имени из белого списка; всё остальное (в том числе чужие адреса) — undefined. */
export function externalLinkUrl(id: unknown): string | undefined {
  return typeof id === 'string' && Object.hasOwn(EXTERNAL_LINKS, id) ? EXTERNAL_LINKS[id as ExternalLinkId] : undefined;
}
