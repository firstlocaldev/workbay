import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isSignedBy, createSignatureReader, type SignatureReader } from './authenticode.ts';
import {
  INSTALLER_CACHE_MAX_AGE_DAYS, INSTALLER_DOWNLOAD_ATTEMPTS, INSTALLER_DOWNLOAD_TIMEOUT_MS, INSTALLER_IDLE_TIMEOUT_MS, INSTALLER_MAX_BYTES,
  INSTALLER_MAX_REDIRECTS, INSTALLER_USER_AGENT,
} from './constants.ts';
import { ProfileError } from './errors.ts';
import { DEFAULT_TEMPLATE_VARIANT, type TemplateVariant } from './windows-choice.ts';

/**
 * Программы, которые ставятся в шаблон. Всё — данными в одном месте: адрес (официальный), кому верим, как ставить в госте.
 * Установщики скачивает ХОСТ (у шаблона нет сети), проверяет подпись издателя и кладёт на ISO для гостя.
 */
export type InstallerTrust =
  /** Подпись Authenticode действительна и издатель — эта организация. */
  | { kind: 'signature'; organization: string }
  /** Установщик без подписи: закреплённый SHA-256 (сверен с релизом автора). */
  | { kind: 'sha256'; sha256: string };

/** Группы программ в окне выбора. */
export type AppGroupId = 'browsers' | 'communication' | 'media' | 'developer' | 'system';

export interface Localized {
  en: string;
  ru: string;
}

export interface TemplateApp {
  id: string;
  title: string;
  /** Группа в окне выбора программ. */
  group: AppGroupId;
  /** Системная программа: ставится всегда, в окне выбора не показывается. */
  always?: true;
  /** Подпись в окне выбора. */
  label: Localized;
  fileName: string;
  url: string;
  /** Хосты, на которые разрешено перенаправление при скачивании (точное имя или «.суффикс»); «*» — любое доменное имя (зеркала), только для подписанных установщиков. */
  allowedHosts: readonly string[];
  trust: InstallerTrust;
  /** Как ставить в госте: запустить программу ({file} — путь к файлу на ISO) или распаковать архив в папку. */
  guest: { program: string; args: string } | { extractTo: string };
  /** Файл, который должен появиться после установки (проверка в госте); достаточно любого из списка. */
  installedPaths: readonly string[];
  /** Установка без файла в Program Files (MSI-«развёртыватель»): признак — программа с таким началом имени в списке установленных. */
  installedProgram?: string;
  /** Куда ведёт ярлык, если программа появится только при первом входе пользователя (путь с переменными, не раскрывается при настройке шаблона). */
  shortcutTarget?: string;
  /** Маска имени папки в Program Files, где лежит .exe с настоящей иконкой (когда сама программа ещё не установлена и у ярлыка нет своего значка). */
  iconFolderMask?: string;
  /** Имя своего ярлыка в меню «Пуск» всех пользователей (без .lnk): на него ссылаются плитки Пуска и значки панели задач. */
  startMenuName?: string;
  /** Ярлык на рабочем столе всех пользователей: имя без .lnk. */
  desktopShortcut?: string;
  /** Аргументы командной строки в ярлыках программы (рабочий стол, «Пуск», панель задач). */
  shortcutArguments?: string;
  /**
   * Установщик кладёт программу в папку текущего пользователя (а у шаблона пользователь временный): папка переносится в общее место,
   * всем пользователям даётся право изменения — иначе самообновление программы не сможет записать файлы.
   */
  relocate?: { from: string; to: string };
}

