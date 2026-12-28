/** @jsxImportSource react */
import type { AutomationDebugCommand, AutomationsClient, AutomationTrial } from "@luna/client";
import { AutomationItem, AutomationTrigger } from "@luna/protocol";
import { useEffect, useRef, useState } from "react";
import type { EditorTools } from "./Editor.tsx";
import { title } from "./Graph.tsx";

type Action = AutomationDebugCommand["action"];
function example(text: string) {
  try {
    return AutomationItem.safeParse({ id: "example", fields: JSON.parse(text) }).data;
  } catch {
    return undefined;
  }
}

export function Debugger(tools: EditorTools) {
  const { draft, dirty, conflict, path } = tools;
  if (conflict) return <p role="alert">Загрузите новую версию перед пробой.</p>;
  if (dirty || !draft.automationId || (!draft.draftId && !draft.baseVersion))
    return <p role="status">Сохраните черновик перед серверной пробой.</p>;
  if (path.length) return <p role="status">Для пробы вернитесь к родительской схеме.</p>;
  return (
    <ServerTrial
      key={JSON.stringify([
        draft.sessionId,
        draft.automationId,
        draft.draftId,
        draft.revision,
        draft.definitionRevision,
        draft.baseVersion,
      ])}
      {...tools}
    />
  );
}

