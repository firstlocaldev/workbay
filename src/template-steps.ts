import type { JobPlan } from './app-jobs.ts';

/** Шаги сборки шаблона Windows из ISO: заголовок для человека (с примерным временем) и «что делать», если шаг не удался. */
export const TEMPLATE_STEPS = [
  { key: 'check', title: 'Проверяю образ Windows (1 минута)', hint: 'Проверьте, что выбран целый файл ISO Windows 10 (64-бит) и что VirtualBox работает, затем повторите.' },
  { key: 'download', title: 'Скачиваю программы с официальных сайтов (2–5 минут)', hint: 'Проверьте интернет и повторите: уже скачанное повторно не качается.' },
  { key: 'disc', title: 'Готовлю диск с программами (1 минута)', hint: 'Проверьте, что на диске с папкой данных Workbay есть свободное место (нужно около 10 ГБ), и повторите.' },
  { key: 'install', title: 'Ставлю Windows и программы (20–30 минут, дольше всего)', hint: 'Не выключайте компьютер и не закрывайте VirtualBox. Если не вышло — повторите; подробности в файле template-report.log в папке данных.' },
  { key: 'finish', title: 'Завершаю шаблон (1–2 минуты)', hint: 'Повторите сборку. Если не помогло — перезагрузите компьютер и попробуйте ещё раз.' },
] as const;

export type TemplateStepKey = (typeof TEMPLATE_STEPS)[number]['key'];

/** Сколько обычно занимает сборка (минуты) — для строки «Обычно 30–40 мин». */
export const TEMPLATE_TYPICAL_MINUTES = { min: 30, max: 40 } as const;

export const TEMPLATE_PLAN: JobPlan = { steps: TEMPLATE_STEPS, typicalMinutes: TEMPLATE_TYPICAL_MINUTES };
