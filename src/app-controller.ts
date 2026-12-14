import { createHash } from 'node:crypto';
import { READY_IMAGE_TITLE } from './constants.ts';
import { BUILD_PLAN } from './build-steps.ts';
import { CREATE_PLAN } from './create-steps.ts';
import { appCatalogView } from './template-apps.ts';
import { TEMPLATE_PLAN, TEMPLATE_STEPS } from './template-steps.ts';
import { HYPERV_WARNING } from './vbox-environment.ts';
import { JobRunner, type JobView } from './app-jobs.ts';
import type { ProxyLineParts } from './proxy-line.ts';
import { parseBuildInput, parseConfirmInput, parseCreateInput, parseEmptyInput, parseIsoLanguageInput, parseExternalLinkInput, parseFilesInput, parseImageImportInput, parseImageInput, parseProbeInput, parseProfileAction, parseProxyLineInput, parseResourcesInput, parsePickInput, parseTemplateInput, type ProxyInput, type UiLang } from './app-input.ts';
import type { MemoryUsage, ProfileResources, ResourceLimits } from './host-resources.ts';
import { ProfileError } from './errors.ts';
import { DEFAULT_KEYBOARD_LAYOUT_IDS, KEYBOARD_LAYOUTS } from './keyboard-layouts.ts';
import { ProfileService, countryName, type DriveChoices, type ProfileState, type ServiceDeps } from './profile-service.ts';
import { ProxyCheckHistory, type ProxyCheckRecord } from './proxy-checks.ts';
import type { ProxyProbeResult } from './proxy-probe.ts';
import { windowsLanguagesView } from './windows-choice.ts';

export interface AppControllerDeps {
  /** Собирает зависимости (VirtualBox и т. д.); progress — куда писать ход долгих операций. */
  createDeps: (progress: (line: string) => void) => Promise<ServiceDeps>;
  history: Pick<ProxyCheckHistory, 'get' | 'record' | 'forget'>;
  /** Системное окно выбора файла ISO: путь или null, если отменили. */
  pickIso: (lang: UiLang) => Promise<string | null>;
  /** Системное окно выбора папки для «Передать файлы»: путь или null, если отменили. */
  pickFolder: (lang: UiLang) => Promise<string | null>;
  /** Системное окно выбора файла образа или готового Windows (.ova/.zip): путь или null, если отменили. */
  pickImage: (lang: UiLang) => Promise<string | null>;
  /** Скачать и установить VirtualBox (официальный сервер, проверка суммы и подписи); итог — сообщение для человека. */
  installVirtualBox: (progress: (line: string) => void) => Promise<string>;
  /** Файлы готового Windows (.ova/.zip) рядом с программой: полные пути; нет — пустой список. */
  findNearbyImages: () => Promise<string[]>;
  /** Выключить Hyper-V (от администратора, после подтверждения в окне); итог — сообщение для человека. Нет — кнопка не работает. */
  disableHyperV?: () => Promise<string>;
  /** Версия программы для подписи в окне (из package.json). */
  version?: string;
  /** Открыть адрес в браузере пользователя (только из белого списка brand.ts). */
  openExternal?: (url: string) => void;
  now?: () => number;
}

export interface ProbeView {
  ok: boolean;
  ip?: string;
  country?: string;
  countryName?: string;
  timezone?: string;
  reason?: string;
}

export interface ProfileView {
  id: string;
  name: string;
  state: ProfileState | 'preparing';
  proxy: { scheme: string; host: string; port: number };
  memoryMb: number;
  cpus: number;
  country?: string;
  countryName?: string;
  /** Название образа, из которого сделан профиль (по-русски), и по-английски (если есть). */
  imageTitle: string;
  imageTitleEn?: string;
  lastCheck?: ProxyCheckRecord & { countryName?: string };
}

const APP_CATALOG_VIEW = appCatalogView();
const WINDOWS_LANGUAGE_VIEWS = windowsLanguagesView();
const KEYBOARD_LAYOUT_VIEWS = KEYBOARD_LAYOUTS.map(({ id, label }) => ({ id, label }));

