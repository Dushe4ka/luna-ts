/** @jsxImportSource react */
import type { AutomationDebugCommand, AutomationsClient, AutomationTrial } from "@luna/client";
import { AutomationId, AutomationItem, AutomationTrigger } from "@luna/protocol";
import { useAutomations } from "@luna/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { EditorTools } from "./Editor.tsx";
import { title } from "./Graph.tsx";

import { useInspection } from "./History.tsx";

const observed = new Set(["file", "table", "web", "rss"]);
const modelTypes = new Set([
  "ai",
  "model",
  "analyze",
  "semantic",
  "classify",
  "extract",
  "summarize",
  "verify",
]);

type Action = AutomationDebugCommand["action"];
function example(text: string) {
  try {
    return AutomationItem.safeParse({ id: "example", fields: JSON.parse(text) }).data;
  } catch {
    return undefined;
  }
}

export function Debugger(tools: EditorTools) {
  const { draft: local, dirty, conflict, path } = tools;
  const { details } = useAutomations(tools.store);
  const [published, setPublished] = useState(false);
  const active =
    details?.definition.state === "active" &&
    details.definition.automationId === local.automationId &&
    details.published;
  const draft =
    active && local.draftId && published
      ? {
          ...local,
          content: active,
          revision: 0,
          draftId: "",
          baseVersion: details.definition.currentVersion,
          definitionRevision: details.definition.revision,
        }
      : local;
  if (details?.definition.state === "archived" || details?.definition.state === "attention")
    return <p role="status">Проба недоступна для этого сценария.</p>;
  if (conflict) return <p role="alert">Загрузите новую версию перед пробой.</p>;
  if (dirty || !draft.automationId || (!draft.draftId && !draft.baseVersion))
    return <p role="status">Сохраните черновик перед серверной пробой.</p>;
  if (path.length) return <p role="status">Для пробы вернитесь к родительской схеме.</p>;
  return (
    <>
      {active && local.draftId && (
        <label>
          Версия для пробы
          <select
            value={published ? "live" : "draft"}
            onChange={(e) => setPublished(e.currentTarget.value === "live")}
          >
            <option value="draft">Черновик · {local.revision}</option>
            <option value="live">Опубликована · {details.definition.currentVersion}</option>
          </select>
        </label>
      )}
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
        draft={draft}
        separateTarget={draft.draftId !== local.draftId}
        live={!!active && !draft.draftId && draft.baseVersion === details.definition.currentVersion}
      />
    </>
  );
}

