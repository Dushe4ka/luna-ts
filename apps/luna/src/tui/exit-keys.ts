/**
 * Клавиши выхода из TUI: общие для `LunaApp` и запасного обработчика `launchTui`, который
 * работает, даже если дерево приложения уже разобрано. Модуль лёгкий (без OpenTUI и React):
 * его грузит `tui/run.tsx` до запуска рендерера.
 */

/** Окно второго Ctrl+C для выхода, мс. */
export const CTRL_C_WINDOW_MS = 1_000;
/** Код выхода по двойному Ctrl+C (как у прерванного процесса). */
export const EXIT_INTERRUPTED = 130;

/** Что нужно от события клавиши. */
interface ExitKey {
  name: string;
  ctrl: boolean;
  meta: boolean;
}

/**
 * Запасной разбор клавиш выхода: Ctrl+Q — код 0, второй Ctrl+C в течение
 * {@link CTRL_C_WINDOW_MS} — {@link EXIT_INTERRUPTED}. Возвращает обработчик клавиши.
 */
export function exitKeyHandler(
  exit: (code: number) => void,
  now: () => number = () => performance.now(),
): (key: ExitKey) => void {
  let lastCtrlC = Number.NEGATIVE_INFINITY;
  return (key) => {
    if (!key.ctrl || key.meta) return;
    if (key.name === "q") {
      exit(0);
      return;
    }
    if (key.name !== "c") return;
    const at = now();
    if (at - lastCtrlC < CTRL_C_WINDOW_MS) exit(EXIT_INTERRUPTED);
    lastCtrlC = at;
  };
}
