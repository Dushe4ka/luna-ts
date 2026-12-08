/** @jsxImportSource react */
// Строка статуса под полем ввода: модель и сервер модели, «● Офлайн», токены и стоимость.
import type { TaskState } from "../state/commands.ts";

interface StatusLineProps {
  /** `null` — сведения ещё не получены. */
  state: TaskState | null;
}

export function StatusLine({ state }: StatusLineProps) {
  if (state === null) return <div className="status-line" aria-hidden="true" />;
  const where = [state.model, state.provider].filter(Boolean).join(" · ");
  return (
    <div className="status-line">
      <span className="status-line__model">{where || "модель не выбрана"}</span>
      <span className="status-line__right">
        {state.offline && <span className="status-line__offline">● Офлайн</span>}
        {state.usage !== "" && <span className="status-line__usage">{state.usage}</span>}
      </span>
    </div>
  );
}
