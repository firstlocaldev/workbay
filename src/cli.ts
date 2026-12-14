import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { PROXY_URL_ENV } from './constants.ts';
import { runAppCommand } from './app-main.ts';
import { consoleProxyPromptIo } from './console-input.ts';
import { ProfileError } from './errors.ts';
import type { Profile } from './profile.ts';
import { ProfileService, countryName, type ServiceDeps } from './profile-service.ts';
import type { ProxyProbe } from './proxy-probe.ts';
import { promptProxy, type ProxyChoice } from './proxy-prompt.ts';
import { createServiceDeps } from './real-deps.ts';
import { TEMPLATE_VARIANT_LABELS, type TemplateVariant } from './windows-choice.ts';

export type Command =
  | { kind: 'help' }
  | { kind: 'list' }
  | { kind: 'check'; target: string }
  | { kind: 'template'; iso: string; apps?: string[]; variant?: TemplateVariant }
  | { kind: 'create'; name: string; drive?: string }
  | { kind: 'start'; target: string }
  | { kind: 'stop'; target: string; force: boolean }
  | { kind: 'reset'; target: string; yes: boolean }
  | { kind: 'delete'; target: string; yes: boolean };

export interface CliDeps extends ServiceDeps {
  confirm: (question: string) => Promise<boolean>;
  /** Прокси из переменной окружения: так пароль не попадает в командную строку. Нет — прокси спрашивают в консоли. */
  defaultProxyUrl?: string | undefined;
  /** Диалог ввода прокси (пароль скрыт). */
  promptProxy: () => Promise<ProxyChoice>;
}

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;
const HELP_FLAGS = new Set(['help', '--help', '-h']);
const YES_FLAGS = ['--yes', '-y'];
const FORCE_FLAGS = ['--force'];
const DRIVE_FLAG_PREFIX = '--drive=';
const APPS_FLAG_PREFIX = '--apps=';
const VARIANT_FLAG_PREFIX = '--variant=';
const YES_ANSWERS = new Set(['да', 'д', 'y', 'yes']);

const USAGE = [
  'Workbay: профили в изолированных виртуальных машинах.',
  '',
  'Команды:',
  '  template <путь к ISO> [--apps=id,id]  один раз: подготовить шаблон Windows 10 из вашего ISO (30–40 минут);',
  '                          --apps — какие программы поставить (без параметра — набор «Обычный»);',
  '                          --variant=lite|original — «Облегчённая» (по умолчанию: вырезано лишнее, тёмная тема) или «Оригинальная» (Windows как от Microsoft)',
  '  create <имя> [--drive=D]  создать профиль; прокси спросят по шагам (пароль не виден);',
  '                          --drive=D — на каком диске хранить профиль (без параметра — в папке данных)',
  '                          или возьмут из переменной ' + PROXY_URL_ENV + ' (socks5://логин:пароль@адрес:порт)',
  '  list                    список профилей и их состояние',
  '  check <профиль>        проверить прокси профиля (запрос через прокси; сам по себе не выполняется)',
  '  start <профиль>         запустить профиль (номер или имя)',
  '  stop <профиль>          остановить профиль с сохранением; --force — выключить сразу',
  '  reset <профиль>         вернуть профиль в чистое состояние (--yes — без вопроса)',
  '  delete <профиль>        удалить профиль, его виртуальные машины и ярлык (--yes — без вопроса)',
  '  app                     открыть окно Workbay (то же, что ярлык на рабочем столе; --no-window — только сервер)',
  '  app-shortcut            создать ярлык «Workbay» на рабочем столе',
];

function usageError(message: string): ProfileError {
  return new ProfileError('usage', `${message} Справка: запустите без аргументов.`);
}

