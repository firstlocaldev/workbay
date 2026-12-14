'use strict';

// «Осталось ~N мин» для долгих задач: по обычному времени задачи и тому, сколько уже прошло. Чистая функция, DOM не нужен.

(function () {
  const MS_PER_MINUTE = 60_000;

  /**
   * Сколько минут осталось: в начале — середина обычного времени, к верхней границе плавно уменьшается до нуля (счёт не прыгает вверх).
   * Всегда целое, не меньше 1. Позже верхней границы (или нет данных) — null: окно скажет «дольше обычного».
   */
  function remainingMinutes(elapsedMs, typical) {
    if (!typical || !Number.isFinite(typical.min) || !Number.isFinite(typical.max) || typical.min <= 0 || typical.max < typical.min) return null;
    const elapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs / MS_PER_MINUTE : 0;
    const middle = (typical.min + typical.max) / 2;
    if (elapsed >= typical.max) return null;
    return Math.max(1, Math.ceil(middle * (1 - elapsed / typical.max)));
  }

  globalThis.workbayEta = { remainingMinutes };
})();
