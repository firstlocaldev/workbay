import { CURSORS_DIR_NAME, TEMPLATE_APPS_LAYOUT_NAME, TEMPLATE_SETUP_LOG_NAME } from './constants.ts';
import { desktopShortcutsOf, TEMPLATE_APPS, type TemplateApp } from './template-apps.ts';
import { DEFAULT_TEMPLATE_VARIANT, type TemplateVariant } from './windows-choice.ts';

/**
 * Скрипт PowerShell, который шаблон запускает с ISO «приложения»: ставит программы, делает Firefox браузером по умолчанию,
 * убирает лишнее с рабочего стола и из панели задач, задаёт настройки «по умолчанию» для будущих пользователей
 * (профиль Default) и пишет отчёт о состоянии. Только ASCII: Windows PowerShell 5.1 читает файл без BOM в ANSI.
 * Часовой пояс, язык и регион не трогаем (их задаёт первый запуск профиля).
 */

/** Настройки будущих пользователей (куст Default): рекомендации Пуска, экран блокировки, новости, фоновые приложения, OneDrive. */
interface HiveValue {
  key: string;
  name: string;
  type: 'DWord' | 'String';
  data: string;
}

const CONTENT_DELIVERY = 'Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager';
const dword = (key: string, name: string, data: number): HiveValue => ({ key, name, type: 'DWord', data: String(data) });
const contentOff = (name: string): HiveValue => dword(CONTENT_DELIVERY, name, 0);
const EXPLORER_ADVANCED = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced';
const THEME = 'Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';
const RUN = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const EXPLORER_POLICIES = 'Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer';
const RUNONCE = 'Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
/** Ярлык, который установщик GitHub Desktop создаёт на столе при первом входе пользователя: нам он не нужен (на столе только свои ярлыки). */
export const GITHUB_DESKTOP_SHORTCUT = 'GitHub Desktop.lnk';
/** Один раз при первом входе (RunOnce куста Default): ждёт появления ярлыка до ~2 минут и удаляет; окно консоли скрыто. */
const GITHUB_SHORTCUT_CLEANUP = `conhost.exe --headless powershell.exe -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 60; $i++) { $f = Join-Path ([Environment]::GetFolderPath('Desktop')) '${GITHUB_DESKTOP_SHORTCUT}'; if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force; break }; Start-Sleep -Seconds 2 }"`;
const RECYCLE_BIN_USER_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\CLSID\\{645FF040-5081-101B-9F08-00AA002F954E}';

export const DEFAULT_USER_VALUES: readonly HiveValue[] = [
  ...[
    'ContentDeliveryAllowed', 'OemPreInstalledAppsEnabled', 'PreInstalledAppsEnabled', 'PreInstalledAppsEverEnabled', 'SilentInstalledAppsEnabled',
    'SoftLandingEnabled', 'SystemPaneSuggestionsEnabled', 'RotatingLockScreenEnabled', 'RotatingLockScreenOverlayEnabled',
    'SubscribedContentEnabled', 'SubscribedContent-310093Enabled', 'SubscribedContent-338387Enabled', 'SubscribedContent-338388Enabled',
    'SubscribedContent-338389Enabled', 'SubscribedContent-338393Enabled', 'SubscribedContent-353694Enabled', 'SubscribedContent-353696Enabled',
    'SubscribedContent-353698Enabled',
  ].map(contentOff),
  // Тёмная тема системы и приложений (Пуск и панель задач чёрные); цвет акцента не трогаем.
  dword(THEME, 'AppsUseLightTheme', 0),
  dword(THEME, 'SystemUsesLightTheme', 0),
  // Панель задач без лишнего: поиск (только значок, 1), «Представление задач», «Новости и интересы», «Люди», Cortana, Ink, сенсорная клавиатура, «Встреча».
  dword('Software\\Microsoft\\Windows\\CurrentVersion\\Search', 'SearchboxTaskbarMode', 1),
  dword(THEME, 'EnableTransparency', 1),
  dword(EXPLORER_ADVANCED, 'TaskbarGlomLevel', 0),
  dword(EXPLORER_ADVANCED, 'MMTaskbarGlomLevel', 0),
  dword(EXPLORER_ADVANCED, 'TaskbarSmallIcons', 0),
  dword(EXPLORER_ADVANCED, 'ShowTaskViewButton', 0),
  dword('Software\\Microsoft\\Windows\\CurrentVersion\\Feeds', 'ShellFeedsTaskbarViewMode', 2),
  dword(EXPLORER_ADVANCED + '\\People', 'PeopleBand', 0),
  dword(EXPLORER_ADVANCED, 'ShowCortanaButton', 0),
  dword('Software\\Microsoft\\Windows\\CurrentVersion\\PenWorkspace', 'PenWorkspaceButtonDesiredVisibility', 0),
  dword('Software\\Microsoft\\TabletTip\\1.7', 'TipbandDesiredVisibility', 0),
  dword(EXPLORER_POLICIES, 'HideSCAMeetNow', 1),
  // Список программ слева в Пуске скрыт политикой «Remove All Programs list from the Start menu» (режим «свернуть»: пользователь может вернуть в Параметрах).
  dword(EXPLORER_POLICIES, 'NoStartMenuMorePrograms', 1),
  // Фоновые приложения и веб-поиск из панели поиска.
  dword('Software\\Microsoft\\Windows\\CurrentVersion\\BackgroundAccessApplications', 'GlobalUserDisabled', 1),
  dword('Software\\Microsoft\\Windows\\CurrentVersion\\Search', 'BackgroundAppGlobalToggle', 0),
  dword('Software\\Microsoft\\Windows\\CurrentVersion\\Search', 'BingSearchEnabled', 0),
  // Имя Корзины на рабочем столе — «Recycle Bin» (так Проводник хранит переименование, F2 по значку).
  { key: RECYCLE_BIN_USER_KEY, name: '(default)', type: 'String', data: 'Recycle Bin' },
  // Значки панели задач по центру (TaskbarX стартует у каждого пользователя при входе); %…% раскрывается при настройке шаблона.
  { key: RUNONCE, name: 'WorkbayRemoveGitHubDesktopShortcut', type: 'String', data: GITHUB_SHORTCUT_CLEANUP },
  { key: RUN, name: 'TaskbarX', type: 'String', data: '"%ProgramFiles%\\TaskbarX\\TaskbarX.exe" -as=none' },
];

