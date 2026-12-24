/** @jsxImportSource react */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { PreviewAdmin, PreviewHours, PreviewStatus } from "../../../../shared/preview.ts";
import { Icon } from "../../components/Icon.tsx";
import { Card, OutcomeLine, SectionHead } from "./controls.tsx";
import "./preview.css";
import type { LunaClient } from "@luna/client";
import { RecognitionSettings } from "./OcrSettings.tsx";

const HOURS: readonly PreviewHours[] = [1, 6, 12, 24, 0];
const POLL_MS = 60_000;

const ERRORS = {
  timeout: "Не удалось сохранить время остановки.",
  pin: "Не удалось изменить закрепление сервера.",
  external: "Не удалось открыть страницу в браузере.",
  stop: "Не удалось остановить сервер.",
  read: "Не удалось обновить список серверов.",
};

export function Preview({ client }: { client?: LunaClient | null }) {
  const ids = useId();
  const request = window.luna?.previewServers;
  const [status, setStatus] = useState<PreviewStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef<{ action: PreviewAdmin | undefined } | null>(null);

  const update = useCallback(
    async (action?: PreviewAdmin) => {
      if (!request) return;
      // Действие может опередить опрос. Запоздалый снимок не должен отменить его результат.
      if (inFlight.current && (!action || inFlight.current.action)) return;
      const pending = { action };
      inFlight.current = pending;
      if (action) setBusy(true);
      try {
        const next = await request(action);
        if (inFlight.current !== pending) return;
        setStatus(next);
        setError(null);
      } catch {
        if (inFlight.current === pending) setError(ERRORS[action?.kind ?? "read"]);
      } finally {
        if (inFlight.current === pending) {
          inFlight.current = null;
          setBusy(false);
        }
      }
    },
    [request],
  );

  useEffect(() => {
    if (!request) return;
    void update();
    const timer = window.setInterval(() => void update(), POLL_MS);
    return () => {
      window.clearInterval(timer);
      inFlight.current = null;
    };
  }, [request, update]);

  return (
    <section className="st-panel st-preview" aria-labelledby={`${ids}-title`}>
      <SectionHead
        id={`${ids}-title`}
        title="Предпросмотр"
        lead="Luna поддерживает до 3 активных страниц одновременно. Скрытые страницы засыпают через 30 минут."
      />
      <div className="st-fields" aria-busy={busy}>
        {client?.ocrStatus && <RecognitionSettings client={client} />}
        {!request ? (
          <p className="st-hint" role="status">
            Управление локальными серверами недоступно.
          </p>
        ) : status === null && !error ? (
          <p className="st-hint" role="status">
            Загружаю настройки предпросмотра…
          </p>
        ) : null}
        {status && (
          <>
            <Card>
              <div className="st-field">
                <div className="st-preview__timeout">
                  <label className="st-label" htmlFor={`${ids}-hours`}>
                    Останавливать серверы при простое
                  </label>
                  <select
                    className="st-input"
                    id={`${ids}-hours`}
                    aria-describedby={`${ids}-activity`}
                    value={status.hours}
                    disabled={busy}
                    onChange={(event) => {
                      const hours = HOURS[event.currentTarget.selectedIndex];
                      if (hours !== undefined) void update({ kind: "timeout", hours });
                    }}
                  >
                    {HOURS.map((hours) => (
                      <option key={hours} value={hours}>
                        {hours === 0
                          ? "Никогда"
                          : `Через ${hours} ч${hours === 24 ? " (по умолчанию)" : ""}`}
                      </option>
                    ))}
                  </select>
                </div>
                <p className="st-hint" id={`${ids}-activity`}>
                  Внешние запросы и действия на странице запускают отсчёт простоя заново.
                </p>
              </div>
            </Card>
            <div className="st-field">
              <h3 className="st-label" id={`${ids}-servers`}>
                Локальные серверы
              </h3>
              {status.servers.length === 0 ? (
                <p className="st-hint" role="status">
                  Нет работающих серверов.
                </p>
              ) : (
                <>
                  <p className="st-hint">
                    Закреплённый сервер работает до ручной остановки или выхода из Luna.
                  </p>
                  <Card>
                    <ul className="st-list" aria-labelledby={`${ids}-servers`}>
                      {status.servers.map((server) => (
                        <ServerRow key={server.id} server={server} busy={busy} update={update} />
                      ))}
                    </ul>
                  </Card>
                </>
              )}
            </div>
          </>
        )}
        {error && (
          <div className="st-field">
            <OutcomeLine outcome={{ kind: "error", text: error }} />
            <div className="st-actions">
              <button
                type="button"
                className="btn btn--small"
                disabled={busy}
                onClick={() => void update()}
              >
                Обновить
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function ServerRow({
  server,
  busy,
  update,
}: {
  server: PreviewStatus["servers"][number];
  busy: boolean;
  update: (action: PreviewAdmin) => Promise<void>;
}) {
  const { id, title, url, pinned, lastUsed } = server;
  const pin = pinned ? "Открепить" : "Закрепить";
  return (
    <li className="st-list__row st-preview__server">
      <div className="st-project__text">
        <span className="st-label">{title}</span>
        <span className="st-list__text">{url}</span>
        <span className="st-hint">
          {pinned && (
            <span className="st-preview__pinned">
              <Icon name="pin" size={14} />
              Закреплён
            </span>
          )}
          Последняя активность{" "}
          {new Date(lastUsed).toLocaleString("ru-RU", {
            dateStyle: "short",
            timeStyle: "short",
          })}
        </span>
      </div>
      <div className="st-actions">
        <button
          type="button"
          className="btn btn--small"
          disabled={busy}
          aria-label={`Открыть в браузере — ${title}`}
          onClick={() => void update({ kind: "external", id })}
        >
          Открыть в браузере
        </button>
        <button
          type="button"
          className="btn btn--small"
          disabled={busy}
          aria-label={`${pin} — ${title}`}
          onClick={() => void update({ kind: "pin", id })}
        >
          {pin}
        </button>
        <button
          type="button"
          className="btn btn--small btn--danger"
          disabled={busy}
          aria-label={`Остановить — ${title}`}
          onClick={() => void update({ kind: "stop", id })}
        >
          Остановить
        </button>
      </div>
    </li>
  );
}
