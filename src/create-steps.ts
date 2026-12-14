import type { JobPlan } from './app-jobs.ts';

/** Шаги создания профиля: порядок, заголовок для человека и «что делать», если шаг не удался. Одно описание на окно и службу. */
export const CREATE_STEPS = [
  { key: 'proxy', title: 'Проверяю прокси', hint: 'Проверьте адрес, порт, логин и пароль прокси и повторите.' },
  { key: 'clone', title: 'Копирую Windows из шаблона', hint: 'Проверьте, что VirtualBox работает и на выбранном диске хватает места, затем повторите.' },
  { key: 'gateway', title: 'Готовлю шлюз (в первый раз дольше)', hint: 'Образы шлюза скачиваются один раз: проверьте интернет и повторите.' },
  { key: 'firstBoot', title: 'Первый запуск Windows', hint: 'Закройте окна VirtualBox этого профиля и повторите. Если не помогло — перезагрузите компьютер.' },
  { key: 'shortcut', title: 'Ставлю ярлык на рабочий стол', hint: 'Проверьте, что рабочий стол доступен для записи, и повторите.' },
] as const;

export type CreateStepKey = (typeof CREATE_STEPS)[number]['key'];

/** Сколько обычно занимает создание (минуты) — для строки «Обычно 4–6 минут». */
export const CREATE_TYPICAL_MINUTES = { min: 4, max: 6 } as const;

export const CREATE_PLAN: JobPlan = { steps: CREATE_STEPS, typicalMinutes: CREATE_TYPICAL_MINUTES };
