/** Сигналы, отменяющие ход или останавливающие `luna acp`, и коды выхода (128 + номер сигнала). */
export const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

/** Имя сигнала из `SIGNAL_EXIT`. */
export type CancelSignal = keyof typeof SIGNAL_EXIT;

/** Все сигналы `SIGNAL_EXIT`. */
export const CANCEL_SIGNALS = Object.keys(SIGNAL_EXIT) as CancelSignal[];
