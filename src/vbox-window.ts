import { ProfileError } from './errors.ts';
import type { ScreenMode } from './fingerprint-data.ts';
import { DEFAULT_SCREEN } from './fingerprint-data.ts';

/**
 * Окно профиля без следов VirtualBox и «железо» ввода/экрана. Все ключи extradata — здесь, одним списком
 * (проверены по строкам VirtualBox 7.2: UICommon.dll). Применяются при создании профиля и при каждом запуске
 * (старые профили получают то же без пересоздания; пока ВМ работает, не трогаем).
 */

/** Ключи интерфейса VirtualBox (GUI/…). */
export const GUI_KEYS = {
  menuBar: 'GUI/MenuBar/Enabled',
  statusBar: 'GUI/StatusBar/Enabled',
  miniToolBar: 'GUI/ShowMiniToolBar',
  suppressMessages: 'GUI/SuppressMessages',
  /** Запуск в режиме масштабирования: картинка гостя растягивается на окно без серых полей. */
  scale: 'GUI/Scale',
  windowGeometry: 'GUI/LastNormalWindowPosition',
  /** Хвост заголовка окна: вместо «Oracle VirtualBox» — имя профиля. */
  titlePostfix: 'GUI/MachineWindowNamePostfix',
} as const;

/** Всплывающие подсказки VirtualBox (захват мыши и клавиатуры, режимы окна, цвет, пауза). */
export const SUPPRESSED_MESSAGES = [
  'remindAboutAutoCapture',
  'remindAboutMouseIntegration',
  'confirmInputCapture',
  'remindAboutPausedVMInput',
  'remindAboutWrongColorDepth',
  'confirmGoingFullscreen',
  'confirmGoingSeamless',
  'confirmGoingScale',
] as const;

/** Окно открывается развёрнутым: x,y,ширина,высота и пометка «max». */
export const WINDOW_GEOMETRY = '0,0,1280,720,max';
/** Заголовок, если имя профиля неизвестно (при создании). */
export const WINDOW_TITLE_FALLBACK = 'Workbay';

/** Видеорежим для BIOS ВМ: Windows без Guest Additions выбирает разрешение из режимов VBE. */
export const CUSTOM_VIDEO_MODE_KEY = 'CustomVideoMode1';
export const VIDEO_COLOR_DEPTH = 32;

/** Указатель — USB-планшет (Windows понимает без Guest Additions, захват мыши не нужен); ему нужен USB-контроллер. */
export const POINTING_DEVICE = 'usbtablet';
export const USB_CONTROLLER_OPTION = '--usb-xhci';

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const LABEL_MAX_LENGTH = 100;
const SCREEN_MIN = 640;
const SCREEN_MAX = 7680;

function assertSafe(label: string, value: string): void {
  if (CONTROL_CHARS.test(value) || value.startsWith('-')) {
    throw new ProfileError('bad-value', `Недопустимое значение в поле «${label}».`);
  }
}

function assertScreen(screen: ScreenMode): void {
  for (const value of [screen.width, screen.height]) {
    if (!Number.isInteger(value) || value < SCREEN_MIN || value > SCREEN_MAX) {
      throw new ProfileError('bad-value', 'Недопустимое разрешение экрана профиля.');
    }
  }
}

/** Разрешение профиля: из отпечатка; у профилей, созданных до этого поля, — обычное 1920×1080. */
export function screenOf(fingerprint: { screen?: ScreenMode }): ScreenMode {
  return fingerprint.screen ?? DEFAULT_SCREEN;
}

/** Железо: USB-планшет и видеорежим. Только когда ВМ выключена (не «сохранена» и не работает). */
export function profileHardwareCommands(vmName: string, fingerprint: { screen?: ScreenMode }): string[][] {
  const screen = screenOf(fingerprint);
  assertScreen(screen);
  return [
    ['modifyvm', vmName, USB_CONTROLLER_OPTION, 'on'],
    ['modifyvm', vmName, '--mouse', POINTING_DEVICE],
    ['setextradata', vmName, CUSTOM_VIDEO_MODE_KEY, `${screen.width}x${screen.height}x${VIDEO_COLOR_DEPTH}`],
  ];
}

/** Окно: без меню и строки состояния, без мини-панели и подсказок, масштаб под окно, заголовок — имя профиля. */
export function profileWindowCommands(vmName: string, title: string = WINDOW_TITLE_FALLBACK): string[][] {
  const label = title.trim().slice(0, LABEL_MAX_LENGTH) || WINDOW_TITLE_FALLBACK;
  assertSafe('заголовок окна', label);
  const entries: Array<[string, string]> = [
    [GUI_KEYS.menuBar, 'false'],
    [GUI_KEYS.statusBar, 'false'],
    [GUI_KEYS.miniToolBar, 'false'],
    [GUI_KEYS.suppressMessages, SUPPRESSED_MESSAGES.join(',')],
    [GUI_KEYS.scale, 'true'],
    [GUI_KEYS.windowGeometry, WINDOW_GEOMETRY],
    [GUI_KEYS.titlePostfix, label],
  ];
  return entries.map(([key, value]) => ['setextradata', vmName, key, value]);
}