/** Образ для выбора в форме: только то, что нужно показать (без имён файлов и путей). */
export interface ImageView {
  id: string;
  title: string;
  titleEn?: string;
  os: 'windows' | 'other';
}

/** Границы ползунков и нагрузка на память ПК. */
export interface ResourcesView {
  limits: ResourceLimits;
  /** Значения ползунков в форме «Новый профиль». */
  defaults: ProfileResources;
  memory: MemoryUsage;
  /** Текст предупреждения для окна или null. */
  warning: string | null;
}

export type HyperVNotice = 'none' | 'on' | 'restart';

export interface AppState {
  /** Версия программы (подпись внизу окна). */
  version: string;
  /** Не удалось подключить VirtualBox: весь экран — это сообщение. */
  fatal: string | null;
  /** Код причины (например, no-virtualbox: окно предложит скачать и установить); у fatal === null — тоже null. */
  fatalCode: string | null;
  /** Шаблон Windows подготовлен (нет — окно просит ISO). */
  template: boolean;
  warnings: string[];
  /** Hyper-V: none — не мешает, on — включён (окно предлагает выключить), restart — выключен, нужна перезагрузка. */
  hyperV: HyperVNotice;
  profiles: ProfileView[];
  resources?: ResourcesView;
  /** Образы от нового к старому; defaultImage — выбранный по умолчанию (самый новый). */
  images: ImageView[];
  defaultImage: string | null;
  /** Раскладки клавиатуры для формы «Новый профиль» (из единой таблицы) и отмеченные по умолчанию. */
  keyboardLayouts: { id: string; label: string }[];
  defaultKeyboardLayouts: string[];
  /** Программы для шаблона из образа Microsoft: группы, наборы, выбираемые программы (окно рисует галочки). */
  appCatalog: ReturnType<typeof appCatalogView>;
  /** Языки Windows 10 для скачивания образа с сайта Microsoft (код и название на родном языке). */
  windowsLanguages: Array<{ id: string; label: string }>;
  job: JobView | null;
  lastJob: JobView | null;
}

const VBOX_CACHE_MS = 2_000;
const PROBE_CACHE_MS = 10 * 60_000;
const PROBE_CACHE_MAX = 20;
const STATE_JOB_LINES = 60;
const ACTIVE_STATES = new Set(['create', 'start', 'stop', 'reset', 'delete', 'files']);

interface VboxSnapshot {
  at: number;
  template: boolean;
  warnings: string[];
  hyperV: boolean;
  images: ImageView[];
  profiles: Awaited<ReturnType<ProfileService['list']>>;
  resources: ResourcesView;
}

/**
 * Действия окна: проверка тел запросов, долгие операции как задачи, состояние для показа.
 * Всю работу делает ProfileService — тот же, что у командной строки.
 */
export class AppController {
  private readonly deps: AppControllerDeps;
  private readonly jobs: JobRunner;
  private readonly now: () => number;
  private service: Promise<ProfileService> | undefined;
  private snapshot: VboxSnapshot | undefined;
  private readonly probes = new Map<string, { at: number; result: ProxyProbeResult }>();
  /** Hyper-V уже выключен кнопкой, но компьютер ещё не перезагружен. */
  private hyperVRestartPending = false;

  constructor(deps: AppControllerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.jobs = new JobRunner(() => {
      this.snapshot = undefined;
    });
  }

  get busy(): boolean {
    return this.jobs.active !== null;
  }

