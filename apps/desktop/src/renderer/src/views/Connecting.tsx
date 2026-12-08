/** @jsxImportSource react */
// Экраны подключения к серверу: запуск, ошибка, другая версия; баннер потери связи.
import { type ReactNode, useState } from "react";
import type { Platform, ServerState } from "../../../shared/bridge.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";

/** Действие экрана, которое сейчас выполняется: кнопка показывает ожидание. */
export type ConnectingAction = "retry" | "replace";

interface ConnectingProps {
  state: Exclude<ServerState, { kind: "ready" } | { kind: "lost" }>;
  onRetry: () => void;
  /** «Остановить другую версию» (после подтверждения). */
  onReplace?: () => void;
  /** Идущее действие: экран остаётся, его кнопка ждёт (вместо «Luna запускается…»). */
  pending?: ConnectingAction | null;
  /** macOS: место под кнопки окна и полоса, за которую окно таскают. */
  platform?: Platform | undefined;
}

/** Текст под заголовком экрана «Работает другая версия». */
export const BUSY_OTHER_HINT =
  "Дождитесь окончания задач в другой Luna или закройте её, затем нажмите «Повторить».";

/** Подсказка, когда другая Luna (старая) не сообщает, идут ли в ней задачи. */
export const BUSY_UNKNOWN_HINT =
  "Она не сообщает, идут ли в ней задачи: закройте её или остановите отсюда.";

/** Заголовок экрана «Работает другая версия»; версия неизвестна — без скобок. */
export function busyOtherTitle(version: string): string {
  return version === ""
    ? "Работает другая версия Luna."
    : `Работает другая версия Luna (${version})`;
}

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
export function Connecting({
  state,
  onRetry,
  onReplace,
  pending = null,
  platform,
}: ConnectingProps) {
  const [confirming, setConfirming] = useState(false);
  if (state.kind === "starting") {
    return (
      <ConnectingScreen platform={platform} busy>
        <p className="connecting__title connecting__title--pending">Luna запускается…</p>
      </ConnectingScreen>
    );
  }
  const waiting = pending !== null;
  const retry = (
    <button
      type="button"
      className="btn btn--primary"
      aria-busy={pending === "retry" || undefined}
      disabled={pending === "replace"}
      onClick={() => {
        if (!waiting) onRetry();
      }}
    >
      Повторить
    </button>
  );
  if (state.kind === "busy-other") {
    return (
      <ConnectingScreen platform={platform}>
        <h1 className="connecting__title">{busyOtherTitle(state.version)}</h1>
        <p className="connecting__message">
          {state.unknownWork ? BUSY_UNKNOWN_HINT : BUSY_OTHER_HINT}
        </p>
        <div className="connecting__actions">
          {onReplace !== undefined && (
            <button
              type="button"
              className="btn btn--danger"
              aria-busy={pending === "replace" || undefined}
              disabled={pending === "retry"}
              onClick={() => {
                if (!waiting) setConfirming(true);
              }}
            >
              Остановить другую версию
            </button>
          )}
          {retry}
        </div>
        {confirming && onReplace !== undefined && (
          <ConfirmDialog
            title="Остановить другую версию?"
            message="Задачи в другой Luna будут прерваны."
            confirmLabel="Остановить"
            tone="danger"
            onCancel={() => setConfirming(false)}
            onConfirm={() => {
              setConfirming(false);
              onReplace();
            }}
          />
        )}
      </ConnectingScreen>
    );
  }
  const serverLog = state.serverLog;
  return (
    <ConnectingScreen platform={platform} alert>
      <h1 className="connecting__title">Не удалось запустить Luna</h1>
      <p className="connecting__message">{state.message}</p>
      {serverLog !== undefined && serverLog !== state.logPath ? (
        <>
          <LogPath label="Журнал сервера" path={serverLog} />
          <LogPath label="Журнал запуска" path={state.logPath} />
        </>
      ) : (
        <LogPath label="Журнал" path={state.logPath} />
      )}
      <div className="connecting__actions">{retry}</div>
    </ConnectingScreen>
  );
}

function LogPath({ label, path }: { label: string; path: string }) {
  return (
    <p className="connecting__log">
      <span className="connecting__log-label">{label}</span>
      <code>{path}</code>
    </p>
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