export const TEMPLATE_APPS: readonly TemplateApp[] = [
  {
    id: 'firefox',
    group: 'browsers',
    always: true,
    label: { en: 'Firefox — browser (default)', ru: 'Firefox — браузер по умолчанию' },
    title: 'Firefox',
    fileName: 'firefox-setup.exe',
    // en-US: язык браузера не должен выдавать «русскую» сборку профилям из других стран.
    url: 'https://download.mozilla.org/?product=firefox-latest-ssl&os=win64&lang=en-US',
    allowedHosts: ['download.mozilla.org', '.mozilla.net', '.mozilla.org'],
    trust: { kind: 'signature', organization: 'Mozilla Corporation' },
    guest: { program: '{file}', args: '/S /PreventRebootRequired=true' },
    installedPaths: ['%ProgramFiles%\\Mozilla Firefox\\firefox.exe'],
    desktopShortcut: 'Firefox',
    startMenuName: 'Firefox',
  },
  {
    id: 'chrome',
    group: 'browsers',
    label: { en: 'Google Chrome — browser', ru: 'Google Chrome — браузер' },
    title: 'Google Chrome',
    fileName: 'chrome-enterprise.msi',
    url: 'https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi',
    allowedHosts: ['dl.google.com', '.google.com', '.googleapis.com'],
    trust: { kind: 'signature', organization: 'Google LLC' },
    guest: { program: 'msiexec.exe', args: '/i "{file}" /qn /norestart' },
    installedPaths: ['%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe'],
    desktopShortcut: 'Google Chrome',
    startMenuName: 'Google Chrome',
    // Экран выбора поисковика (при IP из ЕС) политика не всегда прячет — флаг в ярлыке надёжнее.
    shortcutArguments: '--disable-search-engine-choice-screen',
  },
  {
    id: 'telegram',
    group: 'communication',
    label: { en: 'Telegram Desktop — messenger', ru: 'Telegram Desktop — мессенджер' },
    title: 'Telegram Desktop',
    fileName: 'telegram-setup.exe',
    url: 'https://telegram.org/dl/desktop/win64',
    allowedHosts: ['telegram.org', '.telegram.org'],
    trust: { kind: 'signature', organization: 'Telegram FZ-LLC' },
    guest: { program: '{file}', args: '/VERYSILENT /NORESTART /SUPPRESSMSGBOXES' },
    installedPaths: ['%ProgramFiles%\\Telegram Desktop\\Telegram.exe'],
    desktopShortcut: 'Telegram',
    startMenuName: 'Telegram',
    relocate: { from: '%APPDATA%\\Telegram Desktop', to: '%ProgramFiles%\\Telegram Desktop' },
  },
  {
    id: '7zip',
    group: 'system',
    always: true,
    label: { en: '7-Zip — archiver', ru: '7-Zip — архиватор' },
    title: '7-Zip',
    fileName: '7zip-setup.exe',
    url: 'https://www.7-zip.org/a/7z2606-x64.exe',
    allowedHosts: ['www.7-zip.org', 'github.com', '.githubusercontent.com'],
    // У установщика 7-Zip нет цифровой подписи: хеш сверен с релизом 26.06 в официальном репозитории ip7z/7zip.
    trust: { kind: 'sha256', sha256: '9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec' },
    guest: { program: '{file}', args: '/S' },
    installedPaths: ['%ProgramFiles%\\7-Zip\\7zFM.exe'],
    startMenuName: '7-Zip',
  },
  {
    id: 'vlc',
    group: 'media',
    label: { en: 'VLC — media player', ru: 'VLC — видеоплеер' },
    title: 'VLC',
    fileName: 'vlc-setup.exe',
    url: 'https://download.videolan.org/vlc/3.0.24/win64/vlc-3.0.24-win64.exe',
    // Сайт перенаправляет на случайное зеркало: адрес не ограничиваем, защищает подпись VideoLAN.
    allowedHosts: ['*'],
    trust: { kind: 'signature', organization: 'VideoLAN' },
    guest: { program: '{file}', args: '/S' },
    installedPaths: ['%ProgramFiles%\\VideoLAN\\VLC\\vlc.exe'],
    startMenuName: 'VLC',
  },
  {
    id: 'vscode',
    group: 'developer',
    label: { en: 'Visual Studio Code — code editor', ru: 'Visual Studio Code — редактор кода' },
    title: 'Visual Studio Code',
    fileName: 'vscode-setup.exe',
    // Системный установщик (для всех пользователей); адрес перенаправляет на скачивание Microsoft.
    url: 'https://update.code.visualstudio.com/latest/win32-x64/stable',
    allowedHosts: ['update.code.visualstudio.com', '.visualstudio.com', '.microsoft.com'],
    trust: { kind: 'signature', organization: 'Microsoft Corporation' },
    guest: { program: '{file}', args: '/VERYSILENT /NORESTART /SUPPRESSMSGBOXES /MERGETASKS=!runcode' },
    installedPaths: ['%ProgramFiles%\\Microsoft VS Code\\Code.exe'],
    startMenuName: 'Visual Studio Code',
  },
  {
    id: 'git',
    group: 'developer',
    label: { en: 'Git for Windows — version control', ru: 'Git for Windows — система контроля версий' },
    title: 'Git for Windows',
    fileName: 'git-setup.exe',
    // Версия закреплена; новую — поднять здесь (адрес — официальный релиз git-for-windows на GitHub).
    url: 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/Git-2.56.1.2-64-bit.exe',
    allowedHosts: ['github.com', '.githubusercontent.com'],
    trust: { kind: 'signature', organization: 'Johannes Schindelin' },
    guest: { program: '{file}', args: '/VERYSILENT /NORESTART /NOCANCEL /SP- /SUPPRESSMSGBOXES' },
    installedPaths: ['%ProgramFiles%\\Git\\cmd\\git.exe'],
  },
  {
    id: 'nodejs',
    group: 'developer',
    label: { en: 'Node.js LTS — JavaScript runtime', ru: 'Node.js LTS — среда выполнения JavaScript' },
    title: 'Node.js',
    fileName: 'nodejs.msi',
    // LTS 26.x (Lithium); версия закреплена, хеш из SHASUMS256.txt того же релиза на nodejs.org. Новую — поднять здесь вместе с хешем.
    url: 'https://nodejs.org/dist/v26.15.0/node-v26.15.0-x64.msi',
    allowedHosts: ['nodejs.org'],
    trust: { kind: 'sha256', sha256: '602cbdabc96eee5791ce5240c335d93932787ce746d35a48016ac16ddd734ca4' },
    // MSI для всех пользователей; PATH добавляет сам.
    guest: { program: 'msiexec.exe', args: '/i "{file}" /qn /norestart' },
    installedPaths: ['%ProgramFiles%\\nodejs\\node.exe'],
  },
  {
    id: 'python',
    group: 'developer',
    label: { en: 'Python 3 — programming language', ru: 'Python 3 — язык программирования' },
    title: 'Python 3',
    fileName: 'python-setup.exe',
    // Официальный установщик python.org (3.14, полный, без скачивания в госте); версия закреплена. Подпись Python Software Foundation проверена при закреплении хеша.
    url: 'https://www.python.org/ftp/python/3.14.11/python-3.14.11-amd64.exe',
    allowedHosts: ['www.python.org'],
    trust: { kind: 'sha256', sha256: '6151191bc5710e215e92edd214056313415330105e563c8028b78054539dabae' },
    // Для всех пользователей, python.exe в PATH, без тестов и документации.
    guest: { program: '{file}', args: '/quiet InstallAllUsers=1 PrependPath=1 Include_launcher=1 Include_test=0 Include_doc=0' },
    installedPaths: ['%ProgramFiles%\\Python314\\python.exe'],
  },
  {
    id: 'github-desktop',
    group: 'developer',
    label: { en: 'GitHub Desktop — Git client', ru: 'GitHub Desktop — клиент Git' },
    title: 'GitHub Desktop',
    fileName: 'github-desktop.msi',
    // MSI для всех пользователей (machine-wide).
    url: 'https://central.github.com/deployments/desktop/desktop/latest/win32?format=msi',
    allowedHosts: ['central.github.com', '.githubusercontent.com'],
    trust: { kind: 'signature', organization: 'GitHub, Inc.' },
    guest: { program: 'msiexec.exe', args: '/i "{file}" /qn /norestart' },
    // MSI ставит «Deployment Tool»; сама программа ставится из него при первом входе каждого пользователя.
    installedPaths: [],
    installedProgram: 'GitHub Desktop Deployment Tool',
    shortcutTarget: '%LOCALAPPDATA%\\GitHubDesktop\\GitHubDesktop.exe',
    iconFolderMask: 'GitHub Desktop*',
    startMenuName: 'GitHub Desktop',
  },
  {
    id: 'taskbarx',
    group: 'system',
    always: true,
    label: { en: 'TaskbarX — centered taskbar icons', ru: 'TaskbarX — значки панели задач по центру' },
    title: 'TaskbarX',
    fileName: 'taskbarx.zip',
    // Портативная версия (открытый код, официальный релиз автора): значки панели задач по центру. Установщика и подписи нет — закреплён хеш.
    url: 'https://github.com/ChrisAnd1998/TaskbarX/releases/download/1.7.8.0/TaskbarX_1.7.8.0_x64.zip',
    allowedHosts: ['github.com', '.githubusercontent.com'],
    trust: { kind: 'sha256', sha256: 'ab192d20ed1ff6a88fef856b1a0dcf997e5022437c09a686c28356b43dc5a3e2' },
    guest: { extractTo: '%ProgramFiles%\\TaskbarX' },
    installedPaths: ['%ProgramFiles%\\TaskbarX\\TaskbarX.exe'],
  },
];