function ServerTrial({
  draft,
  store,
  cards = [],
  selectedId: editorTarget,
  separateTarget,
  live,
}: EditorTools & { live: boolean; separateTarget: boolean }) {
  const nodes = draft.content.graph.nodes;
  // Выделение на схеме принадлежит открытой в редакторе версии.
  const [publishedTarget, setPublishedTarget] = useState("");
  const target = separateTarget ? publishedTarget : editorTarget;
  const selectedId = nodes.find((n) => n.nodeId === target)?.nodeId;
  const sources = nodes.filter(
    (n) => AutomationTrigger.safeParse({ type: n.type, nodeId: n.nodeId }).success,
  );
  const [source, setSource] = useState(sources.length === 1 ? (sources[0]?.nodeId ?? "") : "");
  const [sample, setSample] = useState("");
  const [ref, setRef] = useState("");
  const [manual, setManual] = useState(false);
  const [objectVersion, setObjectVersion] = useState("");
  const [modelId, setModelId] = useState("");
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [consent, setConsent] = useState(false);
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
  const canRead = live && sources.some((n) => n.nodeId === source && observed.has(n.type));
  const reading = sample === "read";
  const { runs } = useAutomations(store);
  const list = useCallback(
    async (api: AutomationsClient, id: string, signal: AbortSignal) => {
      if (!reading || !canRead || trial || manual) return [];
      const page = await api.history(id, { source, nodeId: source, limit: 100 }, signal);
      return page.items.filter(
        (i) =>
          i.source === source &&
          i.nodeId === source &&
          i.version === baseVersion &&
          i.replay &&
          i.replay.ref === i.stepId &&
          i.replay.expiresAt > Date.now() &&
          runs.some(
            (r) => r.runId === i.runId && r.finishedAt === null && r.version === baseVersion,
          ),
      );
    },
    [reading, canRead, trial, manual, source, baseVersion, runs],
  );
  const observations = useInspection(store, list);
  const observedItem = observations.data?.find((i) => i.replay?.ref === ref);
  const readVersion = manual ? objectVersion : observedItem?.replay?.version;
  const read =
    canRead &&
    reading &&
    readVersion &&
    AutomationId.safeParse(ref).success &&
    AutomationId.safeParse(readVersion).success
      ? { ref, version: readVersion }
      : undefined;

  const models = live ? nodes.filter((n) => modelTypes.has(n.type)) : [];
  const model = models.find((n) => n.nodeId === modelId);
  const modelName = typeof model?.config.model === "string" ? model.config.model : name.trim();
  const origin = trial?.steps.find((s) => s.nodeId === source)?.value;
  const values = sample ? origin : input?.fields;
  const keys =
    values && typeof values === "object" && !Array.isArray(values)
      ? Object.keys(values).filter((k) => AutomationId.safeParse(k).success)
      : [];
  const ready =
    !!model &&
    AutomationId.safeParse(modelName).success &&
    chosen.length > 0 &&
    chosen.length <= 64 &&
    chosen.every((k) => keys.includes(k));
  const invalid =
    (!trial && (!source || (reading ? !read : !sample && !input))) ||
    (!!modelId && (!ready || !consent));
  function resetInput(next: string) {
    setSample(next);
    setManual(false);
    setRef("");
    setObjectVersion("");
    setModelId("");
    setChosen([]);
    setConsent(false);
    setError("");
  }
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
        if (reading) {
          if (!read) return;
          cmd.read = read;
        } else if (sample) cmd.sample = sample.slice(4);
        else if (input) cmd.input = input;
      }
      if (["pin", "unpin", "until", "block"].includes(action)) {
        if (!selectedId) return;
        cmd.target = selectedId;
      }
      if (["step", "run", "resume", "until", "block"].includes(action)) {
        if (invalid) return;
        cmd.breakpoints = stop ? [stop] : [];
        if (modelId && ready && consent)
          cmd.model = { nodeId: modelId, name: modelName, fields: chosen, consent: true };
        setConsent(false);
      }
    }
    lock.current = true;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const result = await store.inspect(automationId, async (api, signal) => {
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
      });
      if (!alive.current) return;
      if (result.status === "checked") setMessage("Схема прошла проверку");
      else if (result.status === "cancelled") {
        current.current = null;
        setTrial(null);
        setMessage("Проба остановлена");
        setModelId("");
        setChosen([]);
        setConsent(false);
      } else {
        setTrial(result);
        if (action === "pin") setMessage("Результат шага закреплён на сервере");
        if (action === "unpin") {
          setMessage("Закрепление снято");
          if (sample === `pin:${selectedId}`) resetInput("");
        }
      }
    } catch {
      if (!alive.current) return;
      setError("Сервер не подтвердил действие. Проверьте версию схемы, доступ и пример.");
      if (action !== "pin" && action !== "unpin" && action !== "check") {
        setTrial(null);
        setModelId("");
        setChosen([]);
        setConsent(false);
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
          Проба не записывает данные в проект и не отправляет сообщения. Модель вызывается только с
          вашего согласия.
        </small>
      )}
      <div
        className="ae-row"
        style={
          separateTarget
            ? {
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 12rem), 1fr))",
              }
            : undefined
        }
      >
        {!trial && (
          <>
            <label>
              Источник пробы
              <select
                value={source}
                disabled={busy}
                onChange={(e) => {
                  setSource(e.currentTarget.value);
                  resetInput("");
                }}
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
                onChange={(e) => resetInput(e.currentTarget.value)}
              >
                <option value="">Свой пример</option>
                {canRead && <option value="read">Читать из источника</option>}
                {nodes.map((n) => (
                  <option key={n.nodeId} value={`pin:${n.nodeId}`}>
                    Закрепление · {title(n, cards)}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        {separateTarget && (
          <label>
            Блок опубликованной версии
            <select
              value={publishedTarget}
              disabled={busy}
              onChange={(e) => {
                setPublishedTarget(e.currentTarget.value);
                setConsent(false);
              }}
            >
              <option value="">Выберите блок</option>
              {nodes.map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.label && `${n.label} · `}
                  {n.type} · {n.nodeId}
                </option>
              ))}
            </select>
          </label>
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
        (reading ? (
          <fieldset disabled={busy} className="ae-trial-options">
            <legend>Реальное чтение</legend>
            <small>Сервер проверит доступ и версию объекта перед чтением.</small>
            {manual ? (
              <div className="ae-row">
                <label>
                  ID принятого объекта
                  <input value={ref} onInput={(e) => setRef(e.currentTarget.value)} />
                </label>
                <label>
                  Версия объекта
                  <input
                    value={objectVersion}
                    onInput={(e) => setObjectVersion(e.currentTarget.value)}
                  />
                </label>
              </div>
            ) : (
              <>
                <label>
                  Объект источника
                  <select value={ref} onChange={(e) => setRef(e.currentTarget.value)}>
                    <option value="">Выберите объект</option>
                    {observations.data?.map((i) => (
                      <option key={i.seq} value={i.stepId}>
                        {i.stepId} · {i.replay?.version}
                      </option>
                    ))}
                  </select>
                </label>
                {observations.error ? (
                  <p role="alert">Не удалось загрузить объекты.</p>
                ) : (
                  !observations.data?.length && (
                    <p role="status">
                      {observations.data
                        ? "В текущих запусках нет доступных примеров."
                        : "Читаю журнал…"}
                    </p>
                  )
                )}
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setManual(!manual);
                setRef("");
                setObjectVersion("");
              }}
            >
              {manual ? "Выбрать из журнала" : "Указать ID и версию"}
            </button>
          </fieldset>
        ) : sample ? (
          <small>Нужно заранее закрепить результат этого шага в той же версии.</small>
        ) : (
          <label>
            Поля примера в JSON без секретов
            <textarea
              rows={2}
              disabled={busy}
              value={fields}
              aria-invalid={!input}
              onInput={(e) => {
                setFields(e.currentTarget.value);
                setConsent(false);
                setChosen([]);
              }}
            />
          </label>
        ))}
      {!sample && !input && <small role="alert">Укажите объект JSON с полями примера.</small>}
      {models.length > 0 && (!trial || paused) && (!sample || keys.length > 0) && (
        <fieldset disabled={busy} className="ae-trial-options">
          <legend>Проба с моделью</legend>
          <label>
            Вызов модели
            <select
              value={modelId}
              onChange={(e) => {
                setModelId(e.currentTarget.value);
                setChosen([]);
                setConsent(false);
                setName("");
              }}
            >
              <option value="">Без вызова модели</option>
              {models.map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {title(n, cards)} · {n.nodeId}
                </option>
              ))}
            </select>
          </label>
          {model && (
            <>
              {typeof model.config.model !== "string" && (
                <label>
                  Имя модели, разрешённой в этой версии
                  <input
                    value={name}
                    onInput={(e) => {
                      setName(e.currentTarget.value);
                      setConsent(false);
                    }}
                  />
                </label>
              )}
              <p>Поля для передачи · {chosen.length} из 64</p>
              {!keys.length && <small>Добавьте поля в пример.</small>}
              <div className="ae-row">
                {keys.map((k) => (
                  <label key={k} className="ae-check">
                    <input
                      type="checkbox"
                      checked={chosen.includes(k)}
                      disabled={chosen.length >= 64 && !chosen.includes(k)}
                      onChange={(e) => {
                        setChosen(
                          e.currentTarget.checked ? [...chosen, k] : chosen.filter((f) => f !== k),
                        );
                        setConsent(false);
                      }}
                    />
                    {k}
                  </label>
                ))}
              </div>
              <label className="ae-check">
                <input
                  type="checkbox"
                  disabled={!ready}
                  checked={consent}
                  onChange={(e) => setConsent(e.currentTarget.checked)}
                />
                <span>
                  Разрешаю передать выбранные поля модели {modelName} и оплатить вызовы этого блока
                  до следующей остановки.
                </span>
              </label>
            </>
          )}
        </fieldset>
      )}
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
          <button type="button" disabled={busy || invalid} onClick={() => send("step")}>
            Шаг
          </button>
        )}
        {paused && (
          <button type="button" disabled={busy || invalid} onClick={() => send("resume")}>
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
