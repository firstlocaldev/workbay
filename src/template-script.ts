import { TEMPLATE_APPS_SCRIPT_NAME, TEMPLATE_SETUP_LOG_NAME, TEMPLATE_SYSPREP_MARKER } from './constants.ts';
import { DEFAULT_TEMPLATE_VARIANT, type TemplateVariant } from './windows-choice.ts';

/**
 * Скрипт, который VirtualBox запускает в шаблоне при первом входе (--post-install-template):
 * только встроенные средства Windows. Отключает телеметрию, рекламу, Cortana и автообновления, убирает предустановленные
 * приложения магазина, ставит программы с подключённого ISO «приложения» (скрипт template-guest-script.ts) и запускает
 * sysprep /generalize, после чего ВМ выключается. Ничего не скачивает: у шаблона нет сети, установщики приносит хост.
 */

type RegistryPolicy = readonly [key: string, name: string, value: number];

const WINDOWS_UPDATE_POLICY = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate';

const LIGHTEN_POLICIES: readonly RegistryPolicy[] = [
  // Телеметрия и обратная связь.
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\DataCollection', 'AllowTelemetry', 0],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\DataCollection', 'DoNotShowFeedbackNotifications', 1],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Windows Error Reporting', 'Disabled', 1],
  // Реклама, «рекомендации», предустановки магазина.
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\AdvertisingInfo', 'DisabledByGroupPolicy', 1],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CloudContent', 'DisableWindowsConsumerFeatures', 1],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CloudContent', 'DisableSoftLanding', 1],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CloudContent', 'DisableWindowsSpotlightFeatures', 1],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CloudContent', 'DisableCloudOptimizedContent', 1],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CloudContent', 'DisableTailoredExperiencesWithDiagnosticData', 1],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\System', 'EnableActivityFeed', 0],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\System', 'PublishUserActivities', 0],
  // Фоновые приложения (2 = запретить), «Встреча» на панели задач, ярлык Edge на рабочем столе.
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\AppPrivacy', 'LetAppsRunInBackground', 2],
  ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'HideSCAMeetNow', 1],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\EdgeUpdate', 'CreateDesktopShortcutDefault', 0],
  // Пуск без списка всех приложений (только плитки).
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Explorer', 'NoStartMenuMorePrograms', 1],
  // Cortana, веб-поиск в меню «Пуск», новости.
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Windows Search', 'AllowCortana', 0],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Windows Search', 'DisableWebSearch', 1],
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Windows Feeds', 'EnableFeeds', 0],
  // OneDrive.
  ['HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\OneDrive', 'DisableFileSyncNGSC', 1],
];

/** Нужны в обоих вариантах: перезагрузка посреди сборки сорвала бы установку и sysprep. Обновления Windows не выключены: без автоустановки и автоперезагрузки, только по кнопке (AUOptions 2 = уведомлять). */
const REQUIRED_POLICIES: readonly RegistryPolicy[] = [
  [`${WINDOWS_UPDATE_POLICY}\\AU`, 'NoAutoUpdate', 0],
  [`${WINDOWS_UPDATE_POLICY}\\AU`, 'AUOptions', 2],
  [`${WINDOWS_UPDATE_POLICY}\\AU`, 'NoAutoRebootWithLoggedOnUsers', 1],
];

const DISABLED_SERVICES: readonly string[] = ['DiagTrack', 'dmwappushservice'];

const DISABLED_TASKS: readonly string[] = [
  '\\Microsoft\\Windows\\Application Experience\\Microsoft Compatibility Appraiser',
  '\\Microsoft\\Windows\\Application Experience\\ProgramDataUpdater',
  '\\Microsoft\\Windows\\Customer Experience Improvement Program\\Consolidator',
  '\\Microsoft\\Windows\\Customer Experience Improvement Program\\UsbCeip',
  '\\Microsoft\\Windows\\Feedback\\Siuf\\DmClient',
];