/** Этот набор ярлыков остаётся на общем рабочем столе, остальные (Edge и т.п.) убираются. */
export const DESKTOP_SHORTCUTS_KEPT: readonly string[] = TEMPLATE_APPS.flatMap((app) => (app.desktopShortcut ? [app.desktopShortcut] : []));

/** Ярлыки рабочего стола выбранных программ (остальные ярлыки с общего стола убираются). */
export const desktopShortcutsOf = (apps: readonly TemplateApp[]): string[] => apps.flatMap((app) => (app.desktopShortcut ? [app.desktopShortcut] : []));

export const APP_GROUPS: ReadonlyArray<{ id: AppGroupId; label: Localized }> = [
  { id: 'browsers', label: { en: 'Browsers', ru: 'Браузеры' } },
  { id: 'communication', label: { en: 'Communication', ru: 'Общение' } },
  { id: 'media', label: { en: 'Media', ru: 'Медиа' } },
  { id: 'developer', label: { en: 'Development', ru: 'Разработка' } },
  { id: 'system', label: { en: 'System', ru: 'Система' } },
];

const NORMAL_APP_IDS: readonly string[] = ['chrome', 'telegram', 'vlc'];

/** Наборы только расставляют галочки: «Минимум» — одно системное, «Обычный» (по умолчанию), «Разработчик». */
export const APP_PRESETS: ReadonlyArray<{ id: string; label: Localized; appIds: readonly string[] }> = [
  { id: 'minimal', label: { en: 'Minimal', ru: 'Минимум' }, appIds: [] },
  { id: 'normal', label: { en: 'Standard', ru: 'Обычный' }, appIds: NORMAL_APP_IDS },
  { id: 'developer', label: { en: 'Developer', ru: 'Разработчик' }, appIds: [...NORMAL_APP_IDS, 'vscode', 'git', 'github-desktop', 'nodejs', 'python'] },
];
export const DEFAULT_APP_PRESET = 'normal';