  async state(): Promise<AppState> {
    const job = this.jobs.active;
    const base = { version: this.deps.version ?? '', job: trimJob(job), lastJob: trimJob(this.jobs.last) };
    let snapshot: VboxSnapshot;
    try {
      snapshot = await this.readSnapshot();
    } catch (error) {
      const message = error instanceof ProfileError ? error.message : 'VirtualBox недоступен. Проверьте, что он установлен и работает.';
      return { fatal: message, fatalCode: error instanceof ProfileError ? error.code : 'unexpected', template: false, warnings: [], hyperV: 'none', images: [], defaultImage: null, keyboardLayouts: KEYBOARD_LAYOUT_VIEWS, defaultKeyboardLayouts: [...DEFAULT_KEYBOARD_LAYOUT_IDS], appCatalog: APP_CATALOG_VIEW, windowsLanguages: WINDOWS_LANGUAGE_VIEWS, profiles: [], ...base };
    }
    const profiles: ProfileView[] = [];
    for (const profile of snapshot.profiles) {
      const preparing = job !== null && job.profileId === profile.id && ACTIVE_STATES.has(job.kind);
      const lastCheck = await this.deps.history.get(profile.id);
      profiles.push({
        id: profile.id,
        name: profile.name,
        state: preparing ? 'preparing' : profile.state,
        proxy: profile.proxy,
        memoryMb: profile.memoryMb,
        cpus: profile.cpus,
        imageTitle: profile.imageTitle,
        ...(profile.imageTitleEn ? { imageTitleEn: profile.imageTitleEn } : {}),
        ...(profile.country ? { country: profile.country, countryName: countryName(profile.country) } : {}),
        ...(lastCheck ? { lastCheck: { ...lastCheck, ...(lastCheck.country ? { countryName: countryName(lastCheck.country) } : {}) } } : {}),
      });
    }
    return { fatal: null, fatalCode: null, template: snapshot.template, warnings: snapshot.warnings, hyperV: this.hyperVRestartPending ? 'restart' : snapshot.hyperV ? 'on' : 'none', images: snapshot.images, defaultImage: snapshot.images[0]?.id ?? null, keyboardLayouts: KEYBOARD_LAYOUT_VIEWS, defaultKeyboardLayouts: [...DEFAULT_KEYBOARD_LAYOUT_IDS], appCatalog: APP_CATALOG_VIEW, windowsLanguages: WINDOWS_LANGUAGE_VIEWS, profiles, resources: snapshot.resources, ...base };
  }

  /** Строка прокси из буфера → поля окна (без сети). */
  splitProxy(raw: unknown): ProxyLineParts {
    return parseProxyLineInput(raw);
  }

  /** «Проверить прокси» до создания профиля. Запрос идёт через прокси. */
  async probe(raw: unknown): Promise<ProbeView> {
    const input = parseProbeInput(raw);
    const result = await (await this.ensure()).probe(input.proxyUrl);
    this.rememberProbe(input, result);
    return probeView(result);
  }

  /** «Проверить прокси» у сохранённого профиля; результат запоминается для списка. */
  async checkProfile(raw: unknown): Promise<ProbeView> {
    const { id } = parseProfileAction(raw, false);
    const service = await this.ensure();
    const result = await service.check(await service.findById(id));
    await this.deps.history.record(id, result);
    return probeView(result);
  }

  create(raw: unknown): Promise<JobView> {
    const input = parseCreateInput(raw);
    return this.run(() => this.jobs.start('create', `Создаю профиль «${input.name}»`, null, async (context) => {
      context.step('proxy');
      const service = await this.ensure();
      const plan = await service.prepareCreate(input.drive, input.resources, input.image);
      let probe = this.cachedProbe(input);
      if (!probe) {
        context.say('Проверяю прокси…');
        probe = await service.probe(input.proxyUrl);
        this.rememberProbe(input, probe);
      }
      if (!probe.ok && !input.allowUnreachable) {
        throw new ProfileError('proxy-unreachable', `Не удалось проверить прокси: ${probe.reason}. Профиль не создан. Проверьте данные или отметьте «Создать, даже если прокси не отвечает».`);
      }
      const profile = await service.create({ name: input.name, proxyUrl: input.proxyUrl, proxyUdp: input.proxyUdp, ...(input.keyboardLayouts ? { keyboardLayouts: input.keyboardLayouts } : {}) }, probe, plan, (stored) => context.setProfile(stored.id));
      await this.deps.history.record(profile.id, probe);
      return `Готово: профиль «${profile.name}» создан, ярлык на рабочем столе.`;
    }, CREATE_PLAN));
  }

