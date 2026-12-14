import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  VBOX_DOWNLOAD_HOST, VBOX_INSTALLER_ARGS, VBOX_INSTALLER_DIR_NAME, VBOX_LATEST_URL, VBOX_REQUIRED_MAJOR_VERSION,
  VCREDIST_ARGS, VCREDIST_FILE_NAME, VCREDIST_URL,
} from './constants.ts';
import { ProfileError } from './errors.ts';

/** Код Windows «операция отменена пользователем» (окно «Разрешить внесение изменений?» закрыто кнопкой «Нет»). */
export const EXIT_CANCELLED = 1223;
/** Установка прошла, но Windows просит перезагрузку. */
export const EXIT_REBOOT_REQUIRED = 3010;
/** Коды установщика Visual C++: «уже стоит более новая версия» — это успех; 1641 — установка прошла, перезагрузка запущена. */
export const EXIT_NEWER_INSTALLED = 1638;
export const EXIT_REBOOT_STARTED = 1641;
const ELEVATED_INSTALL_TIMEOUT_MS = 20 * 60_000;

export interface VBoxInstallerDeps {
  /** Папка данных Workbay: установщик лежит там только на время установки. */
  home: string;
  /** VirtualBox уже стоит и подходит (тогда ничего не скачиваем и не запускаем). */
  isReady: () => Promise<boolean>;
  /** Текст по зашитому https-адресу официального сервера. */
  fetchText: (url: string) => Promise<string>;
  download: (url: string, destination: string) => Promise<void>;
  verifySha256: (file: string, expected: string) => Promise<void>;
  /** Подпись Windows (Authenticode) действительна и издатель — Oracle. */
  isSignedByOracle: (file: string) => Promise<boolean>;
  /** Запуск от администратора (один запрос Windows «Да»); возвращает код выхода установщика. */
  runElevated: (file: string, args: readonly string[]) => Promise<number>;
  /**
   * Visual C++ Redistributable (x64) нужен самому VirtualBox. Оба поля заданы — перед VirtualBox ставится и он (адрес Microsoft зашит,
   * подпись Microsoft проверяется). Не заданы — шаг пропускается.
   */
  isVcRuntimeInstalled?: () => Promise<boolean>;
  isSignedByMicrosoft?: (file: string) => Promise<boolean>;
  progress?: (line: string) => void;
}

/** Адрес и имя установщика строятся только из проверенной версии и проверенного имени: ничего «чужого» в адрес не попадает. */
export interface InstallerSource {
  version: string;
  fileName: string;
  url: string;
  sha256: string;
}

const VERSION_PATTERN = /^(\d{1,2})\.(\d{1,3})\.(\d{1,3})$/;
const SUM_LINE = /^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/;

export function parseLatestVersion(text: string): string {
  const version = text.trim();
  const match = VERSION_PATTERN.exec(version);
  if (!match || Number(match[1]) !== VBOX_REQUIRED_MAJOR_VERSION) {
    throw new ProfileError('vbox-download', 'Официальный сайт VirtualBox вернул неожиданную версию. Скачайте VirtualBox 7 вручную с virtualbox.org.');
  }
  return version;
}

/** Из файла SHA256SUMS официального сервера: установщик для Windows этой версии и его сумма. */
export function findWindowsInstaller(version: string, sums: string): InstallerSource {
  const namePattern = new RegExp(`^VirtualBox-${version.replaceAll('.', '\\.')}-\\d{1,8}-Win\\.exe$`);
  for (const line of sums.split(/\r?\n/)) {
    const match = SUM_LINE.exec(line);
    if (match && namePattern.test(match[2] as string)) {
      const fileName = match[2] as string;
      return { version, fileName, url: `https://${VBOX_DOWNLOAD_HOST}/virtualbox/${version}/${fileName}`, sha256: (match[1] as string).toLowerCase() };
    }
  }
  throw new ProfileError('vbox-download', 'На сайте VirtualBox не нашёлся установщик для Windows. Скачайте VirtualBox 7 вручную с virtualbox.org.');
}

/**
 * Ставит VirtualBox: версия и контрольная сумма — с официального сервера Oracle, затем сумма файла и цифровая подпись Oracle
 * (Windows), и только потом запуск. Любая проверка не прошла — установщик не запускается и удаляется.
 */
export class VBoxInstaller {
  private readonly deps: VBoxInstallerDeps;

  constructor(deps: VBoxInstallerDeps) {
    this.deps = deps;
  }

