/**
 * Планировщик уведомлений подписчиков: изменения ленты копятся и сообщаются не чаще раза за
 * «кадр». Без `node:*`: работает в Bun, браузере и React Native.
 */

/** Откладывает `fn` до следующего «кадра»; возвращает отмену. */
export interface Scheduler {
  schedule(fn: () => void): () => void;
}

/** Длина «кадра» планировщика по умолчанию, мс (~30 кадров в секунду). */
export const FRAME_MS = 33;

/**
 * Планировщик по умолчанию: таймер на {@link FRAME_MS}. В Bun/Node таймер `unref`-ится, чтобы
 * ожидающее уведомление не держало процесс; в браузере `setTimeout` возвращает число, и
 * `unref` там нет.
 */
export const frameScheduler: Scheduler = {
  schedule(fn) {
    const timer = setTimeout(fn, FRAME_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  },
};