  start(raw: unknown): Promise<JobView> {
    const { id } = parseProfileAction(raw, false);
    return this.profileJob('start', id, 'Запускаю профиль', (service, profile) => service.start(profile));
  }

  stop(raw: unknown): Promise<JobView> {
    const { id } = parseProfileAction(raw, false);
    return this.profileJob('stop', id, 'Останавливаю профиль', (service, profile) => service.stop(profile, false));
  }

  reset(raw: unknown): Promise<JobView> {
    const { id } = parseProfileAction(raw, true);
    return this.profileJob('reset', id, 'Сбрасываю профиль', (service, profile) => service.reset(profile));
  }

  remove(raw: unknown): Promise<JobView> {
    const { id } = parseProfileAction(raw, true);
    return this.profileJob('delete', id, 'Удаляю профиль', async (service, profile) => {
      const message = await service.remove(profile);
      await this.deps.history.forget(id);
      return message;
    });
  }

  /** «Применить» память и ядра выключенного профиля; числа проверит служба по железу ПК. */
  setResources(raw: unknown): Promise<JobView> {
    const { id, memoryMb, cpus } = parseResourcesInput(raw);
    return this.profileJob('resources', id, 'Меняю память и ядра профиля', (service, profile) => service.setResources(profile, memoryMb, cpus));
  }

  /** «Передать файлы…»: папка ПК становится диском в выключенном профиле. */
  sendFiles(raw: unknown): Promise<JobView> {
    const { id, folder } = parseFilesInput(raw);
    return this.profileJob('files', id, 'Передаю файлы в профиль', (service, profile) => service.sendFiles(profile, folder));
  }

  /** «Вставить текст»: буфер обмена ПК печатается в запущенный профиль. Сам текст не логируется. */
  pasteText(raw: unknown): Promise<JobView> {
    const { id } = parseProfileAction(raw, false);
    return this.profileJob('paste', id, 'Вставляю текст в профиль', (service, profile) => service.pasteText(profile));
  }

  /** «Убрать диск» с файлами. */
  removeFiles(raw: unknown): Promise<JobView> {
    const { id } = parseProfileAction(raw, false);
    return this.profileJob('files', id, 'Убираю диск с файлами', (service, profile) => service.removeFiles(profile));
  }

  buildTemplate(raw: unknown): Promise<JobView> {
    const { iso, apps, variant } = parseTemplateInput(raw);
    return this.run(() => this.jobs.start('template', 'Готовлю шаблон Windows (30–40 минут)', null, async (context) => {
      context.step('check');
      const service = await this.ensure();
      await service.buildTemplate(iso, (key) => context.step(key), apps, { variant });
      return 'Шаблон Windows готов. Теперь можно создавать профили.';
    }, TEMPLATE_PLAN));
  }

  /**
   * «Начать»: ISO Windows (свой файл, а нет — готовый скачанный или скачивание с сайта Microsoft) и сразу подготовка шаблона.
   * Одна задача из трёх шагов для человека; мелкие шаги сборки идут строками «Подробнее».
   */
  buildWindows(raw: unknown): Promise<JobView> {
    const { language, iso, apps, variant } = parseBuildInput(raw);
    return this.run(() => this.jobs.start('template', 'Готовлю Windows для профилей', null, async (context) => {
      const service = await this.ensure();
      context.step('download');
      const file = iso ?? (await service.downloadWindowsIso(language));
      context.step('install');
      await service.buildTemplate(file, (key) => {
        context.step('install');
        const title = TEMPLATE_STEPS.find((step) => step.key === key)?.title;
        if (title) context.say(title);
      }, apps, { variant });
      return 'Шаблон Windows готов. Теперь можно создавать профили.';
    }, BUILD_PLAN));
  }

