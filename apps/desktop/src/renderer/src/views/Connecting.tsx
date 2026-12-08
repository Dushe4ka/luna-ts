/** @jsxImportSource react */
// Экраны подключения к серверу: запуск, ошибка, другая версия; баннер потери связи.
import type { ReactNode } from "react";
import type { Platform, ServerState } from "../../../shared/bridge.ts";

interface ConnectingProps {
  state: Exclude<ServerState, { kind: "ready" } | { kind: "lost" }>;
  onRetry: () => void;
  /** macOS: место под кнопки окна и полоса, за которую окно таскают. */
  platform?: Platform | undefined;
}

/** Текст под заголовком экрана «Работает другая версия». */
export const BUSY_OTHER_HINT =
  "Дождитесь окончания задач в другой Luna или закройте её, затем нажмите «Повторить».";

interface ScreenProps {
  platform?: Platform | undefined;
  busy?: boolean;
  alert?: boolean;
  children: ReactNode;
}

/** Карточка по центру окна: общая основа экранов подключения. */
export function ConnectingScreen({ platform, busy = false, alert = false, children }: ScreenProps) {
  return (
    <main className="connecting" data-platform={platform} aria-busy={busy || undefined}>
      <div className="connecting-drag" aria-hidden="true" />
      <section className="connecting__card" role={alert ? "alert" : undefined}>
        {children}
      </section>
    </main>
  );
}

/** Полноэкранное состояние, пока окну не с чем работать. */
export function Connecting({ state, onRetry, platform }: ConnectingProps) {
  if (state.kind === "starting") {
    return (
      <ConnectingScreen platform={platform} busy>
        <p className="connecting__title connecting__title--pending">Luna запускается…</p>
      </ConnectingScreen>
    );
  }
  const retry = (
    <div className="connecting__actions">
      <button type="button" className="btn btn--primary" onClick={onRetry}>
        Повторить
      </button>
    </div>
  );
  if (state.kind === "busy-other") {
    return (
      <ConnectingScreen platform={platform}>
        <h1 className="connecting__title">{`Работает другая версия Luna (${state.version})`}</h1>
        <p className="connecting__message">{BUSY_OTHER_HINT}</p>
        {retry}
      </ConnectingScreen>
    );
  }
  return (
    <ConnectingScreen platform={platform} alert>
      <h1 className="connecting__title">Не удалось запустить Luna</h1>
      <p className="connecting__message">{state.message}</p>
      <p className="connecting__log">
        <span className="connecting__log-label">Журнал</span>
        <code>{state.logPath}</code>
      </p>
      {retry}
    </ConnectingScreen>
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
