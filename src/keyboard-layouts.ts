import { ProfileError } from './errors.ts';

/**
 * Раскладки клавиатуры профиля: единственная таблица. В скрипт Windows попадают только её значения;
 * то, что пришло из окна или файла профиля, служит лишь ключом поиска.
 */
export interface KeyboardLayout {
  id: string;
  /** Название для окна (русское; перевод — в словаре окна). */
  label: string;
  /** BCP 47 для Set-WinUserLanguageList. */
  tag: string;
  /** «Язык:раскладка» (InputMethodTip) и значение Preload. */
  tip: string;
  klid: string;
}

/** Порядок таблицы — порядок раскладок в Windows. */
export const KEYBOARD_LAYOUTS: readonly KeyboardLayout[] = [
  { id: 'en-US', label: 'Английский (США)', tag: 'en-US', tip: '0409:00000409', klid: '00000409' },
  { id: 'ru', label: 'Русский', tag: 'ru-RU', tip: '0419:00000419', klid: '00000419' },
  { id: 'uk', label: 'Украинский', tag: 'uk-UA', tip: '0422:00000422', klid: '00000422' },
  { id: 'de', label: 'Немецкий', tag: 'de-DE', tip: '0407:00000407', klid: '00000407' },
  { id: 'fr', label: 'Французский', tag: 'fr-FR', tip: '040C:0000040C', klid: '0000040C' },
  { id: 'pl', label: 'Польский', tag: 'pl-PL', tip: '0415:00000415', klid: '00000415' },
  { id: 'es', label: 'Испанский', tag: 'es-ES', tip: '0C0A:0000040A', klid: '0000040A' },
  { id: 'it', label: 'Итальянский', tag: 'it-IT', tip: '0410:00000410', klid: '00000410' },
  { id: 'pt', label: 'Португальский', tag: 'pt-PT', tip: '0816:00000816', klid: '00000816' },
  { id: 'tr', label: 'Турецкий', tag: 'tr-TR', tip: '041F:0000041F', klid: '0000041F' },
  { id: 'kk', label: 'Казахский', tag: 'kk-KZ', tip: '043F:0000043F', klid: '0000043F' },
];

/** Раскладки по умолчанию (и у старых профилей без поля). */
export const DEFAULT_KEYBOARD_LAYOUT_IDS: readonly string[] = ['en-US', 'ru'];

/** Список из окна/файла → id в порядке таблицы без повторов; пусто или неизвестное значение — отказ. */
export function normalizeKeyboardLayouts(raw: unknown): string[] {
  const bad = (): never => {
    throw new ProfileError('bad-input', 'Выберите хотя бы одну раскладку клавиатуры из списка.');
  };
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > KEYBOARD_LAYOUTS.length) return bad();
  if (raw.some((item) => typeof item !== 'string' || !KEYBOARD_LAYOUTS.some((layout) => layout.id === item))) return bad();
  const chosen = new Set<string>(raw as string[]);
  return KEYBOARD_LAYOUTS.filter((layout) => chosen.has(layout.id)).map((layout) => layout.id);
}

/**
 * Прямые горячие клавиши «Ctrl+Shift+F1…F11» на раскладку по её месту в списке профиля (HKCU\Control Panel\Input Method\Hot Keys,
 * ключи 00000100… — IME_HOTKEY_DSWITCH). Их же нажимает «Вставить текст», чтобы не зависеть от того, что включено в госте.
 */
const HOTKEY_KEY_BASE = 0x100;
const VK_F1 = 0x70;
/** Сканкоды F1–F10 идут подряд с 0x3B, F11 — 0x57. */
const SCANCODE_F1 = 0x3b;
const SCANCODE_F11 = 0x57;
const SCANCODE_CTRL = 0x1d;
const SCANCODE_SHIFT = 0x2a;
const KEY_RELEASE = 0x80;
const MOD_CTRL_SHIFT_EITHER_SIDE = [0x06, 0xc0, 0x00, 0x00];

const hex2 = (value: number): string => value.toString(16).padStart(2, '0');