/** Автозапуск, который не нужен новым пользователям (значения в Run куста Default). */
export const DEFAULT_USER_RUN_REMOVED: readonly string[] = ['OneDriveSetup'];

/** Закреплены на панели задач (после Проводника): id программ из TEMPLATE_APPS; ярлык — свой, из «Пуск» всех пользователей. */
const PINNED_TASKBAR_APP_IDS: readonly string[] = ['vscode', 'firefox', 'telegram'];
/** Плитки Пуска как у владельца: маленькие 1x1, широкая панель (8 клеток), группы без названий. Раскладку пользователь может менять. */
const START_TILE_APP_IDS: readonly string[] = ['firefox', 'chrome', 'telegram', 'vlc', '7zip', 'vscode', 'github-desktop'];
/** Системные плитки: подписи берёт сам Windows (по ID программы), своего текста нет. */
const START_TILES_SYSTEM: ReadonlyArray<{ explorer: true } | { appUserModelId: string }> = [
  { explorer: true },
  { appUserModelId: 'windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel' },
  { appUserModelId: 'Microsoft.WindowsStore_8wekyb3d8bbwe!App' },
];
const START_GROUP_CELL_WIDTH = 8;
const START_TILE_SIZE = '1x1';
const START_MENU_DIR = '%ProgramData%\\Microsoft\\Windows\\Start Menu\\Programs';

/** Расширения и протоколы, которые отдаём Firefox как браузеру по умолчанию. */
const HTML_ASSOCIATIONS: readonly string[] = ['.htm', '.html', '.shtml', '.xht', '.xhtml'];
const URL_ASSOCIATIONS: readonly string[] = ['http', 'https'];

/** Каталог обоев в Windows (общий для пользователей). */
export const WALLPAPER_GUEST_DIR = '%SystemRoot%\\Web\\Wallpaper\\Workbay';

/** Каталог курсоров в Windows. */
export const CURSORS_GUEST_DIR = '%SystemRoot%\\Cursors\\Workbay';

/** Firefox: чистый первый запуск (без окна «Welcome»/условий, рекомендаций, телеметрии); браузером по умолчанию он остаётся через ассоциации. */
export const FIREFOX_POLICIES_DIR = '%ProgramFiles%\\Mozilla Firefox\\distribution';
export const FIREFOX_POLICIES = {
  policies: {
    DisableTelemetry: true,
    DisableFirefoxStudies: true,
    DontCheckDefaultBrowser: true,
    OverrideFirstRunPage: '',
    OverridePostUpdatePage: '',
    SkipTermsOfUse: true,
    UserMessaging: { ExtensionRecommendations: false, FeatureRecommendations: false, UrlbarInterventions: false, SkipOnboarding: true, MoreFromMozilla: false, FirefoxLabs: false },
    DisablePocket: true,
    NoDefaultBookmarks: true,
    Homepage: { URL: 'about:home', StartPage: 'homepage' },
    // Английский язык: сайты не видят русский при иностранном IP (status default: пользователь может поменять).
    RequestedLocales: ['en-US'],
    Preferences: { 'intl.accept_languages': { Value: 'en-US, en', Status: 'default' } },
  },
};