/** Id, которые человек может выбрать (системные «всегда» — не выбираются). */
export const SELECTABLE_APP_IDS: readonly string[] = TEMPLATE_APPS.filter((app) => !app.always).map((app) => app.id);

/** Набор по умолчанию (то, что ставит `template` без выбора). */
export const DEFAULT_APP_IDS: readonly string[] = APP_PRESETS.find((p) => p.id === DEFAULT_APP_PRESET)!.appIds;

/**
 * Выбор человека → программы шаблона: системные («всегда») добавляются сами (только в «облегчённой»: «оригинальная» — Windows как от Microsoft,
 * в ней ставится одно выбранное галочками), порядок — по каталогу, повторы убираются.
 * Незнакомый id или «всегда»-программа в выборе — отказ (ничего не ставится по догадке).
 */
export function resolveAppSelection(ids: readonly unknown[] = DEFAULT_APP_IDS, variant: TemplateVariant = DEFAULT_TEMPLATE_VARIANT): TemplateApp[] {
  const chosen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || !SELECTABLE_APP_IDS.includes(id)) throw new ProfileError('bad-input', 'Выбрана неизвестная программа. Обновите окно и выберите заново.');
    chosen.add(id);
  }
  return TEMPLATE_APPS.filter((app) => (app.always && variant === 'lite') || chosen.has(app.id));
}

