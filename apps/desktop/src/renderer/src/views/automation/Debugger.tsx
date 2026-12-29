/** @jsxImportSource react */
import {
  type AutomationDebugCommand,
  AutomationError,
  type AutomationsClient,
  type AutomationTrial,
} from "@luna/client";
import {
  type AutomationCard,
  type AutomationGraph,
  AutomationId,
  AutomationItem,
  AutomationTrigger,
  type AutomationValue,
} from "@luna/protocol";
import { type AutomationsView, useAutomations } from "@luna/react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { formatValue } from "./bindingFields.ts";
import type { EditorTools } from "./Editor.tsx";
import { Glyph } from "./Glyph.tsx";
import { portNames, title } from "./Graph.tsx";
import { useInspection } from "./History.tsx";
import { clearTrialRoute, previewValue, rememberTrial } from "./trialData.ts";
import { trialPath } from "./trialRoute.ts";
import "./bindings.css";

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
    const item = AutomationItem.safeParse({ id: "example", fields: JSON.parse(text) }).data;
    if (item && JSON.stringify(item.fields) === JSON.stringify(previewValue(item.fields)))
      return item;
  } catch {
    return undefined;
  }
}

// Публичные примеры для режима имитации. Эти имена не служат путями чтения.
const examples = [
  { path: "Договор Север.pdf", amount: 720000, label: "Север · 720 000 ₽" },
  { path: "Договор Маяк.pdf", amount: 280000, label: "Маяк · 280 000 ₽" },
  { path: "Договор Атлас.pdf", amount: 500000, label: "Атлас · 500 000 ₽" },
  { path: "Скан без текста.pdf", amount: undefined, label: "Скан без текста" },
];
type DebuggerProps = EditorTools & { until?: boolean };

export function Debugger(tools: DebuggerProps) {
  const view = useAutomations(tools.store);
  const { sessionId, selectedId, enabled, connectionLost } = view;
  const { draft } = tools;
  if (
    (!enabled && !connectionLost) ||
    sessionId !== draft.sessionId ||
    selectedId !== (draft.automationId || null)
  )
    return null;
  return (
    <TrialPanel
      key={JSON.stringify([sessionId, selectedId, draft.draftId])}
      tools={tools}
      view={view}
    />
  );
}

function TrialPanel({ tools, view }: { tools: DebuggerProps; view: AutomationsView }) {
  const { draft: local, dirty, conflict, path, until } = tools;
  const { details, enabled } = view;
  const [published, setPublished] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const publication =
    details?.definition.state === "active" &&
    details.definition.automationId === local.automationId &&
    details.published
      ? {
          ...(published ? { content: details.published } : {}),
          baseVersion: details.definition.currentVersion,
          definitionRevision: details.definition.revision,
        }
      : null;
  // При EOF ключ уже открытой пробы не должен переключаться с публикации на черновик.
  const opened = useRef<typeof publication | undefined>(undefined);
  const active = enabled ? publication : opened.current;
  const draft =
    active?.content && local.draftId ? { ...local, ...active, revision: 0, draftId: "" } : local;
  const notice = useRef<HTMLParagraphElement>(null);
  const unavailable =
    details?.definition.state === "archived" || details?.definition.state === "attention";
  const unsaved = dirty || !draft.automationId || (!draft.draftId && !draft.baseVersion);
  const hint = unavailable
    ? "Проба недоступна для этого сценария."
    : conflict
      ? "Загрузите новую версию перед пробой."
      : unsaved
        ? until
          ? "Сохраните черновик, затем нажмите «Проверить до шага». Проба остановится перед выбранным шагом."
          : "Сохраните черновик перед серверной пробой."
        : path.length
          ? "Для пробы вернитесь к родительской схеме."
          : "";
  useEffect(() => {
    if (until && hint) notice.current?.focus();
  }, [until, hint]);
  useEffect(() => {
    if (hint) opened.current = undefined;
    else if (enabled) opened.current = publication;
  }, [hint, enabled, publication]);
  if (active === undefined) return null;
  if (hint)
    return (
      <>
        <p role={conflict ? "alert" : "status"} ref={notice} tabIndex={-1}>
          {hint}
        </p>
        {!conflict && !unavailable && unsaved && tools.saveDraft && (
          <button className="btn btn--primary" type="button" onClick={tools.saveDraft}>
            Сохранить для пробы
          </button>
        )}
      </>
    );
  return (
    <>
      {active && local.draftId && (
        <label>
          Версия для пробы
          <select
            disabled={!enabled}
            value={published ? "live" : "draft"}
            onChange={(e) => {
              clearTrialRoute(local.content.graph);
              setPublished(e.currentTarget.value === "live");
            }}
          >
            <option value="draft">Черновик · {local.revision}</option>
            <option value="live">Опубликована · {active.baseVersion}</option>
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
          attempt,
        ])}
        reset={() => setAttempt((a) => a + 1)}
        {...tools}
        draft={draft}
        separateTarget={draft.draftId !== local.draftId}
        live={!!active && !draft.draftId && draft.baseVersion === active.baseVersion}
      />
    </>
  );
}

