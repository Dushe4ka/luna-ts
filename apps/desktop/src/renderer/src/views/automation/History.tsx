/** @jsxImportSource react */
import type {
  AutomationControlCommand,
  AutomationHistoryStep,
  AutomationResolutionCommand,
  AutomationRunDetails,
  AutomationStats,
  AutomationsClient,
} from "@luna/client";
import { AutomationItem } from "@luna/protocol";
import { type AutomationsStore, useAutomations } from "@luna/react";
import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";

const labels = new Map(
  Object.entries({
    ok: "✓ Успешно",
    succeeded: "✓ Успешно",
    partial: "◐ Частично",
    failed: "× Сбой",
    skipped: "↷ Пропущен",
    cancelled: "■ Отменён",
    running: "▶ Выполняется",
    ready: "В очереди",
    waiting: "Ожидание",
    paused: "Пауза",
    uncertain: "? Результат неизвестен",
  }),
);
export function status(code: string) {
  return labels.get(code) ?? "Статус неизвестен";
}
export function useInspection<T>(
  store: AutomationsStore,
  read: (api: AutomationsClient, id: string, signal: AbortSignal) => Promise<T>,
) {
  const { sessionId, enabled, selectedId, snapshot } = useAutomations(store);
  const [refresh, setRefresh] = useState(0);
  const key = JSON.stringify([sessionId, selectedId, snapshot?.seq, refresh]);
  const [state, setState] = useState<{
    read: typeof read;
    key: string;
    data?: T;
    error?: boolean;
  }>();
  useEffect(() => {
    if (!enabled || !selectedId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void store
      .inspect(selectedId, (api, scope) => read(api, selectedId, scope), signal)
      .then(
        (data) => {
          if (!signal.aborted) setState({ read, key, data });
        },
        () => {
          if (!signal.aborted) setState({ read, key, error: true });
        },
      );
    return () => controller.abort();
  }, [store, key, read, enabled, selectedId]);
  const current = enabled && state?.key === key && state.read === read ? state : undefined;
  return { data: current?.data, error: current?.error, refresh: () => setRefresh((n) => n + 1) };
}

export function Pages({
  before,
  next,
  go,
}: {
  before: number[];
  next: number | undefined;
  go: (path: number[]) => void;
}) {
  if (!before.length && !next) return null;
  return (
    <div className="ae-row">
      <button type="button" disabled={!before.length} onClick={() => go(before.slice(0, -1))}>
        Новее
      </button>
      <span>Страница {before.length + 1}</span>
      <button type="button" disabled={!next} onClick={() => next && go([...before, next])}>
        Старее
      </button>
    </div>
  );
}

export function Stats({ stats }: { stats: AutomationStats }) {
  return (
    <>
      <strong>
        Успешно {stats.ok}/{stats.runs} · Частично {stats.partial}
      </strong>
      <p>Объектов · {stats.objects}</p>
      <p>
        Средняя длительность · {stats.runs ? `${Math.round(stats.averageMs)} мс` : "нет данных"}
      </p>
      <p>
        Токены · {stats.tokens} · Известная стоимость {stats.cost} $
      </p>
      {stats.unknown > 0 && <small>Стоимость неизвестна для {stats.unknown} шагов</small>}
      <p>Расход на пробы отдельно · {stats.previewCost} $</p>
      {stats.errors.length > 0 && (
        <div>
          <strong>Частые ошибки</strong>
          <ol>
            {stats.errors.slice(0, 10).map(([code, n]) => (
              <li key={code}>
                {code} · {n}
              </li>
            ))}
          </ol>
        </div>
      )}
      {stats.slow.length > 0 && (
        <div>
          <strong>Медленные блоки</strong>
          <ol>
            {stats.slow.slice(0, 10).map(({ nodeId, ms }) => (
              <li key={nodeId}>
                {nodeId} · {Math.round(ms)} мс
              </li>
            ))}
          </ol>
        </div>
      )}
    </>
  );
}

function Step({ item }: { item: AutomationHistoryStep }) {
  return (
    <details open={item.status === "failed" || undefined}>
      <summary>
        {item.nodeId} · {status(item.status)} · Попытка {item.attempt}
      </summary>
      <small>
        {new Date(item.at).toLocaleString("ru-RU")} ·{" "}
        {item.durationMs == null ? "Длительность неизвестна" : `${item.durationMs} мс`}
      </small>
      {item.branch && <p>Ветка · {item.branch}</p>}
      {item.error ? (
        <p>Ошибка · {item.error}</p>
      ) : item.status === "skipped" && !item.branch ? (
        <p>Причина пропуска не сохранена.</p>
      ) : null}
      {(item.model || item.tokens !== undefined || item.cost !== undefined) && (
        <p>
          Модель · {item.model ?? "не указана"} · Токены {item.tokens ?? "неизвестно"} · Стоимость{" "}
          {typeof item.cost === "number" ? `${item.cost} $` : "неизвестна"}
        </p>
      )}
      {(["input", "output"] as const).map((k) => (
        <div key={k}>
          <strong>{k === "input" ? "Вход" : "Выход"}</strong>
          {item[k] === undefined ? (
            <small>Нет сохранённых данных</small>
          ) : (
            <pre
              style={{
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                maxHeight: "16rem",
                overflow: "auto",
              }}
            >
              {JSON.stringify(item[k], null, 2)}
            </pre>
          )}
        </div>
      ))}
    </details>
  );
}

// Сервер разрешает замену входа только для этих типов неудачных шагов.
// Окончательное решение, включая уже совершённые эффекты, остаётся за control.
const repeatable = new Set([
  "if",
  "filter",
  "switch",
  "loop",
  "break",
  "continue",
  "parallel",
  "join",
  "transform",
  "calculate",
  "template",
  "log",
  "manual",
  "read",
  "ocr",
  "ai",
]);
const actions = {
  pause: "Пауза",
  resume: "Возобновить запуск",
  step: "Выполнить один шаг",
  cancel: "Остановить запуск",
  retry: "Повторить с новым входом",
};
function retryInput(step: AutomationHistoryStep) {
  const data = step.replay;
  if (!data?.digest || data.expiresAt <= Date.now()) return;
  const n = Number(data.version);
  const version =
    Number.isSafeInteger(n) && n >= 0 && String(n) === data.version ? n : data.version;
  // Отправляем только сохранённый вход. Сервер проверяет исходную версию и
  // контрольную сумму. Никогда не подменяем отказ командой replaceStep.
  return AutomationItem.safeParse({ id: data.ref, fields: step.input, version }).data;
}

function RetrySelection({
  store,
  run,
  onChoose,
  disabled,
}: {
  store: AutomationsStore;
  run: AutomationRunDetails;
  onChoose: (items: AutomationItem[]) => void;
  disabled: boolean;
}) {
  const { details } = useAutomations(store);
  const [selected, setSelected] = useState<string[]>([]);
  const read = useCallback(
    async (api: AutomationsClient, id: string, signal: AbortSignal) => {
      const rows: AutomationHistoryStep[] = [];
      let before: number | undefined;
      do {
        const page = await api.runDetails(
          id,
          run.runId,
          { status: "failed", limit: 100, ...(before ? { before } : {}) },
          signal,
        );
        if (
          page.version !== run.version ||
          page.status !== run.status ||
          (before && page.next && page.next >= before)
        )
          throw Error();
        rows.push(...page.items.filter((s) => s.status === "failed"));
        before = page.next;
      } while (before && rows.length < 500);
      return { rows, more: !!before };
    },
    [run.runId, run.status, run.version],
  );
  const { data, error, refresh } = useInspection(store, read);
  if (error)
    return (
      <p role="alert">
        Не удалось получить список ошибок.{" "}
        <button type="button" onClick={refresh}>
          Обновить список
        </button>
      </p>
    );
  if (!data) return <p role="status">Проверяю неуспешные объекты…</p>;
  const types = new Set(
    details?.published?.graph.nodes.filter((n) => repeatable.has(n.type)).map((n) => n.nodeId),
  );
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  for (const row of data.rows) {
    const id = row.replay?.ref;
    if (!id) continue;
    if (seen.has(id)) duplicate.add(id);
    seen.add(id);
  }
  const options = data.rows.flatMap((s) => {
    if (!types.has(s.nodeId)) return [];
    const item = retryInput(s);
    return item && !duplicate.has(item.id) ? [{ item, nodeId: s.nodeId }] : [];
  });
  const chosen = options.filter((o) => selected.includes(o.item.id)).map((o) => o.item);
  const all = chosen.length === options.length;
  return (
    <fieldset disabled={disabled} style={{ minWidth: 0, border: 0, padding: 0 }}>
      <legend>Неуспешные объекты</legend>
      {data.more && <p>Показаны последние 500 ошибок.</p>}
      {options.length < data.rows.length && (
        <small>
          Часть шагов нельзя повторить. Проверьте тип шага и доступность исходного входа.
        </small>
      )}
      {!options.length ? (
        <p>Нет доступных объектов для повтора.</p>
      ) : (
        <>
          <button
            type="button"
            onClick={() => setSelected(all ? [] : options.map((o) => o.item.id))}
          >
            {all ? "Снять выбор" : `Выбрать все · ${options.length}`}
          </button>
          <div style={{ maxHeight: "15rem", overflow: "auto" }}>
            {options.map(({ item, nodeId }) => (
              <label key={item.id} className="ae-check">
                <input
                  type="checkbox"
                  checked={selected.includes(item.id)}
                  onChange={(e) =>
                    setSelected(
                      e.currentTarget.checked
                        ? [...selected, item.id]
                        : selected.filter((id) => id !== item.id),
                    )
                  }
                />
                <span>
                  {item.id} · {nodeId}
                </span>
              </label>
            ))}
          </div>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!chosen.length}
            onClick={() => onChoose(chosen)}
          >
            Повторить {chosen.length}
          </button>
        </>
      )}
    </fieldset>
  );
}