/** Chrome: initial_preferences (и master_preferences для старых версий) рядом с chrome.exe. Ярлык на рабочем столе создаём сами (desktopShortcut). */
export const CHROME_APP_DIR = '%ProgramFiles%\\Google\\Chrome\\Application';
export const CHROME_INITIAL_PREFERENCES = {
  distribution: {
    skip_first_run_ui: true,
    suppress_first_run_default_browser_prompt: true,
    suppress_first_run_bubble: true,
    do_not_create_desktop_shortcut: true,
    do_not_create_quick_launch_shortcut: true,
    make_chrome_default: false,
    make_chrome_default_for_user: false,
  },
  browser: { check_default_browser: false },
  intl: { accept_languages: 'en-US,en' },
};
/** Политики Chrome (HKLM). BrowserSignin не трогаем: вход в аккаунт остаётся доступен. */
export const CHROME_POLICY_KEY = 'SOFTWARE\\Policies\\Google\\Chrome';
export const CHROME_POLICIES: Readonly<Record<string, number>> = {
  DefaultBrowserSettingEnabled: 0,
  PromotionalTabsEnabled: 0,
  MetricsReportingEnabled: 0,
  PrivacySandboxPromptEnabled: 0,
  // Поисковик Google задан политикой: при IP из ЕС Chrome иначе показывает экран выбора.
  DefaultSearchProviderEnabled: 1,
};
export const CHROME_STRING_POLICIES: Readonly<Record<string, string>> = {
  DefaultSearchProviderName: 'Google',
  DefaultSearchProviderSearchURL: 'https://www.google.com/search?q={searchTerms}',
  DefaultSearchProviderSuggestURL: 'https://www.google.com/complete/search?output=chrome&q={searchTerms}',
  ApplicationLocaleValue: 'en-US',
};

const q = (text: string): string => {
  if (/[\r\n\u0000]/.test(text) || /[^\x20-\x7e]/.test(text)) throw new Error('Недопустимое значение в скрипте гостя.');
  return `'${text.replace(/'/g, "''")}'`;
};

function appEntry(app: TemplateApp): string {
  const fields = [
    `Id=${q(app.id)}`, `File=${q(app.fileName)}`, `Program=${q('program' in app.guest ? app.guest.program : '')}`, `Args=${q('program' in app.guest ? app.guest.args : '')}`,
    `ExtractTo=${q('extractTo' in app.guest ? app.guest.extractTo : '')}`, `Installed=@(${app.installedPaths.map(q).join(',')})`,
    `RelocateFrom=${q(app.relocate?.from ?? '')}`, `RelocateTo=${q(app.relocate?.to ?? '')}`, `ProgramName=${q(app.installedProgram ?? '')}`, `LinkTarget=${q(app.shortcutTarget ?? '')}`, `IconMask=${q(app.iconFolderMask ?? '')}`, `Shortcut=${q(app.desktopShortcut ?? '')}`, `StartName=${q(app.startMenuName ?? '')}`, `LinkArgs=${q(app.shortcutArguments ?? '')}`,
  ];
  return `  @{ ${fields.join('; ')} }`;
}

const startLink = (path: string): string => `${START_MENU_DIR.replace('%ProgramData%', '%ALLUSERSPROFILE%')}\\${path}.lnk`;