  /** «Выключить Hyper-V»: только с явным подтверждением из окна; права администратора спрашивает сама Windows. */
  disableHyperV(raw: unknown): Promise<JobView> {
    parseConfirmInput(raw);
    const turnOff = this.deps.disableHyperV;
    if (!turnOff) throw new ProfileError('hyperv-unavailable', 'Выключить Hyper-V отсюда нельзя. Выключите его вручную: «Включение или отключение компонентов Windows».');
    return this.run(() => this.jobs.start('hyperv', 'Выключаю Hyper-V', null, async (context) => {
      context.say('Windows спросит разрешение администратора — нажмите «Да».');
      const message = await turnOff();
      this.hyperVRestartPending = true;
      return message;
    }));
  }

  /** «Скачать с сайта Microsoft»: ISO Windows 10 выбранного языка в папку данных (с продолжением); итог — сообщение, путь потом даёт isoDownloaded. */
  downloadIso(raw: unknown): Promise<JobView> {
    const { language } = parseIsoLanguageInput(raw);
    return this.run(() => this.jobs.start('iso', 'Скачиваю образ Windows 10 с сайта Microsoft', null, async () => {
      await (await this.ensure()).downloadWindowsIso(language);
      return 'Образ Windows 10 скачан. Нажмите «Начать».';
    }));
  }

  /** Скачан ли образ этого языка целиком: путь (окно подставит его в поле «Файл ISO») или null. */
  async isoDownloaded(raw: unknown): Promise<{ path: string | null }> {
    const { language } = parseIsoLanguageInput(raw);
    return { path: await (await this.ensure()).downloadedWindowsIso(language) };
  }

  /** «Готовый Windows» (мастер): .zip/.ova становится образом «Windows 10» в общем списке; он же выбран по умолчанию при создании профиля. */
  importTemplate(raw: unknown): Promise<JobView> {
    const { path } = parseImageInput(raw);
    return this.run(() => this.jobs.start('import', 'Импортирую готовый Windows (10–30 минут)', null, async () => {
      await (await this.ensure()).importImage(path, READY_IMAGE_TITLE);
      return 'Готовый Windows импортирован. Теперь можно создавать профили.';
    }));
  }

  /** «Установить VirtualBox»: скачивание с официального сервера, проверка суммы и подписи, запуск установщика (один запрос Windows). */
  installVirtualBox(raw: unknown): Promise<JobView> {
    parseEmptyInput(raw);
    return this.run(() => this.jobs.start('vbox', 'Устанавливаю VirtualBox', null, async (context) => {
      const message = await this.deps.installVirtualBox((line) => context.say(line));
      this.service = undefined;
      this.snapshot = undefined;
      return message;
    }));
  }

  /** «Добавить образ…»: .ova или .zip с одним .ova → новый образ в списке (долго, с ходом работы). */
  importImage(raw: unknown): Promise<JobView> {
    const input = parseImageImportInput(raw);
    return this.run(() => this.jobs.start('image', 'Добавляю образ', null, async () => {
      const image = await (await this.ensure()).importImage(input.path, input.title);
      return `Образ «${image.title}» добавлен. Его можно выбрать при создании профиля.`;
    }));
  }

  /** Ссылки автора из подписи окна: открываются во внешнем браузере; адрес берётся только из белого списка. */
  openLink(raw: unknown): { ok: true } {
    const { url } = parseExternalLinkInput(raw);
    if (!this.deps.openExternal) throw new ProfileError('no-browser', 'Не удалось открыть ссылку.');
    this.deps.openExternal(url);
    return { ok: true };
  }

  /** Диски для формы «Новый профиль»: буквы и числа, без путей. */
  async drives(): Promise<DriveChoices> {
    return (await this.ensure()).driveChoices();
  }

  /** Выбор ISO в системном окне. Отмена — пустой путь. */
  async pickIso(raw: unknown = {}): Promise<{ path: string | null }> {
    return { path: await this.deps.pickIso(parsePickInput(raw)) };
  }

