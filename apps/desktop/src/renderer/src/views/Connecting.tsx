/** @jsxImportSource react */
// Экраны подключения к серверу: запуск, ошибка, другая версия; баннер потери связи.
import type { ServerState } from "../../../shared/bridge.ts";

interface ConnectingProps {
  state: Exclude<ServerState, { kind: "ready" } | { kind: "lost" }>;
  onRetry: () => void;
}

/** Полноэкранное состояние, пока окну не с чем работать. */
export function Connecting({ state, onRetry }: ConnectingProps) {
  if (state.kind === "starting") {
    return (
      <main className="connecting" aria-busy="true">
        <p className="connecting__title">Luna запускается…</p>
      </main>
    );
  }
  const retry = (
    <button type="button" className="connecting__retry" onClick={onRetry}>
      Повторить
    </button>
  );
  if (state.kind === "busy-other") {
    return (
      <main className="connecting">
        <p className="connecting__title">
          {`Работает другая версия Luna (${state.version}). Дождитесь окончания задач или закройте её`}
        </p>
        {retry}
      </main>
    );
  }
  return (
    <main className="connecting" role="alert">
      <p className="connecting__title">Не удалось запустить Luna</p>
      <p className="connecting__message">{state.message}</p>
      <p className="connecting__log">
        Журнал: <code>{state.logPath}</code>
      </p>
      {retry}
    </main>
  );
}

/** Баннер поверх окна: связь потеряна, главный процесс перезапускает сервер. */
export function LostBanner() {
  return (
    <div className="lost-banner" role="status">
      Связь с Luna потеряна. Переподключаюсь…
    </div>
  );
}
