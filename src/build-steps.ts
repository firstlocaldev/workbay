import type { JobPlan } from './app-jobs.ts';

/**
 * Кнопка «Начать»: три понятных шага для человека. Мелкие шаги сборки шаблона (TEMPLATE_STEPS) идут строками под «Подробнее».
 * «Готово» отмечается само, когда задача закончилась.
 */
export const BUILD_STEPS = [
  { key: 'download', title: 'Скачиваю Windows', hint: 'Проверьте интернет и нажмите «Начать» ещё раз: уже скачанное повторно не качается.' },
  { key: 'install', title: 'Ставлю Windows и программы', hint: 'Не выключайте компьютер и не закрывайте VirtualBox. Если не вышло — нажмите «Начать» ещё раз; подробности — под «Подробнее».' },
  { key: 'ready', title: 'Готово', hint: 'Нажмите «Начать» ещё раз.' },
] as const;

export type BuildStepKey = (typeof BUILD_STEPS)[number]['key'];

/** Сколько обычно занимает «Начать» целиком (минуты): окно считает по ним «осталось ~N мин». */
export const BUILD_TYPICAL_MINUTES = { min: 30, max: 50 } as const;

export const BUILD_PLAN: JobPlan = { steps: BUILD_STEPS, typicalMinutes: BUILD_TYPICAL_MINUTES };