  /** Готовый Windows рядом с программой (для мастера): полные пути файлов из папки exe. */
  async nearbyImages(): Promise<{ files: string[] }> {
    return { files: await this.deps.findNearbyImages() };
  }

  /** Выбор папки в системном окне. Отмена — пустой путь. */
  async pickFolder(raw: unknown = {}): Promise<{ path: string | null }> {
    return { path: await this.deps.pickFolder(parsePickInput(raw)) };
  }

  /** Выбор файла образа или готового Windows (.ova/.zip) в системном окне. Отмена — пустой путь. */
  async pickImage(raw: unknown = {}): Promise<{ path: string | null }> {
    return { path: await this.deps.pickImage(parsePickInput(raw)) };
  }

  private profileJob(
    kind: 'start' | 'stop' | 'reset' | 'delete' | 'resources' | 'files' | 'paste',
    id: string,
    title: string,
    work: (service: ProfileService, profile: Awaited<ReturnType<ProfileService['findById']>>) => Promise<string>,
  ): Promise<JobView> {
    return this.run(() => this.jobs.start(kind, title, id, async () => {
      const service = await this.ensure();
      return work(service, await service.findById(id));
    }));
  }

  private async run(startJob: () => JobView): Promise<JobView> {
    const job = startJob();
    this.snapshot = undefined;
    return trimJob(job) as JobView;
  }

  /** Служба действий собирается один раз (запросы приходят параллельно); не получилось — в следующий раз пробуем заново. */
  private ensure(): Promise<ProfileService> {
    if (!this.service) {
      const say = (line: string) => this.jobs.say(line);
      const created = this.deps.createDeps(say).then((deps) => new ProfileService(deps, say, (key) => this.jobs.stepOfActive(key)));
      this.service = created;
      created.catch(() => {
        if (this.service === created) this.service = undefined;
      });
    }
    return this.service;
  }

  private async readSnapshot(): Promise<VboxSnapshot> {
    if (this.snapshot && this.now() - this.snapshot.at < VBOX_CACHE_MS) return this.snapshot;
    const service = await this.ensure();
    const [profiles, images] = await Promise.all([service.list(), service.images()]);
    const [limits, usage, defaults] = await Promise.all([service.resourceLimits(), service.memoryReport(profiles), service.resourceDefaults()]);
    const { text, ...memory } = usage;
    // Про Hyper-V у окна своё место с кнопкой: общую строку предупреждений он не дублирует.
    this.snapshot = { at: this.now(), template: images.length > 0, hyperV: service.hyperV, images: images.map(({ id, title, titleEn, os }) => ({ id, title, ...(titleEn ? { titleEn } : {}), os })), warnings: service.warnings.filter((warning) => warning !== HYPERV_WARNING), profiles, resources: { limits, defaults, memory, warning: text } };
    return this.snapshot;
  }

  private probeKey(input: ProxyInput): string {
    return createHash('sha256').update(`${input.proxyUrl}\n${input.proxyUdp}`).digest('hex');
  }

  private cachedProbe(input: ProxyInput): ProxyProbeResult | undefined {
    const found = this.probes.get(this.probeKey(input));
    return found && this.now() - found.at < PROBE_CACHE_MS ? found.result : undefined;
  }

  private rememberProbe(input: ProxyInput, result: ProxyProbeResult): void {
    if (this.probes.size >= PROBE_CACHE_MAX) this.probes.delete(this.probes.keys().next().value as string);
    this.probes.set(this.probeKey(input), { at: this.now(), result });
  }
}

function probeView(result: ProxyProbeResult): ProbeView {
  if (!result.ok) return { ok: false, reason: result.reason };
  return { ok: true, ip: result.ip, country: result.country, countryName: countryName(result.country), timezone: result.timezone };
}

/** Копия задачи для ответа: хвост хода работы, чтобы ответ не рос бесконечно. */
function trimJob(job: JobView | null): JobView | null {
  return job ? { ...job, lines: job.lines.slice(-STATE_JOB_LINES) } : null;
}
