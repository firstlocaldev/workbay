import { randomBytes } from 'node:crypto';
import { ProfileError } from './errors.ts';

export type JobKind = 'create' | 'start' | 'stop' | 'reset' | 'delete' | 'resources' | 'files' | 'paste' | 'template' | 'iso' | 'image' | 'import' | 'vbox' | 'hyperv';
export type JobStatus = 'running' | 'done' | 'error';

/** Задача для показа в окне. Только текст для человека: ни паролей, ни путей к секретам. */
export interface JobView {
  id: string;
  kind: JobKind;
  /** Профиль, над которым идёт работа (у создания появляется, когда профиль записан). */
  profileId: string | null;
  status: JobStatus;
  title: string;
  /** Шаги по порядку: что уже сделано и что делается сейчас. */
  lines: string[];
  /** Итог: сообщение об успехе или текст ошибки. */
  message: string | null;
  /** Код ошибки (для окна: например, «прокси не отвечает» → предложить «создать всё равно»). */
  errorCode: string | null;
  /** Шаги с отметками; есть только у задач, у которых описан план (создание профиля). */
  progress?: JobProgress;
}

export type JobStepState = 'done' | 'current' | 'pending' | 'failed';

/** Шаг плана: ключ для кода, заголовок для человека и «что делать», если шаг не удался. */
export interface JobStepDef {
  readonly key: string;
  readonly title: string;
  readonly hint: string;
}

export interface JobPlan {
  readonly steps: readonly JobStepDef[];
  /** Сколько обычно занимает задача, минуты (для строки «Обычно 4–6 минут»). */
  readonly typicalMinutes: { readonly min: number; readonly max: number };
}

export interface JobProgress {
  steps: Array<{ key: string; title: string; hint: string; state: JobStepState }>;
  /** Когда задача началась (мс, часы этого ПК): таймер в окне считает от него. */
  startedAt: number;
  typicalMinutes: { min: number; max: number };
}

export const JOB_MAX_LINES = 200;
export const JOB_MAX_LINE_LENGTH = 300;
export const JOB_BUSY_MESSAGE = 'Сейчас уже идёт другая операция. Дождитесь её окончания.';
const GENERIC_ERROR = 'Не получилось выполнить действие. Проверьте, что VirtualBox работает, и повторите.';
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export interface JobContext {
  say(line: string): void;
  setProfile(id: string): void;
  /** Сообщает, что начался шаг плана (по ключу). Неизвестный ключ и шаг назад игнорируются. */
  step(key: string): void;
}

/**
 * Одна долгая операция за раз (VirtualBox и образы шлюза общие). Ход работы копится строками, окно их опрашивает.
 * Текст ошибки наружу — только у ProfileError (в нём нет секретов); остальное — общая фраза.
 */
export class JobRunner {
  private current: JobView | null = null;
  private latest: JobView | null = null;
  private readonly onFinished: () => void;
  private readonly now: () => number;
  /** Планы и номер текущего шага по задачам. */
  private readonly plans = new WeakMap<JobView, { steps: readonly JobStepDef[]; current: number }>();

  constructor(onFinished: () => void = () => undefined, now: () => number = Date.now) {
    this.onFinished = onFinished;
    this.now = now;
  }

  get active(): JobView | null {
    return this.current;
  }

  /** Последняя законченная задача (окно показывает её итог, пока не начнётся новая). */
  get last(): JobView | null {
    return this.latest;
  }

  /** Запускает задачу в фоне. Занято — ошибка «busy». */
  start(kind: JobKind, title: string, profileId: string | null, work: (context: JobContext) => Promise<string>, plan?: JobPlan): JobView {
    if (this.current) throw new ProfileError('busy', JOB_BUSY_MESSAGE);
    const job: JobView = { id: randomBytes(6).toString('hex'), kind, profileId, status: 'running', title, lines: [], message: null, errorCode: null };
    if (plan) {
      job.progress = { steps: [], startedAt: this.now(), typicalMinutes: { ...plan.typicalMinutes } };
      this.plans.set(job, { steps: plan.steps, current: -1 });
      this.refreshSteps(job, 'pending');
    }
    this.current = job;
    this.latest = null;
    const context: JobContext = {
      say: (line) => this.add(job, line),
      setProfile: (id) => {
        job.profileId = id;
      },
      step: (key) => this.step(job, key),
    };
    void work(context).then(
      (message) => this.finish(job, 'done', message, null),
      (error: unknown) => {
        const known = error instanceof ProfileError;
        this.finish(job, 'error', known ? error.message : GENERIC_ERROR, known ? error.code : 'unexpected');
      },
    );
    return job;
  }

  /** Шаг вперёд по ключу; неизвестный ключ и шаг назад — тихо игнорируются. */
  private step(job: JobView, key: string): void {
    const plan = this.plans.get(job);
    if (!plan) return;
    const index = plan.steps.findIndex((step) => step.key === key);
    if (index <= plan.current) return;
    plan.current = index;
    this.refreshSteps(job, 'running');
  }

  /** Пересчитывает отметки шагов: до текущего — сделано, текущий — идёт (или не удался), дальше — впереди. */
  private refreshSteps(job: JobView, mode: 'pending' | 'running' | 'done' | 'error'): void {
    const plan = this.plans.get(job);
    if (!plan || !job.progress) return;
    job.progress.steps = plan.steps.map((step, index) => {
      let state: JobStepState = 'pending';
      if (mode === 'done' || index < plan.current) state = 'done';
      else if (index === plan.current) state = mode === 'error' ? 'failed' : 'current';
      return { key: step.key, title: step.title, hint: step.hint, state };
    });
  }

  /** Шаг плана в текущую задачу (по ключу); нет задачи — тихо игнорируется. */
  stepOfActive(key: string): void {
    if (this.current) this.step(this.current, key);
  }

  /** Строка хода работы в текущую задачу (нет задачи — тихо игнорируется). */
  say(line: string): void {
    if (this.current) this.add(this.current, line);
  }

  private add(job: JobView, raw: string): void {
    const line = String(raw).replace(CONTROL_CHARS, ' ').trim().slice(0, JOB_MAX_LINE_LENGTH);
    if (!line) return;
    job.lines.push(line);
    if (job.lines.length > JOB_MAX_LINES) job.lines.splice(0, job.lines.length - JOB_MAX_LINES);
  }

  private finish(job: JobView, status: JobStatus, message: string, errorCode: string | null): void {
    job.status = status;
    this.refreshSteps(job, status === 'done' ? 'done' : 'error');
    job.message = message.slice(0, JOB_MAX_LINE_LENGTH * 3);
    job.errorCode = errorCode;
    this.current = null;
    this.latest = job;
    this.onFinished();
  }
}