/** Разбор аргументов командной строки (без node и пути скрипта). */
export function parseCommand(argv: readonly string[]): Command {
  const [name, ...rest] = argv;
  if (name === undefined || HELP_FLAGS.has(name)) return { kind: 'help' };

  const allowedFlags: Record<string, string[]> = {
    template: [], create: [], list: [], check: [], start: [], stop: FORCE_FLAGS, reset: YES_FLAGS, delete: YES_FLAGS,
  };
  const allowed = allowedFlags[name];
  if (!allowed) throw usageError(`Неизвестная команда «${name}».`);

  const allFlags = rest.filter((arg) => arg.startsWith('-'));
  const positional = rest.filter((arg) => !arg.startsWith('-'));
  // Диск — только у create и только в виде --drive=<буква> (значение проверяет служба по списку дисков).
  const appsFlags = name === 'template' ? allFlags.filter((flag) => flag.startsWith(APPS_FLAG_PREFIX)) : [];
  const variantFlags = name === 'template' ? allFlags.filter((flag) => flag.startsWith(VARIANT_FLAG_PREFIX)) : [];
  const driveFlags = name === 'create' ? allFlags.filter((flag) => flag.startsWith(DRIVE_FLAG_PREFIX)) : [];
  const flags = allFlags.filter((flag) => !driveFlags.includes(flag) && !appsFlags.includes(flag) && !variantFlags.includes(flag));
  const unknown = flags.find((flag) => !allowed.includes(flag));
  if (unknown) throw usageError(`Неизвестный параметр «${unknown}».`);

  if (name === 'list') {
    if (positional.length > 0) throw usageError('Команда list ничего не принимает.');
    return { kind: 'list' };
  }
  if (name === 'template') {
    const [iso, ...extra] = positional;
    if (!iso || extra.length > 0) throw usageError('Формат: template <путь к ISO Windows 10>.');
    if (appsFlags.length > 1) throw usageError('Программы указываются один раз: --apps=id,id.');
    // Незнакомые id отклонит каталог программ при сборке (resolveAppSelection); пустое значение = только системное.
    const apps = appsFlags[0]?.slice(APPS_FLAG_PREFIX.length).split(',').map((id) => id.trim()).filter((id) => id !== '');
    if (variantFlags.length > 1) throw usageError('Вариант указывается один раз: --variant=lite или --variant=original.');
    const variant = variantFlags[0]?.slice(VARIANT_FLAG_PREFIX.length);
    if (variant !== undefined && !Object.hasOwn(TEMPLATE_VARIANT_LABELS, variant)) throw usageError('Вариант Windows: --variant=lite или --variant=original.');
    return { kind: 'template', iso, ...(apps !== undefined ? { apps } : {}), ...(variant !== undefined ? { variant: variant as TemplateVariant } : {}) };
  }
  if (name === 'create') {
    const [profileName, ...extra] = positional;
    // Прокси в команде не принимаем: пароль виден в списке процессов и истории. Значение не печатаем.
    if (!profileName || extra.length > 0) throw usageError(`Формат: create <имя>. Прокси в команде не указывается: его спросят по шагам или возьмут из переменной ${PROXY_URL_ENV}.`);
    if (driveFlags.length > 1) throw usageError('Диск указывается один раз: --drive=D.');
    const drive = driveFlags[0]?.slice(DRIVE_FLAG_PREFIX.length);
    if (drive === '') throw usageError('После --drive= укажите букву диска, например --drive=D.');
    return { kind: 'create', name: profileName, ...(drive !== undefined ? { drive } : {}) };
  }
  const [target, ...extra] = positional;
  if (!target || extra.length > 0) throw usageError(`Формат: ${name} <профиль>.`);
  const flagged = (options: string[]) => flags.some((flag) => options.includes(flag));
  if (name === 'check') return { kind: 'check', target };
  if (name === 'start') return { kind: 'start', target };
  if (name === 'stop') return { kind: 'stop', target, force: flagged(FORCE_FLAGS) };
  if (name === 'reset') return { kind: 'reset', target, yes: flagged(YES_FLAGS) };
  return { kind: 'delete', target, yes: flagged(YES_FLAGS) };
}

/** Команды менеджера профилей. Всё внешнее (VirtualBox, ярлыки, сеть) приходит через CliDeps. */
export class ProfileCli {
  private readonly createDeps: () => Promise<CliDeps>;
  private readonly print: (line: string) => void;

  constructor(createDeps: () => Promise<CliDeps>, print: (line: string) => void) {
    this.createDeps = createDeps;
    this.print = print;
  }

  /** Возвращает код выхода: 0 — готово, 1 — ошибка, 2 — неверные аргументы. */
  async run(argv: readonly string[]): Promise<number> {
    try {
      const command = parseCommand(argv);
      if (command.kind === 'help') {
        USAGE.forEach((line) => this.print(line));
        return EXIT_OK;
      }
      await this.execute(command, await this.createDeps());
      return EXIT_OK;
    } catch (error) {
      if (error instanceof ProfileError) {
        this.print(error.message);
        return error.code === 'usage' ? EXIT_USAGE : EXIT_ERROR;
      }
      // Подробности наружу не отдаём: в них могут оказаться данные профиля.
      this.print('Непредвиденная ошибка. Повторите действие; если не помогло — проверьте VirtualBox.');
      return EXIT_ERROR;
    }
  }

