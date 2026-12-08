/** @jsxImportSource react */
// Строка под полем ввода: только «Офлайн». Модель — в бейдже над полем, расход — в панели
// «О задаче»: здесь их не дублируем.
import type { TaskState } from "../state/commands.ts";

interface StatusLineProps {
  /** `null` — сведения ещё не получены. */
  state: TaskState | null;
}

export function StatusLine({ state }: StatusLineProps) {
  if (state === null || !state.offline) return null;
  return (
    <div className="status-line">
      <span className="status-line__offline" title="Luna не ходит в интернет">
        <span className="status-line__dot" aria-hidden="true" />
        Офлайн
      </span>
    </div>
  );
}