function ServerTrial({
  reset,
  draft,
  store,
  cards = [],
  selectedId: editorTarget,
  until,
  separateTarget,
  live,
}: DebuggerProps & { reset: () => void; live: boolean; separateTarget: boolean }) {
  const graph = draft.content.graph;
  const nodes = graph.nodes;
  // Выделение на схеме принадлежит открытой в редакторе версии.
  const [publishedTarget, setPublishedTarget] = useState("");
  const target = separateTarget ? publishedTarget : editorTarget;
  const selected = nodes.find((n) => n.nodeId === target);
  const selectedId = selected?.nodeId;
  const untilButton = useRef<HTMLButtonElement>(null);
  const untilHint = useId();
  const focusTarget = until && !separateTarget && selectedId;
  useEffect(() => {
    if (focusTarget) untilButton.current?.focus();
  }, [focusTarget]);
  const sources = useMemo(
    () =>
      nodes.filter((n) => AutomationTrigger.safeParse({ type: n.type, nodeId: n.nodeId }).success),
    [nodes],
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
  const [preset, setPreset] = useState("0");
  const hasExamples =
    !sample &&
    sources.some((n) => n.nodeId === source && n.type === "file") &&
    nodes.some(
      (n) => n.type === "read" && n.config.sourceId === source && n.config.extract === "amount",
    );
  const contract = hasExamples && preset !== "" ? examples[Number(preset)] : undefined;
  const input = useMemo(
    () =>
      example(contract ? JSON.stringify({ path: contract.path, amount: contract.amount }) : fields),
    [fields, contract],
  );
  const [savedInput, setSavedInput] = useState("");
  const canRead = live && sources.some((n) => n.nodeId === source && observed.has(n.type));
  const reading = sample === "read";
  const { runs, enabled } = useAutomations(store);
  const blocked = busy || !enabled;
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
    setMessage("");
    setManual(false);
    setRef("");
    setObjectVersion("");
    setModelId("");
    setChosen([]);
    setConsent(false);
    setError("");
  }
  const paused = trial?.status === "paused";
  const next = paused && nodes.find((n) => n.nodeId === trial.next);
  const targetReady = trial?.steps.some((s) => s.nodeId === selectedId);
  async function send(action: Action, targetId = selectedId) {
    if (lock.current || !enabled) return;
    const version = { version: baseVersion, ...(draftId ? { draftRevision: revision } : {}) };
    const saveOnly = action === "pin" && !trial;
    const cmd: AutomationDebugCommand = { action, ...version };
    if (action !== "check") {
      if (trial) cmd.id = trial.id;
      else {
        if (saveOnly ? !source || !input || !!sample || targetId !== source : invalid) return;
        cmd.source = source;
        if (reading) {
          if (!read) return;
          cmd.read = read;
        } else if (sample) cmd.sample = sample.slice(4);
        else if (input) cmd.input = input;
      }
      if (["pin", "unpin", "until", "block"].includes(action)) {
        if (!targetId) return;
        cmd.target = targetId;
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
    if (!separateTarget && !trial) clearTrialRoute(graph);
    setBusy(true);
    setMessage("");
    setError("");
    let inspection: AbortSignal | undefined;
    try {
      const result = await store.inspect(automationId, async (api, signal) => {
        if (api.sessionId !== draft.sessionId) throw Error("session_changed");
        inspection = signal;
        if (saveOnly) {
          // Сервер закрепляет только выход уже выполненного шага. Ограничиваем
          // пробу самим событием, без продолжения, чтения и вызова модели.
          const one = await api.debug(automationId, { ...cmd, action: "block" }, signal);
          const ref = { ...version, id: one.id };
          try {
            if (!alive.current || !one.steps.some((step) => step.nodeId === source))
              throw Error("missing_source");
            return await api.debug(automationId, { ...ref, action: "pin", target: source }, signal);
          } finally {
            await api.debug(automationId, { ...ref, action: "exit" }).catch(() => {});
          }
        }
        // После явного exit ни обработчик ошибки, ни размонтирование не должны повторять POST.
        if (action === "exit") current.current = null;
        const response = await api.debug(automationId, cmd, signal);
        if (signal.aborted) return response;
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
      if (result.status === "checked") {
        setMessage("Схема прошла проверку");
      } else if (result.status === "cancelled") {
        current.current = null;
        if (!separateTarget) clearTrialRoute(graph);
        setTrial(null);
        setMessage("Проба остановлена");
        setModelId("");
        setChosen([]);
        setConsent(false);
      } else {
        // Проба опубликованной версии не меняет примеры открытого черновика.
        const clean = rememberTrial(separateTarget ? null : graph, result, {
          outputsOnly: action === "pin" || action === "unpin",
        });
        if (saveOnly) resetInput(`pin:${source}`);
        else setTrial(clean);
        if (action === "until" && result.status === "ok" && selected)
          setMessage(`Шаг «${title(selected, cards)}» не встретился на этом пути.`);
        if (action === "pin") {
          if (targetId === source) setSavedInput(source);
          setMessage(
            saveOnly ? "Вход сохранён и выбран для пробы" : "Результат шага закреплён на сервере",
          );
        }
        if (action === "unpin") {
          setMessage("Закрепление снято");
          if (savedInput === targetId) setSavedInput("");
          if (sample === `pin:${targetId}`) resetInput("");
        }
      }
    } catch (reason) {
      if (!alive.current) return;
      if (inspection?.aborted) {
        setError("Результат действия не подтверждён. Команда могла выполниться на сервере.");
        return;
      }
      const issue = reason instanceof AutomationError ? reason : null;
      const target = issue?.nodeId ? nodes.find((n) => n.nodeId === issue.nodeId) : undefined;
      if (target) {
        const hint =
          target.type === "script"
            ? issue?.code === "invalid_script"
              ? "Проверьте синтаксис кода."
              : issue?.code === "limit"
                ? "Превышен лимит вычисления."
                : "Проверьте код и входные данные."
            : target.type === "read" &&
                target.config.extract === "amount" &&
                contract &&
                contract.amount === undefined
              ? "В скане нет текста с суммой. Выберите другой пример или добавьте распознавание."
              : target.type === "approval"
                ? "Проверьте поля и срок ожидания решения."
                : "Проверьте параметры шага и входные данные.";
        setError(`Шаг «${title(target, cards)}». ${hint}`);
      } else setError("Сервер не подтвердил действие. Проверьте версию схемы, доступ и пример.");
      if (!separateTarget) {
        if (action !== "check") rememberTrial(graph, null, { error: target?.nodeId });
        else if (target && !trial) clearTrialRoute(graph, target.nodeId);
      }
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
    <section aria-label="Отладка" aria-busy={busy} className="ae-trial">
      <div className="ae-row ae-trial-version">
        <small>{draftId ? `Черновик ${revision}` : `Версия ${baseVersion}`}</small>
        <button type="button" disabled={blocked} onClick={() => send("check")}>
          Проверить схему
        </button>
      </div>
      {trial && (
        <p role="status" className="ae-trial-status" data-paused={paused} aria-atomic="true">
          <Glyph name={paused ? "clock" : "check"} />
          <span>
            {paused ? `Пауза перед шагом ${trial.next ?? ""}` : "Проба завершена"}
            {next && ` · ${title(next, cards)}`} · Шагов {trial.steps.length}
          </span>
        </p>
      )}
      {!trial && (
        <small className="ae-trial-info">
          <Glyph name="shield" size={16} />
          <span>
            Серверная проба не меняет файлы проекта и не отправляет сообщения. Вызов модели требует
            вашего согласия.
          </span>
        </small>
      )}
      <div className="ae-trial-fields">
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
                    {savedInput === n.nodeId ? "Сохранённый вход" : "Закрепление"} ·{" "}
                    {title(n, cards)}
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
        {(!trial || paused) && (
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
        )}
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
          <small>
            {sample === `pin:${savedInput}`
              ? "Пример сохранён для этой версии."
              : "Нужно заранее закрепить результат этого шага в той же версии."}
          </small>
        ) : (
          <>
            {hasExamples && (
              <label>
                Договор для пробы
                <select
                  disabled={busy}
                  value={preset}
                  onChange={(e) => {
                    setPreset(e.currentTarget.value);
                    resetInput("");
                    if (!separateTarget) clearTrialRoute(graph);
                  }}
                >
                  {examples.map((c, index) => (
                    <option key={c.path} value={index}>
                      {c.label}
                    </option>
                  ))}
                  <option value="">Ввести свои данные</option>
                </select>
              </label>
            )}
            {!contract && (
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
            )}
          </>
        ))}
      {!sample && !input && (
        <small role="alert">Укажите объект JSON без секретов и закрытых полей.</small>
      )}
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
      {!trial && focusTarget && selected && (
        <small id={untilHint}>
          {!source && "Выберите источник пробы. "}
          Проба остановится перед шагом «{title(selected, cards)}», если он окажется на пути.
        </small>
      )}
      <div className="ae-row ae-trial-actions">
        {!trial && (
          <>
            <button
              type="button"
              className={focusTarget ? undefined : "btn btn--primary"}
              disabled={blocked || invalid}
              onClick={() => send("run")}
            >
              Пройти схему
            </button>
            <button
              type="button"
              disabled={blocked || invalid || !selectedId}
              onClick={() => send("block")}
            >
              Один блок
            </button>
            <button
              ref={untilButton}
              className={focusTarget ? "btn btn--primary" : undefined}
              aria-describedby={focusTarget ? untilHint : undefined}
              aria-disabled={invalid || blocked || !selectedId}
              type="button"
              disabled={blocked || !selectedId || (!focusTarget && invalid)}
              onClick={() => !invalid && send("until")}
            >
              {focusTarget ? "Проверить до шага" : "До шага"}
            </button>
          </>
        )}
        {(!trial || paused) && (
          <button type="button" disabled={blocked || invalid} onClick={() => send("step")}>
            Шаг
          </button>
        )}
        {trial && !paused && (
          <button
            type="button"
            disabled={blocked}
            onClick={() => {
              if (!separateTarget) clearTrialRoute(graph);
              reset();
            }}
          >
            Другой пример
          </button>
        )}
        {paused && (
          <button
            type="button"
            className="btn btn--primary"
            disabled={blocked || invalid}
            onClick={() => send("resume")}
          >
            Продолжить
          </button>
        )}
        {paused && (
          <button type="button" disabled={blocked} onClick={() => send("cancel")}>
            Стоп
          </button>
        )}
      </div>
      {busy && <small role="status">Ожидаю ответ сервера…</small>}
      {error && (
        <p role="alert" className="ae-trial-info">
          <Glyph name="alert" />
          <span>{error}</span>
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {trial && <TrialSteps key={trial.id} steps={trial.steps} graph={graph} cards={cards} />}
      {trial && (
        <div className="ae-row ae-trial-actions">
          {!paused && (
            <button type="button" disabled={blocked} onClick={() => send("exit")}>
              Закрыть пробу
            </button>
          )}
          <button type="button" disabled={blocked || !targetReady} onClick={() => send("pin")}>
            Закрепить выход выбранного шага
          </button>
          <button type="button" disabled={blocked || !selectedId} onClick={() => send("unpin")}>
            Снять закрепление
          </button>
        </div>
      )}
      {(trial ? origin !== undefined : !sample) && (
        <div className="ae-row">
          <button
            type="button"
            disabled={blocked || !source || (!trial && !input)}
            onClick={() => send("pin", source)}
          >
            Сохранить вход пробы
          </button>
          <small>Заменит закрепление источника в этой версии. Следующие шаги не запустятся.</small>
        </div>
      )}
    </section>
  );
}

function TrialSteps({
  steps,
  graph,
  cards,
}: Pick<AutomationTrial, "steps"> & {
  graph: AutomationGraph;
  cards: AutomationCard[];
}) {
  const [limit, setLimit] = useState(30);
  const labels = useMemo(
    () =>
      new Map(
        graph.nodes.map((n) => [n.nodeId, { name: title(n, cards), join: n.type === "join" }]),
      ),
    [graph, cards],
  );
  const visible = useMemo(() => steps.slice(0, limit), [steps, limit]);
  const path = useMemo(() => trialPath(graph, visible), [graph, visible]);
  if (!steps.length) return null;
  return (
    <div className="ae-trace">
      <ol aria-label="Результаты шагов">
        {visible.map((step, i) => {
          const index = path[i]?.edge;
          const port = index === undefined ? undefined : graph.edges[index]?.from.port;
          const label = labels.get(step.nodeId);
          return (
            <li key={step.stepId}>
              <StepResult
                step={step}
                name={label?.name ?? "Вложенный шаг"}
                noOutput={!!label?.join && step.value === null}
                port={port}
              />
            </li>
          );
        })}
      </ol>
      {steps.length > limit && (
        <button type="button" onClick={() => setLimit(limit + 30)}>
          Ещё шаги
        </button>
      )}
    </div>
  );
}

// Значения уже прошли previewValue. Полный JSON нужен только при раскрытии.
function summaryValue(value: AutomationValue) {
  if (value === null) return "Нет открытых данных";
  if (typeof value === "object" && !Array.isArray(value)) {
    if (value.kind === "file" || value.kind === "recipient") return "Нет открытых данных";
    if ("path" in value && typeof value.path === "string") return `Файл · ${value.path}`;
    if ("amount" in value && typeof value.amount === "number" && Number.isFinite(value.amount)) {
      const unit =
        typeof value.kopecks === "number" && value.kopecks === Math.round(value.amount * 100)
          ? " ₽"
          : "";
      return `Сумма · ${value.amount.toLocaleString("ru-RU", { maximumSignificantDigits: 17 })}${unit}`;
    }
    if ("condition" in value && typeof value.condition === "boolean")
      return value.condition ? "Условие выполнено" : "Условие не выполнено";
    const first = Object.entries(value)[0];
    if (!first) return "Нет открытых полей";
    return `${first[0]} · ${formatValue(first[1])}`;
  }
  return formatValue(value);
}

function StepResult({
  step,
  name,
  port,
  noOutput,
}: {
  step: AutomationTrial["steps"][number];
  name: string;
  port: string | undefined;
  noOutput: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span className="ae-trace-mark" data-simulated={step.simulated}>
          <Glyph name={noOutput ? "minus" : step.simulated ? "flask" : "check"} size={13} />
        </span>
        <span className="ae-trace-text">
          <strong>{name}</strong>
          <small>
            {port && port !== "out" && <b>Ветка «{portNames.get(port) ?? port}» · </b>}
            {noOutput ? "Нового результата нет" : summaryValue(step.value).slice(0, 160)}
          </small>
          <small>
            {!/^step(?:\d+|_[a-f0-9]{32})$/.test(step.nodeId) && `${step.nodeId} · `}
            {noOutput ? "Приход ветки" : step.simulated ? "Имитация" : "Выполнено на примере"}
          </small>
        </span>
        <Glyph name="right" size={16} />
      </summary>
      {open && (
        <>
          <small>Шаг · {step.nodeId}</small>
          <pre className="ae-example-value">{JSON.stringify(step.value, null, 2)}</pre>
        </>
      )}
    </details>
  );
}