  private async execute(command: Exclude<Command, { kind: 'help' }>, deps: CliDeps): Promise<void> {
    const service = new ProfileService(deps, this.print);
    switch (command.kind) {
      case 'template': return service.buildTemplate(command.iso, undefined, command.apps, command.variant !== undefined ? { variant: command.variant } : undefined);
      case 'create': return this.create(deps, service, command.name, command.drive);
      case 'list': return this.list(service);
      case 'check': return this.check(service, await service.find(command.target));
      case 'start': return this.print(await service.start(await service.find(command.target)));
      case 'stop': return this.print(await service.stop(await service.find(command.target), command.force));
      case 'reset': return this.reset(deps, service, await service.find(command.target), command.yes);
      case 'delete': return this.remove(deps, service, await service.find(command.target), command.yes);
    }
  }

  private async create(deps: CliDeps, service: ProfileService, name: string, drive: string | undefined): Promise<void> {
    // Общие образы шлюза нужны один раз на ПК; нет сети — узнаём до вопросов и до создания чего-либо.
    const plan = await service.prepareCreate(drive);
    await service.ensureGatewayImages();

    // Прокси спрашиваем только когда остальное в порядке; пароль не печатается и в командную строку не попадает.
    const choice: ProxyChoice = deps.defaultProxyUrl ? { proxyUrl: deps.defaultProxyUrl, proxyUdp: false } : await deps.promptProxy();
    const probe = await service.probe(choice.proxyUrl);
    this.reportProxy(name, probe, false);
    if (!probe.ok && !(await deps.confirm('Прокси не отвечает. Создать профиль всё равно?'))) {
      this.print('Отменено.');
      return;
    }
    const profile = await service.create({ name, proxyUrl: choice.proxyUrl, proxyUdp: choice.proxyUdp }, probe, plan);
    this.print(`Профиль «${profile.name}» создан (номер ${profile.id}). Ярлык — на рабочем столе.`);
  }

  /** Явная проверка прокси профиля: единственное место, кроме создания, где идёт запрос через прокси. */
  private async check(service: ProfileService, profile: Profile): Promise<void> {
    this.reportProxy(profile.name, await service.check(profile), true);
  }

  private async list(service: ProfileService): Promise<void> {
    const profiles = await service.list();
    if (profiles.length === 0) {
      this.print('Пока нет профилей. Создайте: create <имя>.');
      return;
    }
    profiles.forEach((profile) => this.print(`${profile.id}  ${profile.name}  ${profile.state === 'running' ? 'работает' : 'выключен'}`));
  }

  private async reset(deps: CliDeps, service: ProfileService, profile: Profile, yes: boolean): Promise<void> {
    if (!yes && !(await deps.confirm(`Вернуть профиль «${profile.name}» в чистое состояние? Всё, что внутри Windows профиля, пропадёт. Продолжить?`))) {
      this.print('Отменено.');
      return;
    }
    this.print(await service.reset(profile));
  }

  private async remove(deps: CliDeps, service: ProfileService, profile: Profile, yes: boolean): Promise<void> {
    if (!yes && !(await deps.confirm(`Удалить профиль «${profile.name}» вместе с виртуальными машинами и дисками? Это нельзя отменить. Продолжить?`))) {
      this.print('Отменено.');
      return;
    }
    this.print(await service.remove(profile));
  }

  private reportProxy(profileName: string, result: Awaited<ReturnType<ProxyProbe>>, willOpenAnyway: boolean): void {
    if (result.ok) {
      this.print(`Прокси работает: ${countryName(result.country)}, IP ${result.ip}, пояс ${result.timezone}.`);
      return;
    }
    const tail = willOpenAnyway ? 'Интернета в профиле не будет, но его можно открыть офлайн.' : 'Пока он не заработает, интернета в профиле не будет.';
    this.print(`Внимание: ${result.reason} (профиль «${profileName}»). ${tail}`);
  }
}

// ---- запуск из командной строки ----

async function askYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return YES_ANSWERS.has((await rl.question(`${question} (да/нет): `)).trim().toLowerCase());
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

async function createRealDeps(): Promise<CliDeps> {
  // Прокси из окружения читаем один раз и убираем из окружения: дочерние процессы (VBoxManage, PowerShell) его не унаследуют.
  const defaultProxyUrl = process.env[PROXY_URL_ENV];
  delete process.env[PROXY_URL_ENV];
  return {
    ...(await createServiceDeps((line) => console.log(line))),
    confirm: askYesNo,
    defaultProxyUrl,
    promptProxy: () => promptProxy(consoleProxyPromptIo),
  };
}

/** Всё, что делает программа из командной строки; возвращает код выхода (общее для `node src/cli.ts` и Workbay.exe). */
export async function runMain(argv: readonly string[]): Promise<number> {
  const [first, ...rest] = argv;
  if (first === 'app' || first === 'app-shortcut') return runAppCommand(first, rest, (line) => console.log(line));
  return new ProfileCli(createRealDeps, (line) => console.log(line)).run(argv);
}

const isMain = process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) process.exitCode = await runMain(process.argv.slice(2));