/** Сканкоды «Ctrl+Shift+F<номер>» для раскладки с таким местом (0 — первая): нажать и отпустить. */
export function layoutSwitchScancodes(position: number): string[] {
  if (!Number.isInteger(position) || position < 0 || position >= KEYBOARD_LAYOUTS.length) throw new ProfileError('bad-value', 'Недопустимая раскладка.');
  const f = position < 10 ? SCANCODE_F1 + position : SCANCODE_F11;
  return [SCANCODE_CTRL, SCANCODE_SHIFT, f, f | KEY_RELEASE, SCANCODE_SHIFT | KEY_RELEASE, SCANCODE_CTRL | KEY_RELEASE].map(hex2);
}

/** Раскладки профиля; нет поля — английская и русская. */
export function layoutsFor(ids: readonly string[] | undefined): readonly KeyboardLayout[] {
  const wanted = new Set(ids ?? DEFAULT_KEYBOARD_LAYOUT_IDS);
  const chosen = KEYBOARD_LAYOUTS.filter((layout) => wanted.has(layout.id));
  return chosen.length > 0 ? chosen : KEYBOARD_LAYOUTS.filter((layout) => DEFAULT_KEYBOARD_LAYOUT_IDS.includes(layout.id));
}

/**
 * Строки PowerShell: список языков ввода пользователя (скрипт первого входа идёт от пользователя профиля через FirstLogonCommands)
 * и Preload того же порядка. Язык интерфейса, регион и формат даты не меняются.
 */
export function buildKeyboardLayoutLines(ids: readonly string[] | undefined): string[] {
  const layouts = layoutsFor(ids);
  const [first, ...rest] = layouts;
  const tips = (layout: KeyboardLayout): string => `$l.InputMethodTips.Clear(); $l.InputMethodTips.Add('${layout.tip}')`;
  return [
    '# Раскладки клавиатуры: первая в списке — по умолчанию. Язык интерфейса и регион не трогаем.',
    `$langs = New-WinUserLanguageList '${first!.tag}'`,
    `$l = $langs[0]; ${tips(first!)}`,
    ...rest.flatMap((layout) => [`$l = (New-WinUserLanguageList '${layout.tag}')[0]; ${tips(layout)}; $langs.Add($l)`]),
    'try { Set-WinUserLanguageList $langs -Force } catch {}',
    "$preload = 'HKCU:\\Keyboard Layout\\Preload'",
    'Remove-Item -Path $preload -Recurse -Force -ErrorAction SilentlyContinue',
    'New-Item -Path $preload -Force | Out-Null',
    ...layouts.map((layout, index) => `Set-ItemProperty -Path $preload -Name ${index + 1} -Type String -Value '${layout.klid}'`),
    '# Прямые горячие клавиши Ctrl+Shift+F1…: раскладка по месту в списке (нужны кнопке «Вставить текст»).',
    ...layouts.flatMap((layout, index) => hotkeyLines(layout, index)),
  ];
}

/** Целое из тома: байты числа от младшего к старшему. */
const littleEndian = (bytes: readonly number[]): string => `([byte[]](${bytes.map((b) => `0x${hex2(b)}`).join(',')}))`;

function hotkeyLines(layout: KeyboardLayout, index: number): string[] {
  const lang = Number.parseInt(layout.tip.slice(0, 4), 16);
  const langLow = lang & 0xff;
  const langHigh = lang >> 8;
  const key = `'HKCU:\\Control Panel\\Input Method\\Hot Keys\\${(HOTKEY_KEY_BASE + index).toString(16).padStart(8, '0')}'`;
  const set = (name: string, bytes: readonly number[]): string => `New-ItemProperty -Path $hk -Name '${name}' -PropertyType Binary -Value ${littleEndian(bytes)} -Force | Out-Null`;
  return [
    `$hk = ${key}`,
    'New-Item -Path $hk -Force | Out-Null',
    set('Key Modifiers', MOD_CTRL_SHIFT_EITHER_SIDE),
    set('Virtual Key', [VK_F1 + index, 0, 0, 0]),
    set('Target IME', [langLow, langHigh, langLow, langHigh]),
  ];
}