function ServerTrial({ draft, store, cards = [], selectedId }: EditorTools) {
  const nodes = draft.content.graph.nodes;
  const sources = nodes.filter(
    (n) => AutomationTrigger.safeParse({ type: n.type, nodeId: n.nodeId }).success,
  );
  const [source, setSource] = useState(sources.length === 1 ? (sources[0]?.nodeId ?? "") : "");
  const [sample, setSample] = useState("");
  const [fields, setFields] = useState("{}");
  const [stop, setStop] = useState("");
  const [trial, setTrial] = useState<AutomationTrial | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const current = useRef<{ api: AutomationsClient; id: string } | null>(null);
  const alive = useRef(false);
  const lock = useRef(false);
  const { automationId, baseVersion, revision, draftId } = draft;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const open = current.current;
      if (open)
        void open.api
          .debug(automationId, {
            action: "exit",
            id: open.id,
            version: baseVersion,
            ...(draftId ? { draftRevision: revision } : {}),
          })
          .catch(() => {});
    };
  }, [automationId, baseVersion, revision, draftId]);
  const input = example(fields);
  const invalid = !source || (!sample && !input);
  const paused = trial?.status === "paused";
  const targetReady = trial?.steps.some((s) => s.nodeId === selectedId);
  async function send(action: Action) {
    if (lock.current) return;
    const version = { version: baseVersion, ...(draftId ? { draftRevision: revision } : {}) };
    const cmd: AutomationDebugCommand = { action, ...version };
    if (action !== "check") {
      if (trial) cmd.id = trial.id;
      else {
        if (invalid) return;
        cmd.source = source;
        if (sample) cmd.sample = sample;
        else if (input) cmd.input = input;
      }
      if (["pin", "unpin", "until", "block"].includes(action)) {
        if (!selectedId) return;
        cmd.target = selectedId;
      }
      if (["step", "run", "resume", "until", "block"].includes(action))
        cmd.breakpoints = stop ? [stop] : [];
    }
    lock.current = true;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      // У нового сценария до повторного открытия нет выбранной карточки.
      // ID и ревизию берём из ответа на сохранение в этой сессии.
      const selection = store.getSnapshot().selectedId;
      const result = await store.inspect(
        selection === null ? null : automationId,
        async (api, signal) => {
          if (api.sessionId !== draft.sessionId) throw Error("session_changed");
          const response = await api.debug(automationId, cmd, signal);
          if (response.status !== "checked" && response.status !== "cancelled") {
            if (!alive.current)
              void api
                .debug(automationId, { ...version, id: response.id, action: "exit" })
                .catch(() => {});
            else current.current = { api, id: response.id };
          }
          return response;
        },
      );
      if (!alive.current) return;
      if (result.status === "checked") setMessage("Схема прошла проверку");
      else if (result.status === "cancelled") {
        current.current = null;
        setTrial(null);
        setMessage("Проба остановлена");
      } else {
        setTrial(result);
        if (action === "pin") setMessage("Результат шага закреплён на сервере");
        if (action === "unpin") {
          setMessage("Закрепление снято");
          if (sample === selectedId) setSample("");
        }
      }
    } catch {
      if (!alive.current) return;
      setError("Сервер не подтвердил действие. Проверьте версию схемы, доступ и пример.");
      if (action !== "pin" && action !== "unpin" && action !== "check") {
        setTrial(null);
        const open = current.current;
        current.current = null;
        if (open)
          void open.api
            .debug(automationId, { ...version, id: open.id, action: "exit" })
            .catch(() => {});
      }
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return (
    <section aria-label="Отладка" aria-busy={busy}>
      <div className="ae-row">
        <strong>
          Серверная проба · {draftId ? `черновик ${revision}` : `версия ${baseVersion}`}
        </strong>
        <button type="button" disabled={busy} onClick={() => send("check")}>
          Проверить схему
        </button>
      </div>
      {trial && (
        <p role="status">
          {paused ? `Пауза перед шагом ${trial.next}` : "Проба завершена"} · Шагов{" "}
          {trial.steps.length}
        </p>
      )}
      {!trial && (
        <small>
          Пример обрабатывается на сервере. Без записи в проект, отправок и вызовов модели. Имитация
          отмечена у каждого такого шага.
        </small>
      )}
      <div className="ae-row">
        {!trial && (
          <>
            <label>
              Источник пробы
              <select
                value={source}
                disabled={busy}
                onChange={(e) => setSource(e.currentTarget.value)}
              >
                <option value="">Выберите источник</option>
                {sources.map((n) => (
                  <option key={n.nodeId} value={n.nodeId}>
                    {title(n, cards)} · {n.nodeId}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Вход пробы
              <select
                disabled={busy}
                value={sample}
                onChange={(e) => setSample(e.currentTarget.value)}
              >
                <option value="">Свой пример</option>
                {nodes.map((n) => (
                  <option key={n.nodeId} value={n.nodeId}>
                    Закрепление · {title(n, cards)}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <label>
          Точка остановки
          <select value={stop} disabled={busy} onChange={(e) => setStop(e.currentTarget.value)}>
            <option value="">Без остановки</option>
            {nodes.map((n) => (
              <option key={n.nodeId} value={n.nodeId}>
                {title(n, cards)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!trial &&
        (sample ? (
          <small>Нужно заранее закрепить результат этого шага в той же версии.</small>
        ) : (
          <label>
            Поля примера в JSON без секретов
            <textarea
              rows={2}
              disabled={busy}
              value={fields}
              aria-invalid={!input}
              onInput={(e) => setFields(e.currentTarget.value)}
            />
          </label>
        ))}
      {!sample && !input && <small role="alert">Укажите объект JSON с полями примера.</small>}
      <div className="ae-row">
        {!trial && (
          <>
            <button type="button" disabled={busy || invalid} onClick={() => send("run")}>
              Пройти схему
            </button>
            <button
              type="button"
              disabled={busy || invalid || !selectedId}
              onClick={() => send("block")}
            >
              Один блок
            </button>
            <button
              type="button"
              disabled={busy || invalid || !selectedId}
              onClick={() => send("until")}
            >
              До шага
            </button>
          </>
        )}
        {(!trial || paused) && (
          <button type="button" disabled={busy || (!trial && invalid)} onClick={() => send("step")}>
            Шаг
          </button>
        )}
        {paused && (
          <button type="button" disabled={busy} onClick={() => send("resume")}>
            Продолжить
          </button>
        )}
        {trial && (
          <>
            <button type="button" disabled={busy || !targetReady} onClick={() => send("pin")}>
              Закрепить выход выбранного шага
            </button>
            <button type="button" disabled={busy || !selectedId} onClick={() => send("unpin")}>
              Снять закрепление
            </button>
            <button type="button" disabled={busy} onClick={() => send(paused ? "cancel" : "exit")}>
              {paused ? "Стоп" : "Закрыть пробу"}
            </button>
          </>
        )}
      </div>
      {busy && <small role="status">Ожидаю ответ сервера…</small>}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {trial?.steps.map((step) => (
        <details key={step.stepId}>
          <summary>
            {step.nodeId} · {step.simulated ? "Имитация" : "Выполнено на примере"}
          </summary>
          <pre style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(step.value, null, 2)}</pre>
        </details>
      ))}
    </section>
  );
}