/** Каталог для окна: группы, наборы и выбираемые программы (без адресов и хешей). */
export function appCatalogView(): { groups: Array<{ id: string; label: Localized }>; presets: Array<{ id: string; label: Localized; appIds: string[] }>; apps: Array<{ id: string; group: string; label: Localized }>; defaultPreset: string } {
  return {
    groups: APP_GROUPS.map((g) => ({ id: g.id, label: g.label })),
    presets: APP_PRESETS.map((p) => ({ id: p.id, label: p.label, appIds: [...p.appIds] })),
    apps: TEMPLATE_APPS.filter((app) => !app.always).map((app) => ({ id: app.id, group: app.group, label: app.label })),
    defaultPreset: DEFAULT_APP_PRESET,
  };
}

export interface ResolvedInstaller {
  app: TemplateApp;
  /** Проверенный файл в кэше. */
  filePath: string;
}

export interface InstallerProviderDeps {
  /** Папка кэша (в папке данных). */
  cacheDir: string;
  fetch?: typeof fetch;
  readSignature?: SignatureReader;
  now?: () => number;
  apps?: readonly TemplateApp[];
  progress?: (line: string) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const IP_OR_LOCAL_HOST = /^(\[.*\]|[0-9.]+|localhost|.*\.local|.*\.localhost)$/i;

/** «*» пускает любые доменные имена, но не адреса-числа и не локальные имена. */
export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const name = host.toLowerCase();
  return allowed.some((rule) => {
    if (rule === '*') return !IP_OR_LOCAL_HOST.test(name);
    return rule.startsWith('.') ? name.endsWith(rule) : name === rule;
  });
}

/** Скачивание и проверка установщиков. Не прошло проверку — файл удаляется и сборка шаблона останавливается. */
export class InstallerProvider {
  private readonly deps: InstallerProviderDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly readSignature: SignatureReader;
  private readonly apps: readonly TemplateApp[];

  constructor(deps: InstallerProviderDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetch ?? fetch;
    this.readSignature = deps.readSignature ?? createSignatureReader();
    this.apps = deps.apps ?? TEMPLATE_APPS;
  }

  async ensureAll(apps: readonly TemplateApp[] = this.apps): Promise<ResolvedInstaller[]> {
    await mkdir(this.deps.cacheDir, { recursive: true });
    const result: ResolvedInstaller[] = [];
    for (const app of apps) result.push({ app, filePath: await this.ensure(app) });
    return result;
  }