/** Пуск (плитки, без рекламы) и панель задач (Проводник, Firefox, Telegram) новых пользователей: штатный LayoutModification.xml. */
export function buildTaskbarLayoutXml(apps: readonly TemplateApp[] = TEMPLATE_APPS): string {
  const linkOf = (id: string): string | undefined => {
    const path = apps.find((a) => a.id === id)?.startMenuName;
    return path ? startLink(path) : undefined;
  };
  const pinned = PINNED_TASKBAR_APP_IDS.flatMap((id) => {
    const link = linkOf(id);
    return link ? [`        <taskbar:DesktopApp DesktopApplicationLinkPath="${link}" />`] : [];
  });
  const tile = (attrs: string, index: number): string => `        <start:${attrs} Size="${START_TILE_SIZE}" Column="${index % START_GROUP_CELL_WIDTH}" Row="${Math.floor(index / START_GROUP_CELL_WIDTH)}" />`;
  const programTiles = START_TILE_APP_IDS.flatMap((id) => {
    const link = linkOf(id);
    return link ? [`DesktopApplicationTile DesktopApplicationLinkPath="${link}"`] : [];
  }).map(tile);
  const systemTiles = START_TILES_SYSTEM.map((t, index) =>
    tile('explorer' in t ? 'DesktopApplicationTile DesktopApplicationID="Microsoft.Windows.Explorer"' : `Tile AppUserModelID="${t.appUserModelId}"`, index));
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<LayoutModificationTemplate xmlns="http://schemas.microsoft.com/Start/2014/LayoutModification" xmlns:defaultlayout="http://schemas.microsoft.com/Start/2014/FullDefaultLayout" xmlns:start="http://schemas.microsoft.com/Start/2014/StartLayout" xmlns:taskbar="http://schemas.microsoft.com/Start/2014/TaskbarLayout" Version="1">',
    `  <LayoutOptions StartTileGroupCellWidth="${START_GROUP_CELL_WIDTH}" />`,
    '  <DefaultLayoutOverride>',
    '    <StartLayoutCollection>',
    `      <defaultlayout:StartLayout GroupCellWidth="${START_GROUP_CELL_WIDTH}">`,
    '        <start:Group Name="">',
    ...programTiles,
    '        </start:Group>',
    '        <start:Group Name="">',
    ...systemTiles,
    '        </start:Group>',
    '      </defaultlayout:StartLayout>',
    '    </StartLayoutCollection>',
    '  </DefaultLayoutOverride>',
    '  <CustomTaskbarLayoutCollection PinListPlacement="Replace">',
    '    <defaultlayout:TaskbarLayout>',
    '      <taskbar:TaskbarPinList>',
    '        <taskbar:DesktopApp DesktopApplicationID="Microsoft.Windows.Explorer" />',
    ...pinned,
    '      </taskbar:TaskbarPinList>',
    '    </defaultlayout:TaskbarLayout>',
    '  </CustomTaskbarLayoutCollection>',
    '</LayoutModificationTemplate>',
    '',
  ].join('\r\n');
}

export interface GuestScriptOptions {
  /** Имя файла обоев на ISO (wallpaper.jpg / wallpaper.png); нет — стандартные обои. */
  wallpaperName?: string;
  /** Курсоры: файлы (лежат на ISO в папке cursors) и роли реестра; нет — стандартные. */
  cursors?: { files: readonly string[]; roles: ReadonlyArray<{ role: string; file: string }> };
  apps?: readonly TemplateApp[];
  /** lite (по умолчанию) — облегчение и внешний вид; original — только обязательное: программы, ярлыки программ и отчёт. */
  variant?: TemplateVariant;
}