/** Приложения магазина, которые убираем (по началу имени пакета). Сам магазин и системные библиотеки не трогаем. */
export const REMOVED_APP_PACKAGES: readonly string[] = [
  'Microsoft.BingNews', 'Microsoft.BingWeather', 'Microsoft.GetHelp', 'Microsoft.Getstarted', 'Microsoft.Microsoft3DViewer',
  'Microsoft.MicrosoftOfficeHub', 'Microsoft.MicrosoftSolitaireCollection', 'Microsoft.MixedReality.Portal', 'Microsoft.Office.OneNote',
  'Microsoft.People', 'Microsoft.SkypeApp', 'Microsoft.Wallet', 'Microsoft.WindowsFeedbackHub', 'Microsoft.WindowsMaps',
  'Microsoft.Xbox', 'Microsoft.GamingApp', 'Microsoft.YourPhone', 'Microsoft.ZuneMusic', 'Microsoft.ZuneVideo',
  'Microsoft.549981C3F5F10', 'Microsoft.Todos', 'Microsoft.PowerAutomateDesktop', 'Clipchamp', 'MicrosoftTeams',
  'Microsoft.WindowsCommunicationsApps', 'Microsoft.Messaging', 'Microsoft.OneConnect', 'Microsoft.Print3D', 'Microsoft.MSPaint',
  'Microsoft.BingSearch', 'Microsoft.BingFinance', 'Microsoft.BingSports', 'Microsoft.News', 'MicrosoftWindows.Client.WebExperience',
  'king.com', 'SpotifyAB', 'Facebook', 'BytedancePte', 'Disney', 'AmazonVideo', 'NetflixInc', 'Twitter', 'LinkedIn',
];

/**
 * Одна строка PowerShell без двойных кавычек и процентов: безопасно вкладывается в cmd внутрь «…».
 * Сначала снимается заготовка (для новых пользователей), затем установленные пакеты.
 */
export function removeAppsCommand(): string {
  const list = REMOVED_APP_PACKAGES.map((name) => `'${name}'`).join(',');
  const script = [
    `$names=@(${list});`,
    `function Hit($n){foreach($x in $names){if($n -like ($x+'*')){return $true}};return $false};`,
    `Get-AppxProvisionedPackage -Online | Where-Object { Hit $_.DisplayName } | ForEach-Object { Remove-AppxProvisionedPackage -Online -PackageName $_.PackageName | Out-Null };`,
    `Get-AppxPackage -AllUsers | Where-Object { Hit $_.Name } | ForEach-Object { Remove-AppxPackage -Package $_.PackageFullName -AllUsers -ErrorAction SilentlyContinue };`,
  ].join(' ');
  return `powershell -NoProfile -ExecutionPolicy Bypass -Command "${script}"`;
}

const SYSPREP_TASK = 'WORKBAY Sysprep';
const SYSPREP_DELAY_SECONDS = 60;
/** Файлы ответов установки: если остались, Windows на клонах взяла бы их раньше файла с диска профиля. */
const LEFTOVER_ANSWER_FILES: readonly string[] = [
  '%SystemRoot%\\Panther\\unattend.xml',
  '%SystemRoot%\\Panther\\Unattend\\unattend.xml',
  '%SystemRoot%\\Panther\\autounattend.xml',
  '%SystemRoot%\\System32\\Sysprep\\unattend.xml',
  '%SystemDrive%\\unattend.xml',
  '%SystemDrive%\\autounattend.xml',
];

const LOG = '%WORKBAY_LOG%';
const POWER_OFF_COMMAND = ['shut', 'down /s /t 10 /f'].join('');

/**
 * Содержимое postinstall.cmd (строки CRLF). Без пользовательских данных: скрипт один для всех шаблонов одного варианта.
 * Обязательное (обновления без перезагрузок, программы, sysprep) — в обоих вариантах; «облегчение» (телеметрия, реклама, службы,
 * приложения магазина) — только в «облегчённой»: «оригинальная» остаётся Windows как от Microsoft.
 */