  private async ensure(app: TemplateApp): Promise<string> {
    const target = path.join(this.deps.cacheDir, app.fileName);
    if (await this.isFresh(target)) {
      try {
        await this.verify(app, target);
        this.deps.progress?.(`${app.title}: взят из кэша.`);
        return target;
      } catch {
        await rm(target, { force: true });
      }
    }
    this.deps.progress?.(`${app.title}: скачиваю с официального сайта…`);
    // Расширение сохраняем: проверка подписи Windows опирается на тип файла.
    const ext = path.extname(app.fileName);
    const part = path.join(this.deps.cacheDir, `${path.basename(app.fileName, ext)}.part${ext}`);
    await rm(part, { force: true });
    try {
      await this.download(app, part);
      await this.verify(app, part);
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
    await rename(part, target);
    return target;
  }

  private async isFresh(file: string): Promise<boolean> {
    try {
      const info = await stat(file);
      return info.isFile() && (this.deps.now?.() ?? Date.now()) - info.mtimeMs < INSTALLER_CACHE_MAX_AGE_DAYS * DAY_MS;
    } catch {
      return false;
    }
  }

  /** Сетевые сбои и зависания повторяются; отказ по адресу, размеру и подписи — сразу. */
  private async download(app: TemplateApp, file: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.downloadOnce(app, file);
        return;
      } catch (error) {
        const retryable = error instanceof ProfileError && error.code === 'installer-download';
        if (!retryable || attempt >= INSTALLER_DOWNLOAD_ATTEMPTS) throw error;
        this.deps.progress?.(`${app.title}: сбой скачивания, пробую ещё раз (${attempt + 1}/${INSTALLER_DOWNLOAD_ATTEMPTS})…`);
        await rm(file, { force: true });
      }
    }
  }

  private async downloadOnce(app: TemplateApp, file: string): Promise<void> {
    let url = new URL(app.url);
    const abort = new AbortController();
    let idle: NodeJS.Timeout | undefined;
    const watch = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => abort.abort(), INSTALLER_IDLE_TIMEOUT_MS);
    };
    watch();
    try {
      for (let hop = 0; ; hop++) {
        if (url.protocol !== 'https:' || !hostAllowed(url.hostname, app.allowedHosts)) {
          throw new ProfileError('installer-host', `Скачивание «${app.title}» остановлено: адрес ${url.hostname} не из списка официальных.`);
        }
        let response: Response;
        try {
          response = await this.fetchImpl(url, { redirect: 'manual', headers: { 'user-agent': INSTALLER_USER_AGENT }, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(INSTALLER_DOWNLOAD_TIMEOUT_MS)]) });
        } catch {
          throw new ProfileError('installer-download', `Не удалось скачать «${app.title}» с официального сайта. Проверьте интернет и повторите.`);
        }
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location || hop >= INSTALLER_MAX_REDIRECTS) {
            throw new ProfileError('installer-download', `Скачивание «${app.title}»: слишком много перенаправлений.`);
          }
          try {
            url = new URL(location, url);
          } catch {
            throw new ProfileError('installer-download', `Скачивание «${app.title}»: некорректное перенаправление.`);
          }
          continue;
        }
        if (!response.ok || !response.body) {
          throw new ProfileError('installer-download', `Официальный сайт не отдал «${app.title}» (код ${response.status}).`);
        }
        const declared = Number(response.headers.get('content-length') ?? 0);
        if (declared > INSTALLER_MAX_BYTES) throw new ProfileError('installer-size', `Файл «${app.title}» слишком велик (${Math.round(declared / 1048576)} МБ).`);
        let received = 0;
        const limit = new Transform({
          transform(chunk: Buffer, _enc, callback) {
            watch();
            received += chunk.length;
            if (received > INSTALLER_MAX_BYTES) callback(new ProfileError('installer-size', `Файл «${app.title}» слишком велик.`));
            else callback(null, chunk);
          },
        });
        try {
          await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), limit, createWriteStream(file));
        } catch (error) {
          if (error instanceof ProfileError) throw error;
          throw new ProfileError('installer-download', `Скачивание «${app.title}» прервалось. Повторите сборку.`);
        }
        if (received === 0) throw new ProfileError('installer-download', `Официальный сайт отдал пустой файл «${app.title}».`);
        return;
      }
    } finally {
      clearTimeout(idle);
    }
  }

  private async verify(app: TemplateApp, file: string): Promise<void> {
    if (app.trust.kind === 'sha256') {
      const hash = createHash('sha256');
      await pipeline(createReadStream(file), hash);
      if (hash.digest('hex') !== app.trust.sha256.toLowerCase()) {
        throw new ProfileError('installer-hash', `«${app.title}»: контрольная сумма не совпала с официальной. Файл удалён, сборка шаблона остановлена.`);
      }
      return;
    }
    const info = await this.readSignature(file);
    if (!isSignedBy(info, app.trust.organization)) {
      throw new ProfileError(
        'installer-signature',
        `«${app.title}»: подпись издателя не прошла проверку (ожидался ${app.trust.organization}, статус: ${info.status}). Файл удалён, сборка шаблона остановлена.`,
      );
    }
  }
}