const resolutions = {
  verified: "Доставлено, я проверил",
  abandon: "Завершить без повтора",
} as const;

function RunControls({
  uncertain,
  onResolution,
  store,
  run,
  refresh,
  setMessage,
}: {
  store: AutomationsStore;
  run: AutomationRunDetails;
  refresh: () => void;
  setMessage: (value: string) => void;
  uncertain: AutomationRunDetails["active"];
  onResolution: (message: string, error: boolean) => void;
}) {
  const { details } = useAutomations(store);
  const [pending, setPending] = useState<AutomationControlCommand | AutomationResolutionCommand>();
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [target, setTarget] = useState("");
  const lock = useRef(false);
  const { runId, automationId, version } = run;
  if (details?.definition.state === "archived" || details?.definition.state === "attention")
    return null;
  const live = run.finishedAt === null && run.status !== "uncertain" && !uncertain.length;
  const failed = run.items.filter(
    (i) =>
      i.status === "failed" &&
      details?.published?.graph.nodes.some((n) => n.nodeId === i.nodeId && repeatable.has(n.type)),
  );
  const retry =
    !uncertain.length &&
    (run.status === "failed" || run.status === "partial") &&
    details?.definition.currentVersion === version &&
    !!details.published &&
    run.failed > 0;
  function replacement() {
    try {
      return AutomationItem.safeParse(JSON.parse(text)).data;
    } catch {
      return undefined;
    }
  }
  const input = replacement();
  async function submit() {
    if (!pending || lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await store.inspect(automationId, (api, signal) =>
        api.control(automationId, runId, pending, signal),
      );
      if (pending.action === "resolve") {
        onResolution(
          pending.decision === "verified"
            ? "Решение сохранено. Доставка подтверждена."
            : "Решение сохранено. Шаг пропущен, доставка не подтверждена.",
          false,
        );
        void store.sync();
        return;
      }
      setMessage(
        result.parentRunId
          ? `Новый запуск · ${result.runId}`
          : `Состояние · ${status(result.status)}`,
      );
      void store.sync();
      refresh();
    } catch {
      if (pending.action === "resolve") {
        onResolution("Не удалось подтвердить решение. Проверьте состояние шага в журнале.", true);
        return;
      }
      setMessage(
        pending.action === "retry"
          ? "Сервер не подтвердил повтор. Проверьте исходные данные, версию и предыдущие попытки."
          : "Действие не подтверждено. Обновите журнал и проверьте состояние перед повтором.",
      );
    } finally {
      lock.current = false;
      setBusy(false);
      setPending(undefined);
    }
  }
  function control(action: "pause" | "resume" | "step" | "cancel") {
    return (
      <button type="button" disabled={busy} onClick={() => setPending({ version, action })}>
        {actions[action]}
      </button>
    );
  }
  return (
    <>
      {uncertain.map(({ stepId, nodeId, attempt }) => (
        <fieldset
          key={stepId}
          style={{ minWidth: 0, border: 0, margin: 0, padding: 0, overflowWrap: "anywhere" }}
        >
          <legend>
            Блок {nodeId} · Шаг {stepId} · Попытка {attempt}
          </legend>
          <p>Результат неизвестен. Проверьте доставку у получателя. Повторной отправки не будет.</p>
          <div className="ae-row">
            {(["verified", "abandon"] as const).map((decision) => (
              <button
                key={decision}
                type="button"
                style={{ minHeight: 44, whiteSpace: "normal" }}
                disabled={busy}
                onClick={() =>
                  setPending({ action: "resolve", version, stepId, attempt, decision })
                }
              >
                {resolutions[decision]}
              </button>
            ))}
          </div>
        </fieldset>
      ))}
      {live && (
        <div className="ae-row">
          {run.status === "paused" ? (
            <>
              {control("resume")}
              {control("step")}
            </>
          ) : (
            control("pause")
          )}
          {control("cancel")}
        </div>
      )}
      {retry && (
        <>
          <button
            type="button"
            disabled={busy}
            aria-expanded={choosing}
            onClick={() => setChoosing(!choosing)}
          >
            {choosing ? "Скрыть выбор" : "Выбрать объекты для повтора"}
          </button>
          {choosing && (
            <RetrySelection
              store={store}
              run={run}
              disabled={busy}
              onChoose={(items) => setPending({ version, action: "retry", items })}
            />
          )}
        </>
      )}
      {retry && failed.length > 0 && (
        <details>
          <summary>Повторить неудачный шаг</summary>
          <small>
            Новый запуск с реальными действиями. Повтор разрешает сервер после проверки шага и прав.
          </small>
          <label>
            Шаг с ошибкой
            <select value={target} onChange={(e) => setTarget(e.currentTarget.value)}>
              <option value="">Выберите шаг</option>
              {failed.map((f) => (
                <option key={f.seq} value={f.stepId}>
                  {f.nodeId} · {f.stepId}
                </option>
              ))}
            </select>
          </label>
          <label>
            Новый вход в JSON
            <textarea
              placeholder='{"id":"example","version":1,"fields":{}}'
              value={text}
              onInput={(e) => setText(e.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            disabled={busy || !target || !input || input.version === undefined}
            onClick={() =>
              input && setPending({ version, action: "retry", items: [input], replaceStep: target })
            }
          >
            {actions.retry}
          </button>
        </details>
      )}
      {pending?.action === "resolve" && (
        <ConfirmDialog
          title={
            pending.decision === "verified" ? "Подтвердить доставку?" : "Завершить без повтора?"
          }
          message={
            <div style={{ overflowWrap: "anywhere" }}>
              <p>
                Запуск {runId} · версия {version} · Шаг {pending.stepId} · Попытка {pending.attempt}
              </p>
              <p>
                {pending.decision === "verified"
                  ? "Вы проверили результат у получателя. Luna отметит шаг как выполненный."
                  : "Luna пропустит шаг. Доставка останется неподтверждённой."}{" "}
                Повторной отправки не будет.
              </p>
            </div>
          }
          confirmLabel="Подтвердить"
          confirmDisabled={busy}
          onCancel={() => {
            if (!busy) setPending(undefined);
          }}
          onConfirm={submit}
        />
      )}
      {pending && pending.action !== "resolve" && (
        <ConfirmDialog
          title={
            pending.action === "retry" && !pending.replaceStep
              ? `Повторить объекты · ${pending.items.length}?`
              : `${actions[pending.action]}?`
          }
          confirmLabel={
            pending.action === "retry" && !pending.replaceStep
              ? "Подтвердить повтор"
              : actions[pending.action]
          }
          confirmDisabled={busy}
          onCancel={() => {
            if (!busy) setPending(undefined);
          }}
          onConfirm={submit}
          message={
            <>
              <p>
                Запуск {runId} · версия {version}
              </p>
              {pending.action === "pause" || pending.action === "cancel" ? (
                <p>Уже начатые действия могут завершиться.</p>
              ) : (
                <p>
                  Будут выполнены реальные действия сценария. Возможны запись, отправка и расходы
                  модели.
                </p>
              )}
              {pending.action === "retry" &&
                (pending.replaceStep ? (
                  <p>
                    Шаг {pending.replaceStep} · Новый объект {pending.items[0]?.id}
                  </p>
                ) : (
                  <p style={{ overflowWrap: "anywhere", maxHeight: "10rem", overflow: "auto" }}>
                    Объекты · {pending.items.map((i) => i.id).join(", ")}
                  </p>
                ))}
            </>
          }
        />
      )}
    </>
  );
}

export interface RunProps {
  store: AutomationsStore;
  runId: string;
  version?: number | undefined;
  onResolution?: (message: string, error: boolean) => void;
}
export function RunDetails(props: RunProps): ReactElement {
  return <Details key={props.runId} {...props} />;
}
function Details({ store, runId, version, onResolution }: RunProps) {
  const { runs, selectedId, details } = useAutomations(store);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState(false);
  const [pages, setPages] = useState<number[]>([]);
  const before = pages.at(-1);
  const read = useCallback(
    (api: AutomationsClient, id: string, signal: AbortSignal) =>
      before ? api.runDetails(id, runId, { before }, signal) : api.inspect(id, runId, signal),
    [before, runId],
  );
  const { data: run, error, refresh } = useInspection(store, read);
  const expected =
    version ?? runs.find((r) => r.automationId === selectedId && r.runId === runId)?.version;
  if (error || (run && expected !== undefined && run.version !== expected))
    return (
      <div role="alert">
        Данные запуска недоступны. Проверьте версию и доступ.
        <button type="button" onClick={refresh}>
          Обновить запуск
        </button>
      </div>
    );
  if (!run) return <p role="status">Читаю данные запуска…</p>;
  const available =
    run.finishedAt === null &&
    run.status !== "paused" &&
    details?.definition.currentVersion === run.version &&
    details.definition.state !== "archived" &&
    details.definition.state !== "attention";
  const uncertain = available
    ? run.active.filter((s) => s.status === "uncertain" && s.attempt > 0)
    : [];
  return (
    <section
      aria-label="Подробности запуска"
      style={{ display: "grid", minWidth: 0, alignContent: "start", gap: "var(--space-2)" }}
    >
      <strong>
        {status(run.status)} · версия <output aria-label="Версия запуска">{run.version}</output>
      </strong>
      <small>
        {new Date(run.startedAt).toLocaleString("ru-RU")} · Запуск {run.runId}
        {run.finishedAt !== null &&
          run.finishedAt >= run.startedAt &&
          ` · ${run.finishedAt - run.startedAt} мс`}
      </small>
      {run.parentRunId && <small>Повтор запуска {run.parentRunId}</small>}
      {details && details.definition.currentVersion !== run.version && (
        <p>
          Сейчас опубликована версия {details.definition.currentVersion}. Показана история версии{" "}
          {run.version}.
        </p>
      )}
      <p>
        Успешно {run.succeeded}/{run.total} · Ошибок {run.failed} · Пропущено {run.skipped}
      </p>
      {run.status === "uncertain" && !uncertain.length && (
        <p role="alert">Проверьте результат у получателя. Сверка для этого запуска недоступна.</p>
      )}
      {run.status === "skipped" && !run.items.length && (
        <p>Причина пропуска не сохранена в сводке.</p>
      )}
      {message && <p role={problem ? "alert" : "status"}>{message}</p>}
      <RunControls
        uncertain={uncertain}
        key={JSON.stringify([run.version, run.status, before, available])}
        store={store}
        run={run}
        refresh={refresh}
        setMessage={setMessage}
        onResolution={
          onResolution ??
          ((value, error) => {
            setMessage(value);
            setProblem(error);
            refresh();
          })
        }
      />
      {run.active
        .filter((s) => !uncertain.includes(s))
        .map((s) => (
          <p key={s.stepId}>
            {s.nodeId} · {status(s.status)} · Попытка {s.attempt}
          </p>
        ))}
      {run.items.map((item) => (
        <Step key={item.seq} item={item} />
      ))}
      <Pages before={pages} next={run.next} go={setPages} />
    </section>
  );
}