  /** Итог — сообщение для человека. */
  async install(): Promise<string> {
    const say = this.deps.progress ?? (() => undefined);
    if (await this.deps.isReady()) return 'VirtualBox уже установлен.';

    say('Узнаю последнюю версию VirtualBox на официальном сайте…');
    const version = parseLatestVersion(await this.deps.fetchText(VBOX_LATEST_URL));
    const source = findWindowsInstaller(version, await this.deps.fetchText(`https://${VBOX_DOWNLOAD_HOST}/virtualbox/${version}/SHA256SUMS`));

    const dir = path.join(path.resolve(this.deps.home), VBOX_INSTALLER_DIR_NAME);
    const file = path.join(dir, source.fileName);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    try {
      const vcNeedsReboot = await this.ensureVcRuntime(dir);
      say(`Скачиваю VirtualBox ${version} (около 110 МБ)…`);
      await this.deps.download(source.url, file);
      say('Проверяю контрольную сумму и подпись Oracle…');
      await this.deps.verifySha256(file, source.sha256);
      if (!(await this.deps.isSignedByOracle(file))) {
        throw new ProfileError('vbox-signature', 'У скачанного установщика нет действительной подписи Oracle. Он не запущен. Скачайте VirtualBox вручную с virtualbox.org.');
      }
      say('Запускаю установку. Windows спросит разрешение — нажмите «Да».');
      const code = await this.deps.runElevated(file, VBOX_INSTALLER_ARGS);
      if (code === EXIT_CANCELLED) throw new ProfileError('vbox-cancelled', 'Установка отменена: в окне Windows нужно нажать «Да». Нажмите кнопку установки ещё раз.');
      if (code !== 0 && code !== EXIT_REBOOT_REQUIRED) throw new ProfileError('vbox-install-failed', `Установщик VirtualBox завершился с ошибкой (код ${code}). Установите VirtualBox вручную с virtualbox.org.`);
      if (!(await this.deps.isReady())) {
        throw new ProfileError('vbox-install-failed', 'Установка закончилась, но VirtualBox не найден. Перезагрузите компьютер и откройте Workbay снова.');
      }
      return code === EXIT_REBOOT_REQUIRED || vcNeedsReboot
        ? `VirtualBox ${version} установлен. Windows просит перезагрузку — перезагрузите компьютер и откройте Workbay снова.`
        : `VirtualBox ${version} установлен.`;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Visual C++ Redistributable: нет на компьютере — скачать у Microsoft, проверить подпись, поставить тихо. Возвращает true, если нужна перезагрузка. */
  private async ensureVcRuntime(dir: string): Promise<boolean> {
    const { isVcRuntimeInstalled, isSignedByMicrosoft } = this.deps;
    if (!isVcRuntimeInstalled || !isSignedByMicrosoft || (await isVcRuntimeInstalled())) return false;
    const say = this.deps.progress ?? (() => undefined);
    const file = path.join(dir, VCREDIST_FILE_NAME);
    say('Скачиваю компонент Microsoft Visual C++ (нужен VirtualBox)…');
    await this.deps.download(VCREDIST_URL, file);
    say('Проверяю подпись Microsoft…');
    if (!(await isSignedByMicrosoft(file))) {
      throw new ProfileError('vcredist-signature', 'У скачанного компонента Visual C++ нет действительной подписи Microsoft. Он не запущен. Установите «Visual C++ Redistributable x64» вручную с microsoft.com.');
    }
    say('Устанавливаю компонент Visual C++. Windows спросит разрешение — нажмите «Да».');
    const code = await this.deps.runElevated(file, VCREDIST_ARGS);
    if (code === EXIT_CANCELLED) throw new ProfileError('vbox-cancelled', 'Установка отменена: в окне Windows нужно нажать «Да». Нажмите кнопку установки ещё раз.');
    if (code !== 0 && code !== EXIT_REBOOT_REQUIRED && code !== EXIT_NEWER_INSTALLED && code !== EXIT_REBOOT_STARTED) {
      throw new ProfileError('vcredist-failed', `Не удалось установить компонент Visual C++ (код ${code}). Установите «Visual C++ Redistributable x64» вручную с microsoft.com и повторите.`);
    }
    return code === EXIT_REBOOT_REQUIRED || code === EXIT_REBOOT_STARTED;
  }
}

const VC_RUNTIME_KEY = 'HKLM\\SOFTWARE\\Microsoft\\VisualStudio\\14.0\\VC\\Runtimes\\X64';

/** Стоит ли Visual C++ Redistributable 2015–2022 (x64): ключ в реестре Windows, значение Installed = 1. Не определилось — считаем, что нет. */
export function isVcRuntimeInstalled(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', VC_RUNTIME_KEY, '/v', 'Installed'], { shell: false, windowsHide: true, timeout: 15_000 }, (error, stdout) => {
      resolve(!error && /Installed\s+REG_DWORD\s+0x1\b/i.test(stdout));
    });
  });
}

const READ_STDIN = '[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))|ConvertFrom-Json';

// Путь и параметры приходят только через stdin (JSON в base64), в текст скрипта не вставляются. Отказ в окне Windows — код 1223.
// hidden — запущенная от администратора программа без видимого окна (для служебных команд; установщики показывают своё окно).
const ELEVATED_SCRIPT =
  `$d=${READ_STDIN}; try { $s=@{FilePath=$d.path;ArgumentList=$d.args;Verb='RunAs';Wait=$true;PassThru=$true;ErrorAction='Stop'}; if ($d.hidden) { $s.WindowStyle='Hidden' }; $p=Start-Process @s; exit $p.ExitCode } ` +
  `catch { exit ${EXIT_CANCELLED} }`;

/** Запуск файла от администратора через Windows (окно «Разрешить внесение изменений?»). */
export function runElevated(file: string, args: readonly string[], options: { hidden?: boolean } = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const stdin = Buffer.from(JSON.stringify({ path: file, args: [...args], hidden: options.hidden === true }), 'utf8').toString('base64');
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ELEVATED_SCRIPT],
      { shell: false, windowsHide: true, timeout: ELEVATED_INSTALL_TIMEOUT_MS },
      (error) => {
        if (!error) return resolve(0);
        const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
        if (typeof code === 'number') return resolve(code);
        reject(new ProfileError('vbox-install-failed', 'Не удалось запустить установщик VirtualBox.'));
      },
    );
    child.stdin?.end(stdin);
  });
}
