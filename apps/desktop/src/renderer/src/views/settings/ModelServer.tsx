/** @jsxImportSource react */
// Настройки → «Модель и сервер»: форма провайдера ({@link ProviderForm}), одновременные запросы
// к модели и лимит стоимости задачи.
import type { LunaClient, Settings, SettingsPatch } from "@luna/client";
import { useEffect, useId, useState } from "react";
import { useMessageQueue } from "../../state/message-queue.ts";
import { errorText } from "../../state/settings.ts";
import { Card, type Outcome, OutcomeLine, SectionHead } from "./controls.tsx";
import { ProviderForm } from "./ProviderForm.tsx";

export { KEY_SAVED, TOOLS_NO } from "./ProviderForm.tsx";

function QueueMode({ client }: { client: LunaClient | null }) {
  const { store, view } = useMessageQueue(client, "_");
  const id = useId();
  if (!store) return null;
  return (
    <Card>
      <fieldset className="st-group" disabled={!view.queue || view.pending}>
        <legend className="st-label">Когда Luna занята</legend>
        <p className="st-hint">
          Для приложения, мини-окна и терминала. В Telegram сообщения отправляются сразу.
        </p>
        <div className="st-radios">
          {(["queue", "interrupt"] as const).map((mode) => (
            <label className="st-radio" key={mode}>
              <input
                type="radio"
                name={id}
                value={mode}
                checked={view.queue?.mode === mode}
                onChange={() => void store.act({ action: "mode", mode })}
              />
              <span className="st-radio__text">
                <span>{mode === "queue" ? "В очередь" : "Прерывать и отправлять"}</span>
                <span className="st-hint">
                  {mode === "queue"
                    ? "Luna закончит текущий ответ и перейдёт к следующему сообщению."
                    : "Каждое новое сообщение остановит текущий ответ. Уже выполненные действия сохранятся."}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {view.error && (
        <p role="alert">
          {view.error}{" "}
          <button type="button" className="link" onClick={store.refresh}>
            Повторить
          </button>
        </p>
      )}
    </Card>
  );
}

/** Целое ≥ 1 или пусто (по умолчанию); иначе `undefined` — ошибка ввода. */
function parseConcurrent(text: string): number | null | undefined {
  const t = text.trim();
  if (t === "") return null;
  return /^\d+$/.test(t) && Number(t) >= 1 ? Number(t) : undefined;
}

/** Число ≥ 0 или пусто (без лимита); иначе `undefined`. */
function parseCost(text: string): number | null | undefined {
  const t = text.trim().replace(",", ".");
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

interface ModelServerProps {
  client: LunaClient | null;
  settings: Settings | null;
  patch: (patch: SettingsPatch) => Promise<Settings>;
}
export function ModelServer({ client, settings, patch }: ModelServerProps) {
  const ids = useId();
  const [concurrent, setConcurrent] = useState("");
  const [cost, setCost] = useState("");
  const [limitsOutcome, setLimitsOutcome] = useState<Outcome>(null);
  const loaded = settings !== null;
  // поля лимитов — из настроек, когда они пришли (дальше их правит человек)
  // biome-ignore lint/correctness/useExhaustiveDependencies: только при первой загрузке
  useEffect(() => {
    if (settings === null) return;
    setConcurrent(settings.max_concurrent === null ? "" : String(settings.max_concurrent));
    setCost(settings.max_cost === null ? "" : String(settings.max_cost));
  }, [loaded]);
  const offline = client === null || settings === null;

  const saveLimits = async () => {
    const maxConcurrent = parseConcurrent(concurrent);
    const maxCost = parseCost(cost);
    if (maxConcurrent === undefined) {
      setLimitsOutcome({ kind: "error", text: "Одновременных запросов — целое число от 1." });
      return;
    }
    if (maxCost === undefined) {
      setLimitsOutcome({ kind: "error", text: "Лимит стоимости — число от 0 или пусто." });
      return;
    }
    setLimitsOutcome({ kind: "busy", text: "Сохраняю…" });
    try {
      await patch({ max_concurrent: maxConcurrent, max_cost: maxCost });
      setLimitsOutcome({ kind: "ok", text: "Сохранено" });
    } catch (err) {
      setLimitsOutcome({ kind: "error", text: errorText(err) });
    }
  };

  return (
    <section className="st-panel" aria-labelledby={`${ids}-title`}>
      <SectionHead
        id={`${ids}-title`}
        title="Модель и сервер"
        lead="Облачный провайдер с ключом или свой сервер, совместимый с OpenAI."
      />
      <div className="st-fields">
        <Card>
          <div className="st-fields">
            <ProviderForm client={client} settings={settings} patch={patch} />
          </div>
        </Card>
        <QueueMode client={client} />

        <Card>
          <div className="st-fields">
            <div className="st-row">
              <div className="st-field">
                <label htmlFor={`${ids}-concurrent`}>Одновременных запросов к модели</label>
                <input
                  id={`${ids}-concurrent`}
                  className="st-input st-input--short"
                  inputMode="numeric"
                  value={concurrent}
                  placeholder={
                    settings === null ? "" : `по умолчанию ${settings.max_concurrent_effective}`
                  }
                  onChange={(event) => setConcurrent(event.currentTarget.value)}
                />
              </div>
              <div className="st-field">
                <label htmlFor={`${ids}-cost`}>Лимит стоимости задачи, $</label>
                <input
                  id={`${ids}-cost`}
                  className="st-input st-input--short"
                  inputMode="decimal"
                  value={cost}
                  placeholder="без лимита"
                  onChange={(event) => setCost(event.currentTarget.value)}
                />
              </div>
            </div>
            <div className="st-actions">
              <button
                type="button"
                className="btn"
                disabled={offline || limitsOutcome?.kind === "busy"}
                onClick={() => void saveLimits()}
              >
                Сохранить лимиты
              </button>
            </div>
            <OutcomeLine outcome={limitsOutcome} />
          </div>
        </Card>
      </div>
    </section>
  );
}