export function buildGuestSetupScript(options: GuestScriptOptions = {}): string {
  const apps = options.apps ?? TEMPLATE_APPS;
  const lite = (options.variant ?? DEFAULT_TEMPLATE_VARIANT) === 'lite';
  const hive = DEFAULT_USER_VALUES.map((v) => `  @{ Key=${q(v.key)}; Name=${q(v.name)}; Type=${q(v.type)}; Data=${q(v.data)} }`).join('\n');
  const htmlIds = HTML_ASSOCIATIONS.map(q).join(',');
  const urlIds = URL_ASSOCIATIONS.map(q).join(',');
  // Обои и курсоры — внешний вид: в «оригинальной» не применяются, даже если файлы лежат в папке данных.
  const wallpaper = lite && options.wallpaperName
    ? [
      `$wall = Join-Path $here ${q(options.wallpaperName)}`,
      'if (Test-Path -LiteralPath $wall) {',
      `  $wdir = Expand ${q(WALLPAPER_GUEST_DIR)}`,
      '  New-Item -ItemType Directory -Force -Path $wdir | Out-Null',
      `  $wfile = Join-Path $wdir ${q(options.wallpaperName)}`,
      '  Copy-Item -LiteralPath $wall -Destination $wfile -Force',
      "  SetHive 'Control Panel\\Desktop' 'Wallpaper' 'String' $wfile",
      "  SetHive 'Control Panel\\Desktop' 'WallpaperStyle' 'String' '10'",
      "  SetHive 'Control Panel\\Desktop' 'TileWallpaper' 'String' '0'",
      '  # The default theme overrides the Default user value: replace the theme pictures too (no policy, the user can still change the wallpaper).',
      '  $wjpg = $wfile',
      "  if ($wfile -notlike '*.jpg') {",
      '    $wjpg = Join-Path $wdir \'wallpaper-theme.jpg\'',
      '    try {',
      "      Add-Type -AssemblyName System.Drawing",
      '      $img = [System.Drawing.Image]::FromFile($wfile)',
      '      $img.Save($wjpg, [System.Drawing.Imaging.ImageFormat]::Jpeg)',
      '      $img.Dispose()',
      "    } catch { Log ('wallpaper jpg conversion failed: ' + $_.Exception.Message); $failed += 'wallpaper-jpg'; $wjpg = $null }",
      '  }',
      '  if ($wjpg) {',
      '    $themePics = @()',
      "    $themePics += Get-Item -LiteralPath (Join-Path $env:SystemRoot 'Web\\Wallpaper\\Windows\\img0.jpg') -ErrorAction SilentlyContinue",
      "    $themePics += Get-ChildItem -Path (Join-Path $env:SystemRoot 'Web\\4K\\Wallpaper\\Windows') -Filter 'img0_*.jpg' -ErrorAction SilentlyContinue",
      '    foreach ($f in $themePics) {',
      '      try {',
      "        & takeown.exe /f $f.FullName | Out-Null",
      "        & icacls.exe $f.FullName /grant '*S-1-5-32-544:F' | Out-Null",
      '        Copy-Item -LiteralPath $wjpg -Destination $f.FullName -Force -ErrorAction Stop',
      "        Log ('theme picture replaced: ' + $f.FullName)",
      "      } catch { Log ('theme picture failed: ' + $f.FullName + ' ' + $_.Exception.Message); $failed += 'wallpaper-theme' }",
      '    }',
      "    $theme = Join-Path $env:SystemRoot 'Resources\\Themes\\aero.theme'",
      '    if (Test-Path -LiteralPath $theme) {',
      '      try {',
      "        & takeown.exe /f $theme | Out-Null",
      "        & icacls.exe $theme /grant '*S-1-5-32-544:F' | Out-Null",
      "        $text = (Get-Content -LiteralPath $theme -Raw) -replace '(?m)^Wallpaper=.*$', ('Wallpaper=' + $wfile)",
      '        Set-Content -LiteralPath $theme -Value $text -Encoding Unicode -ErrorAction Stop',
      "        Log ('aero.theme wallpaper set')",
      "      } catch { Log ('aero.theme failed: ' + $_.Exception.Message); $failed += 'wallpaper-aero-theme' }",
      "    } else { Log 'aero.theme not found' }",
      '  }',
      '  Log (\'wallpaper set: \' + $wfile)',
      "  $hiveReport += ('Wallpaper=' + (Get-ItemProperty -LiteralPath 'Registry::HKEY_USERS\\WBDEF\\Control Panel\\Desktop' -ErrorAction SilentlyContinue).Wallpaper)",
      '} else { Log \'wallpaper file missing on apps disk\'; $failed += \'wallpaper\' }',
    ].join('\r\n')
    : "Log 'no custom wallpaper'";
  const cursors = lite && options.cursors
    ? [
      `$cdir = Join-Path $here ${q(CURSORS_DIR_NAME)}`,
      `$cguest = Expand ${q(CURSORS_GUEST_DIR)}`,
      'if (Test-Path -LiteralPath $cdir) {',
      '  New-Item -ItemType Directory -Force -Path $cguest | Out-Null',
      ...options.cursors.files.map((f) => `  Copy-Item -LiteralPath (Join-Path $cdir ${q(f)}) -Destination $cguest -Force`),
      ...options.cursors.roles.map((r) => `  SetHive 'Control Panel\\Cursors' ${q(r.role)} 'ExpandString' ${q(`${CURSORS_GUEST_DIR}\\${r.file}`)}`),
      "  SetHive 'Control Panel\\Cursors' '(default)' 'String' 'Workbay'",
      "  SetHive 'Control Panel\\Cursors' 'Scheme Source' 'DWord' '1'",
      "  Log ('cursors set: ' + $cguest)",
      "} else { Log 'cursors folder missing on apps disk'; $failed += 'cursors' }",
    ].join('\r\n')
    : "Log 'no custom cursors'";

  return [
    "$ErrorActionPreference = 'Continue'",
    "$log = Join-Path $env:SystemDrive '" + TEMPLATE_SETUP_LOG_NAME + "'",
    "$reportFile = Join-Path $env:SystemDrive 'workbay-report.txt'",
    "function Log($m) { Add-Content -Path $log -Value ('[setup] ' + $m) }",
    'function Expand($p) { [Environment]::ExpandEnvironmentVariables($p) }',
    '# $viaCmd: the program appears only at the first logon of each user, so the link starts it through cmd (variables in the path are expanded when it is clicked).',
    'function MakeLink($place, $target, $viaCmd, $icon, $linkArgs) {',
    '  $lnk = $shell.CreateShortcut($place)',
    '  if ($viaCmd) {',
    "    $lnk.TargetPath = Join-Path $env:SystemRoot 'System32\\cmd.exe'",
    "    $lnk.Arguments = '/c start \"\" \"' + $target + '\"'",
    '    $lnk.WindowStyle = 7',
    "    if ($icon) { $lnk.IconLocation = $icon + ',0' } else { $lnk.IconLocation = $target + ',0' }",
    '  } else {',
    '    $lnk.TargetPath = $target',
    '    if ($linkArgs) { $lnk.Arguments = $linkArgs }',
    '  }',
    '  $lnk.Save()',
    '}',
    'function FirstExisting($list) { foreach ($x in $list) { $e = Expand $x; if (Test-Path -LiteralPath $e) { return $e } }; return $null }',
    "function SetHive($key, $name, $type, $data) {",
    "  $p = 'Registry::HKEY_USERS\\WBDEF\\' + $key",
    "  if (-not (Test-Path -LiteralPath $p)) { New-Item -Path $p -Force | Out-Null }",
    "  if ($type -eq 'DWord') { $data = [int]$data }",
    "  New-ItemProperty -LiteralPath $p -Name $name -Value $data -PropertyType $type -Force | Out-Null",
    "}",
    '$here = Split-Path -Parent $MyInvocation.MyCommand.Path',
    '$failed = @()',
    '$hiveReport = @()',
    '',
    '$apps = @(',
    apps.map(appEntry).join(',\n'),
    ')',
    ...(lite ? ['$hive = @(', hive, ')', `$runRemoved = @(${DEFAULT_USER_RUN_REMOVED.map(q).join(',')})`, `$desktopKept = @(${desktopShortcutsOf(apps).map(q).join(',')})`] : []),
    '',
    `Log ${q('apps selected: ' + apps.map((a) => a.id).join(','))}`,
    '# 1. Programs (silent, from the apps disk).',
    'foreach ($a in $apps) {',
    '  $file = Join-Path $here $a.File',
    "  $prog = $a.Program.Replace('{file}', $file)",
    "  $argl = $a.Args.Replace('{file}', $file)",
    "  Log ('install ' + $a.Id)",
    '  if ($a.ExtractTo) {',
    '    Expand-Archive -LiteralPath $file -DestinationPath (Expand $a.ExtractTo) -Force',
    '  } else {',
    '    $p = Start-Process -FilePath $prog -ArgumentList $argl -Wait -PassThru',
    "    Log ('exit code ' + $p.ExitCode)",
    '    if (@(0, 3010) -notcontains $p.ExitCode) { $failed += $a.Id; continue }',
    '  }',
    '  if ($a.RelocateFrom) {',
    '    $src = Expand $a.RelocateFrom',
    '    $dst = Expand $a.RelocateTo',
    '    Start-Sleep -Seconds 5',
    "    Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -like ($src + '\\*') } | Stop-Process -Force",
    '    New-Item -ItemType Directory -Force -Path $dst | Out-Null',
    "    Copy-Item -Path ($src + '\\*') -Destination $dst -Recurse -Force",
    "    Remove-Item -LiteralPath (Join-Path $dst 'tdata') -Recurse -Force -ErrorAction SilentlyContinue",
    '    # Users (S-1-5-32-545) may modify the folder: the program updates itself without administrator rights.',
    "    & icacls.exe $dst /grant '*S-1-5-32-545:(OI)(CI)M' /T /C | Out-Null",
    "    Log ('relocated to ' + $dst)",
    '  }',
    '  $present = FirstExisting $a.Installed',
    "  if (-not $present -and $a.ProgramName) { $present = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like ($a.ProgramName + '*') } | Select-Object -First 1 }",
    "  if (-not $present) { Log ('missing after install: ' + $a.Id); $failed += $a.Id }",
    '}',
    '',
    '# 2. Own shortcuts: Start menu (tiles and taskbar pins point to them) and desktop; Edge and others removed from the desktop.',
    "$pub = Join-Path $env:PUBLIC 'Desktop'",
    `$startDir = Expand ${q(START_MENU_DIR)}`,
    '$shell = New-Object -ComObject WScript.Shell',
    'foreach ($a in $apps) {',
    '  if (-not $a.Shortcut -and -not $a.StartName) { continue }',
    '  # A per-user program gets a link with variables in the path; the others get the real path.',
    '  if ($a.LinkTarget) { $target = $a.LinkTarget } else { $target = FirstExisting $a.Installed }',
    '  if (-not $target) { continue }',
    '  $places = @()',
    "  if ($a.Shortcut) { $places += (Join-Path $pub ($a.Shortcut + '.lnk')) }",
    "  if ($a.StartName) { $places += (Join-Path $startDir ($a.StartName + '.lnk')) }",
    '  $icon = $null',
    '  if ($a.LinkTarget -and $a.IconMask) {',
    "    foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {",
    '      if ($icon -or -not $root) { continue }',
    "      foreach ($d in (Get-ChildItem -LiteralPath $root -Directory -Filter $a.IconMask -ErrorAction SilentlyContinue)) {",
    "        $exe = Get-ChildItem -LiteralPath $d.FullName -Recurse -Filter '*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1",
    '        if ($exe) { $icon = $exe.FullName; break }',
    '      }',
    '    }',
    "    if ($icon) { Log ('icon for ' + $a.Id + ': ' + $icon) } else { Log ('no icon file for ' + $a.Id) }",
    '  }',
    '  foreach ($place in $places) { MakeLink $place $target ([bool]$a.LinkTarget) $icon $a.LinkArgs }',
    '}',
    ...(lite ? [
      "foreach ($dir in @($pub, (Join-Path $env:SystemDrive 'Users\\Default\\Desktop'))) {",
      "  Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $desktopKept -notcontains $_.BaseName } | Remove-Item -Force",
      '}',
    ] : []),
    '',
    // Дальше — облегчение и внешний вид (только «облегчённая»): браузер по умолчанию, политики браузеров, Пуск и панель задач, обои, курсоры, OneDrive.
    ...(lite ? [
    '# 3. Firefox as the default browser for new users (standard DefaultAppAssociations).',
    "$classes = Get-ChildItem 'HKLM:\\SOFTWARE\\Classes' -ErrorAction SilentlyContinue | ForEach-Object { $_.PSChildName }",
    "$htmlId = $classes | Where-Object { $_ -like 'FirefoxHTML-*' } | Select-Object -First 1",
    "$urlId = $classes | Where-Object { $_ -like 'FirefoxURL-*' } | Select-Object -First 1",
    'if ($htmlId -and $urlId) {',
    "  $xml = Join-Path $env:SystemDrive 'workbay-default-apps.xml'",
    "  $rows = @(); foreach ($e in @(" + htmlIds + ")) { $rows += ('  <Association Identifier=\"' + $e + '\" ProgId=\"' + $htmlId + '\" ApplicationName=\"Firefox\" />') }",
    "  foreach ($e in @(" + urlIds + ")) { $rows += ('  <Association Identifier=\"' + $e + '\" ProgId=\"' + $urlId + '\" ApplicationName=\"Firefox\" />') }",
    "  Set-Content -Path $xml -Encoding UTF8 -Value (@('<?xml version=\"1.0\" encoding=\"UTF-8\"?>', '<DefaultAssociations>') + $rows + @('</DefaultAssociations>'))",
    "  & dism.exe /Online /Import-DefaultAppAssociations:$xml | Out-Null",
    "  if ($LASTEXITCODE -ne 0) { Log ('dism failed ' + $LASTEXITCODE); $failed += 'default-browser' }",
    "} else { Log 'Firefox ProgIds not found'; $failed += 'default-browser' }",
    '',
    '# 3b. Browsers open clean at the first start of a new user (no wizards, prompts or tabs).',
    `$ffDir = Expand ${q(FIREFOX_POLICIES_DIR)}`,
    'if (Test-Path -LiteralPath (Split-Path -Parent $ffDir)) {',
    `  try { New-Item -ItemType Directory -Force -Path $ffDir | Out-Null; Set-Content -LiteralPath (Join-Path $ffDir 'policies.json') -Encoding ASCII -Value ${q(JSON.stringify(FIREFOX_POLICIES))}; Log 'firefox policies written' } catch { Log ('firefox policies failed: ' + $_.Exception.Message); $failed += 'firefox-policies' }`,
    "} else { Log 'Firefox folder missing, policies skipped' }",
    `$chDir = Expand ${q(CHROME_APP_DIR)}`,
    'if (Test-Path -LiteralPath $chDir) {',
    '  try {',
    `    foreach ($n in @('initial_preferences', 'master_preferences')) { Set-Content -LiteralPath (Join-Path $chDir $n) -Encoding ASCII -Value ${q(JSON.stringify(CHROME_INITIAL_PREFERENCES))} }`,
    `    $chPolicy = 'HKLM:\\${CHROME_POLICY_KEY}'`,
    '    New-Item -Path $chPolicy -Force | Out-Null',
    ...Object.entries(CHROME_POLICIES).map(([name, value]) => `    New-ItemProperty -LiteralPath $chPolicy -Name ${q(name)} -Value ${value} -PropertyType DWord -Force | Out-Null`),
    ...Object.entries(CHROME_STRING_POLICIES).map(([name, value]) => `    New-ItemProperty -LiteralPath $chPolicy -Name ${q(name)} -Value ${q(value)} -PropertyType String -Force | Out-Null`),
    "    Log 'chrome first-run preferences and policies written'",
    "  } catch { Log ('chrome preferences failed: ' + $_.Exception.Message); $failed += 'chrome-preferences' }",
    "} else { Log 'Chrome folder missing, preferences skipped' }",
    '',
    '# 4. Taskbar of new users and settings of the Default user hive.',
    "$shellDir = Join-Path $env:SystemDrive 'Users\\Default\\AppData\\Local\\Microsoft\\Windows\\Shell'",
    'New-Item -ItemType Directory -Force -Path $shellDir | Out-Null',
    `Copy-Item -LiteralPath (Join-Path $here ${q(TEMPLATE_APPS_LAYOUT_NAME)}) -Destination $shellDir -Force`,
    "reg load 'HKU\\WBDEF' (Join-Path $env:SystemDrive 'Users\\Default\\NTUSER.DAT') | Out-Null",
    'if ($LASTEXITCODE -eq 0) {',
    "  foreach ($v in $hive) { SetHive $v.Key $v.Name $v.Type (Expand $v.Data) }",
    "  foreach ($n in $runRemoved) { Remove-ItemProperty -LiteralPath 'Registry::HKEY_USERS\\WBDEF\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name $n -ErrorAction SilentlyContinue }",
    wallpaper,
    cursors,
    "  foreach ($v in $hive) { $hiveReport += ($v.Name + '=' + (Get-ItemProperty -LiteralPath ('Registry::HKEY_USERS\\WBDEF\\' + $v.Key) -Name $v.Name -ErrorAction SilentlyContinue).($v.Name)) }",
    '  [gc]::Collect(); Start-Sleep -Seconds 2',
    "  for ($i = 0; $i -lt 5; $i++) { reg unload 'HKU\\WBDEF' 2>&1 | Out-Null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 2 }",
    "} else { Log 'default user hive not loaded'; $failed += 'default-hive' }",
    '',
    '# 5. OneDrive.',
    "$od = Join-Path $env:SystemRoot 'SysWOW64\\OneDriveSetup.exe'",
    "if (-not (Test-Path -LiteralPath $od)) { $od = Join-Path $env:SystemRoot 'System32\\OneDriveSetup.exe' }",
    "if (Test-Path -LiteralPath $od) { Start-Process -FilePath $od -ArgumentList '/uninstall' -Wait }",
    '',
    ] : []),
    '# 6. Report (goes to the host through COM1).',
    '$r = @()',
    "$r += '=== APPX (all users)'; $r += (Get-AppxPackage -AllUsers | ForEach-Object { $_.Name } | Sort-Object -Unique)",
    "$r += '=== APPX PROVISIONED'; $r += (Get-AppxProvisionedPackage -Online | ForEach-Object { $_.DisplayName } | Sort-Object)",
    "$r += '=== PROGRAMS'; $r += (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName } | ForEach-Object { $_.DisplayName + ' ' + $_.DisplayVersion } | Sort-Object -Unique)",
    "$r += '=== DEFAULT ASSOCIATIONS (dism)'; $r += (& dism.exe /Online /Get-DefaultAppAssociations | Select-String -Pattern 'http|\\.htm')",
    "$r += '=== PROGRAM FOLDERS'; $r += (Get-ChildItem -LiteralPath $env:ProgramFiles, ${env:ProgramFiles(x86)} -ErrorAction SilentlyContinue | ForEach-Object { $_.Name } | Sort-Object)",
    "$r += '=== SERVICES'; foreach ($s in 'DiagTrack','dmwappushservice','wuauserv') { $svc = Get-Service -Name $s -ErrorAction SilentlyContinue; if ($svc) { $r += ($s + ' ' + $svc.Status + ' ' + $svc.StartType) } }",
    "$r += '=== DESKTOP'; foreach ($f in (Get-ChildItem -LiteralPath $pub -ErrorAction SilentlyContinue)) { $t = ''; if ($f.Extension -eq '.lnk') { $t = $shell.CreateShortcut($f.FullName).TargetPath }; $r += ($f.Name + ' -> ' + $t) }",
    "$r += '=== DEFAULT USER HIVE (read back before unload)'; $r += $hiveReport",
    "$r += '=== WINDOWS UPDATE POLICY'; $r += (Get-ItemProperty 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU' -ErrorAction SilentlyContinue | Out-String).Trim()",
    `$r += ${q('=== APPS SELECTED: ' + apps.map((a) => a.id).join(','))}`,
    "$r += '=== FAILED: ' + ($failed -join ',')",
    '$r | Out-File -FilePath $reportFile -Encoding ascii',
    'if ($failed.Count -gt 0) { Log (\'FAILED: \' + ($failed -join \',\')); exit 1 }',
    "Log 'setup done'",
    'exit 0',
    '',
  ].join('\n').replace(/\r?\n/g, '\r\n');
}
