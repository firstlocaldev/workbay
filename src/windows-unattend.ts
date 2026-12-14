import { FIRST_BOOT_SCRIPT_NAME, TEMPLATE_BUILD_USER, WINDOWS_COMPUTER_NAME_MAX_LENGTH, WINDOWS_USER_NAME_MAX_LENGTH } from './constants.ts';
import { ProfileError } from './errors.ts';
import type { Profile } from './profile.ts';
import { layoutsFor } from './keyboard-layouts.ts';
import { regionForCountry, windowsTimeZone } from './windows-locale.ts';

/** Что Windows профиля получает при первом запуске. */
export interface FirstBootSettings {
  computerName: string;
  userName: string;
  /** BCP 47, например «de-DE»: формат и системная локаль (раскладки — только из keyboardLayouts, не от страны прокси). */
  locale: string;
  /** Имя пояса Windows («W. Europe Standard Time»). */
  timeZone: string;
  geoId: number;
  /** Раскладки клавиатуры (id из keyboard-layouts); нет — английская и русская. */
  keyboardLayouts?: readonly string[];
}

const COMPUTER_NAME = /^[A-Z0-9][A-Z0-9-]*$/;
const USER_NAME = /^[A-Za-z][A-Za-z0-9]*$/;
const LOCALE = /^[a-z]{2,3}-[A-Z]{2}$/;
const TIME_ZONE = /^[A-Za-z0-9 ().,+-]{1,64}$/;
/** Имена, которые нельзя занимать: встроенные учётные записи и временный пользователь шаблона (его удаляет первый вход). */
const RESERVED_USER_NAMES = new Set(['administrator', 'guest', 'defaultaccount', 'wdagutilityaccount', TEMPLATE_BUILD_USER.toLowerCase()]);
const MAX_GEO_ID = 99999;
const LOGON_COUNT_UNLIMITED = 999_999_999;
const NAMESPACE = 'urn:schemas-microsoft-com:unattend';
const COMPONENT_ATTRIBUTES = 'processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS"';

export function xmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** Настройки из профиля: имя ПК и пользователь — из его отпечатка, язык/пояс/регион — из страны прокси. */
export function firstBootSettingsFor(profile: Profile): FirstBootSettings {
  const region = regionForCountry(profile.country);
  return {
    computerName: profile.fingerprint.computerName,
    userName: profile.fingerprint.userName,
    locale: region.locale,
    timeZone: windowsTimeZone(profile.timezone),
    geoId: region.geoId,
    ...(profile.keyboardLayouts ? { keyboardLayouts: profile.keyboardLayouts } : {}),
  };
}

function assertSettings(s: FirstBootSettings): void {
  const bad = (what: string): never => {
    throw new ProfileError('bad-value', `Недопустимое значение для Windows профиля: ${what}.`);
  };
  if (s.computerName.length > WINDOWS_COMPUTER_NAME_MAX_LENGTH || !COMPUTER_NAME.test(s.computerName) || /^\d+$/.test(s.computerName)) bad('имя компьютера');
  if (s.userName.length > WINDOWS_USER_NAME_MAX_LENGTH || !USER_NAME.test(s.userName) || RESERVED_USER_NAMES.has(s.userName.toLowerCase())) bad('имя пользователя');
  if (!LOCALE.test(s.locale)) bad('язык');
  if (!TIME_ZONE.test(s.timeZone)) bad('часовой пояс');
  if (!Number.isInteger(s.geoId) || s.geoId < 1 || s.geoId > MAX_GEO_ID) bad('регион');
}

function international(s: FirstBootSettings): string {
  const locale = xmlEscape(s.locale);
  return `      <component name="Microsoft-Windows-International-Core" ${COMPONENT_ATTRIBUTES}>
        <InputLocale>${xmlEscape(layoutsFor(s.keyboardLayouts).map((layout) => layout.tip).join(";"))}</InputLocale>
        <SystemLocale>${locale}</SystemLocale>
        <UserLocale>${locale}</UserLocale>
      </component>`;
}

function command(order: number, description: string, line: string): string {
  return `          <SynchronousCommand wcm:action="add">
            <Order>${order}</Order>
            <Description>${xmlEscape(description)}</Description>
            <CommandLine>${xmlEscape(line)}</CommandLine>
          </SynchronousCommand>`;
}

/**
 * Файл ответов первого запуска клона шаблона (Unattend.xml в корне ISO).
 * specialize: имя ПК и пояс — до первого входа; oobeSystem: пропуск всех вопросов, учётная запись профиля с автовходом
 * (без пароля: вход только с консоли ВМ). Первый вход убирает временного пользователя шаблона, ставит регион и выключает ВМ —
 * после этого хост берёт снимок «clean».
 */
export function buildFirstBootAnswerFile(settings: FirstBootSettings): string {
  assertSettings(settings);
  const computerName = xmlEscape(settings.computerName);
  const userName = xmlEscape(settings.userName);
  const timeZone = xmlEscape(settings.timeZone);
  const commands = [
    command(1, 'Remove template user', `net user ${TEMPLATE_BUILD_USER} /delete`),
    command(2, 'Remove template profile folder', `cmd /c rd /s /q %SystemDrive%\\Users\\${TEMPLATE_BUILD_USER}`),
    command(3, 'Apply profile identity', `cmd /c for %d in (D E F G H I J K) do @if exist %d:\\${FIRST_BOOT_SCRIPT_NAME} powershell -NoProfile -ExecutionPolicy Bypass -File %d:\\${FIRST_BOOT_SCRIPT_NAME}`),
    command(4, 'First start done, power off', 'shutdown /s /t 20'),
  ].join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="${NAMESPACE}" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
  <settings pass="specialize">
    <component name="Microsoft-Windows-Shell-Setup" ${COMPONENT_ATTRIBUTES}>
      <ComputerName>${computerName}</ComputerName>
      <TimeZone>${timeZone}</TimeZone>
    </component>
${international(settings)}
  </settings>
  <settings pass="oobeSystem">
${international(settings)}
    <component name="Microsoft-Windows-Shell-Setup" ${COMPONENT_ATTRIBUTES}>
      <TimeZone>${timeZone}</TimeZone>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Name>${userName}</Name>
            <DisplayName>${userName}</DisplayName>
            <Password>
              <Value></Value>
              <PlainText>true</PlainText>
            </Password>
            <Group>Administrators</Group>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>
      <AutoLogon>
        <Enabled>true</Enabled>
        <Username>${userName}</Username>
        <LogonCount>${LOGON_COUNT_UNLIMITED}</LogonCount>
        <Password>
          <Value></Value>
          <PlainText>true</PlainText>
        </Password>
      </AutoLogon>
      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <NetworkLocation>Work</NetworkLocation>
        <ProtectYourPC>3</ProtectYourPC>
        <SkipMachineOOBE>true</SkipMachineOOBE>
        <SkipUserOOBE>true</SkipUserOOBE>
      </OOBE>
      <FirstLogonCommands>
${commands}
      </FirstLogonCommands>
    </component>
  </settings>
</unattend>
`;
}