export function buildTemplatePostInstallScript(variant: TemplateVariant = DEFAULT_TEMPLATE_VARIANT): string {
  const lines: string[] = [
    '@echo off',
    'rem Workbay: подготовка шаблона Windows. Запускает VirtualBox при первом входе.',
    'set WORKBAY_LOG=%SystemDrive%\\workbay-postinstall.log',
    `echo *** started >> ${LOG}`,
    '',
    'rem Автообновления без перезагрузок (нужно для сборки).',
  ];
  const registry = (policies: readonly RegistryPolicy[]): void => {
    for (const [key, name, value] of policies) lines.push(`reg add "${key}" /v ${name} /t REG_DWORD /d ${value} /f >> ${LOG} 2>&1`);
  };
  registry(REQUIRED_POLICIES);
  if (variant === 'lite') {
    lines.push('', 'rem Облегчение: телеметрия, реклама, Cortana (политики Windows), службы и задачи слежения.');
    registry(LIGHTEN_POLICIES);
    for (const service of DISABLED_SERVICES) lines.push(`sc config ${service} start= disabled >> ${LOG} 2>&1`);
    for (const task of DISABLED_TASKS) lines.push(`schtasks /change /tn "${task}" /disable >> ${LOG} 2>&1`);
    lines.push('', 'rem Предустановленные приложения магазина.', `${removeAppsCommand()} >> ${LOG} 2>&1`);
  }
  lines.push(
    '',
    'rem Программы, ярлыки, браузер по умолчанию: скрипт лежит на ISO «приложения» (диск ищем по имени файла).',
    'set WORKBAY_APPS=',
    `for %%D in (C D E F G H I J K L M N O P Q R S T U V W X Y Z) do if exist %%D:\\${TEMPLATE_APPS_SCRIPT_NAME} set WORKBAY_APPS=%%D:`,
    `if "%WORKBAY_APPS%"=="" echo *** apps disk not found >> ${LOG}`,
    'if "%WORKBAY_APPS%"=="" goto :failed',
    `powershell -NoProfile -ExecutionPolicy Bypass -File "%WORKBAY_APPS%\\${TEMPLATE_APPS_SCRIPT_NAME}" >> ${LOG} 2>&1`,
    'set WB_RC=%errorlevel%',
    `type %SystemDrive%\\${TEMPLATE_SETUP_LOG_NAME} >> ${LOG} 2>&1`,
    'if not "%WB_RC%"=="0" goto :failed',
    'type %SystemDrive%\\workbay-report.txt > COM1',
    '',
    'rem Обобщение: сначала убираем файлы ответов установки, потом sysprep запускается отдельной задачей,',
    'rem чтобы этот скрипт и первый вход успели завершиться (sysprep нельзя запускать из незавершённой настройки).',
  );
  for (const file of LEFTOVER_ANSWER_FILES) lines.push(`del /f /q "${file}" >> ${LOG} 2>&1`);
  lines.push(
    `echo ${TEMPLATE_SYSPREP_MARKER} > COM1`,
    `schtasks /create /tn "${SYSPREP_TASK}" /ru SYSTEM /sc once /st 23:59 /f /tr "cmd /c ping -n ${SYSPREP_DELAY_SECONDS} 127.0.0.1 >nul & %SystemRoot%\\System32\\Sysprep\\sysprep.exe /generalize /oobe /shutdown /quiet" >> ${LOG} 2>&1`,
    `schtasks /run /tn "${SYSPREP_TASK}" >> ${LOG} 2>&1`,
    `echo *** done >> ${LOG}`,
    'exit /b 0',
    '',
    'rem Что-то не встало: метку sysprep не пишем (хост увидит, что шаблон не готов), отчёт и журнал отдаём в COM1 и гасим ВМ.',
    ':failed',
    `echo *** failed >> ${LOG}`,
    'if exist %SystemDrive%\\workbay-report.txt type %SystemDrive%\\workbay-report.txt > COM1',
    `type ${LOG} > COM1`,
    POWER_OFF_COMMAND,
    'exit /b 1',
    '',
  );
  return lines.join('\r\n');
}
