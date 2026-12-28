/** @jsxImportSource react */
import {
  type AutomationDetails,
  type AutomationRunSummary,
  AutomationTrigger,
} from "@luna/protocol";
import { type AutomationsStore, useAutomations } from "@luna/react";
import { type ReactElement, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { type EditorTools, resources } from "./Editor.tsx";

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
function status(code: string) {
  return labels.get(code) ?? "Статус неизвестен";
}
function duration(r: AutomationRunSummary) {
  return r.finishedAt === null || r.finishedAt < r.startedAt ? null : r.finishedAt - r.startedAt;
}
export function statistics(runs: readonly AutomationRunSummary[]) {
  const times = runs.map(duration).filter((t) => t !== null);
  return {
    total: runs.length,
    ok: runs.filter((r) => r.status === "ok" || r.status === "succeeded").length,
    partial: runs.filter((r) => r.status === "partial").length,
    average: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
  };
}
export interface RunProps {
  store: AutomationsStore;
  runId: string;
}
export function RunDetails({ store, runId }: RunProps): ReactElement {
  const { runs, selectedId, details, enabled } = useAutomations(store);
  const run = runs.find((r) => r.runId === runId && r.automationId === selectedId);
  if (!enabled || !run) return <p role="status">Запуск недоступен. Обновите список.</p>;
  const ms = duration(run);
  return (
    <section
      aria-label="Подробности запуска"
      style={{ display: "grid", alignContent: "start", gap: "var(--space-2)" }}
    >
      <strong>
        {status(run.status)} · версия <output aria-label="Версия запуска">{run.version}</output>
      </strong>
      <p>
        {new Date(run.startedAt).toLocaleString("ru-RU")} ·{" "}
        {ms === null ? "Длительность неизвестна" : `${ms} мс`}
      </p>
      <small>
        Запуск <bdi>{runId}</bdi>
      </small>
      {details && details.definition.currentVersion !== run.version && (
        <p>
          Сейчас опубликована версия {details.definition.currentVersion}. Здесь показаны данные на
          момент запуска.
        </p>
      )}
      {run.status === "skipped" && <p>Причина пропуска не сохранена в сводке.</p>}
      {run.status === "uncertain" && (
        <p role="alert">Проверьте результат у получателя перед повтором.</p>
      )}
      {run.status === "failed" && (
        <p>Сводка не содержит шаг сбоя. Сверьте версию перед изменением схемы.</p>
      )}
      <small>Входы, выходы и попытки шагов недоступны. Расход неизвестен.</small>
    </section>
  );
}

type Operation = "pause" | "resume" | "run" | "archive" | "rollback";
const actions = {
  pause: "Приостановить расписание",
  resume: "Возобновить расписание",
  run: "Запустить вручную",
  archive: "Архивировать сценарий",
  rollback: "Создать черновик из этой версии",
};
function Controls({
  tools,
  details,
  version,
}: {
  tools: EditorTools;
  details: AutomationDetails;
  version: number | undefined;
}) {
  const { store, draft, dirty, conflict } = tools;
  const { definition: def, published } = details;
  const [pending, setPending] = useState<{
    action: Operation;
    revision: number;
    version: number | undefined;
    requestId: string;
  } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  if (!published || def.state === "archived") return null;
  const sources = published.graph.nodes.filter(
    (n) => AutomationTrigger.safeParse({ type: n.type, nodeId: n.nodeId }).success,
  );
  const access = resources({ ...draft, content: published });
  const manual =
    sources.length === 1 &&
    sources[0]?.type === "manual" &&
    access.complete &&
    def.state === "active";
  const stale = pending && (pending.revision !== def.revision || pending.version !== version);
  function button(action: Operation) {
    return (
      <button
        type="button"
        disabled={busy || dirty || conflict}
        onClick={() => {
          setMessage("");
          setPending({ action, revision: def.revision, version, requestId: crypto.randomUUID() });
        }}
      >
        {actions[action]}
      </button>
    );
  }
  async function confirm() {
    if (!pending || stale || lock.current || dirty || conflict) return;
    lock.current = true;
    setBusy(true);
    const { action, requestId, revision, version } = pending;
    try {
      await store.command((api, signal) =>
        api.action(
          def.automationId,
          {
            action,
            expectedRevision: revision,
            requestId,
            ...(action === "rollback" && version ? { fromVersion: version } : {}),
            ...(action === "run" ? { items: [{ id: "manual", fields: {} }] } : {}),
          },
          signal,
        ),
      );
      setMessage(
        action === "rollback"
          ? "Черновик создан. Загрузите версию сервера в редакторе."
          : action === "run"
            ? "Запуск принят."
            : "Состояние обновлено.",
      );
    } catch {
      setMessage("Ответ не получен. Обновите журнал и проверьте результат перед повтором.");
    } finally {
      lock.current = false;
      setBusy(false);
      setPending(null);
    }
  }
  return (
    <details>
      <summary>
        Управление сценарием · версия {def.currentVersion} ·{" "}
        {def.state === "active"
          ? "Активен"
          : def.state === "paused"
            ? "На паузе"
            : "Требует внимания"}
      </summary>
      <div className="ae-row">
        {def.state === "active" && button("pause")}
        {def.state === "paused" && button("resume")}
        {manual && button("run")}
        {version !== undefined &&
          version > 0 &&
          version !== def.currentVersion &&
          !details.draft &&
          button("rollback")}
        {button("archive")}
      </div>
      {(dirty || conflict) && <small>Сначала сохраните черновик или разрешите конфликт.</small>}
      {!manual && def.state === "active" && (
        <small>
          Реальный запуск здесь доступен для одного ручного источника с известными ресурсами.
        </small>
      )}
      {message && <p role="status">{message}</p>}
      {pending && (
        <ConfirmDialog
          title={`${actions[pending.action]}?`}
          confirmLabel={actions[pending.action]}
          confirmDisabled={busy || !!stale || !!dirty || !!conflict}
          onCancel={() => {
            if (!busy) setPending(null);
          }}
          onConfirm={confirm}
          message={
            <div>
              {stale ? (
                <p role="alert">Версия изменилась. Закройте окно и проверьте сценарий.</p>
              ) : (
                <>
                  <strong>
                    {def.title} · версия {def.currentVersion}
                  </strong>
                  {pending.action === "run" ? (
                    <>
                      <p>Реальные действия с пустым ручным вводом. Расписание не изменится.</p>
                      <ol>
                        {published.graph.nodes.map((n) => (
                          <li key={n.nodeId}>
                            {n.label ?? n.type} · {n.type}
                          </li>
                        ))}
                      </ol>
                      <p>{access.lines.join(" · ")}</p>
                    </>
                  ) : pending.action === "rollback" ? (
                    <p>Версия {pending.version} откроется как черновик. Публикация отдельно.</p>
                  ) : pending.action === "resume" ? (
                    <p>Автоматические запуски возобновятся.</p>
                  ) : (
                    <p>
                      Новые автоматические запуски прекратятся. Уже начатые действия могут
                      завершиться.
                    </p>
                  )}
                </>
              )}
            </div>
          }
        />
      )}
    </details>
  );
}

export function Runs(tools: EditorTools) {
  const { store, tab, draft } = tools;
  const { runs, details, loading, selectedId } = useAutomations(store);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [day, setDay] = useState("");
  const [id, setId] = useState("");
  if (!selectedId || selectedId !== draft.automationId || !details)
    return <p>Откройте сохранённый сценарий в планировщике, чтобы увидеть журнал.</p>;
  const matches = runs.filter(
    (r) =>
      (!filter || r.status === filter) &&
      (!day || new Date(r.startedAt).toLocaleDateString("sv-SE") === day) &&
      [r.runId, status(r.status), String(r.version)]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const selected = matches.find((r) => r.runId === id);
  const stats = statistics(runs);
  return (
    <section
      role="tabpanel"
      aria-label={tab}
      className="ae-list"
      style={{
        display: "grid",
        alignContent: "start",
        gridTemplateColumns: "minmax(0,1fr)",
        gap: "var(--space-3)",
        padding: "var(--space-4)",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      <div className="ae-row">
        <strong>Последние запуски · {runs.length}</strong>
        <button type="button" disabled={loading} onClick={() => void store.sync()}>
          Обновить
        </button>
      </div>
      {tab === "Статистика" ? (
        <>
          <p>
            Успешно {stats.ok}/{stats.total} · Частично {stats.partial} · Сбоев{" "}
            {runs.filter((r) => r.status === "failed").length}
          </p>
          <p>
            Средняя длительность завершённых запусков —{" "}
            {stats.average === null ? "неизвестна" : `${stats.average} мс`}
          </p>
          <small>
            По загруженной истории. Локальные пробы исключены. Количество объектов и стоимость
            неизвестны.
          </small>
        </>
      ) : (
        <>
          <Controls tools={tools} details={details} version={selected?.version} />
          <div className="ae-row">
            <label style={{ flex: "1 1 14rem", minWidth: 0 }}>
              Поиск по запуску или версии
              <input type="search" value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
            </label>
            <label style={{ flex: "1 1 8rem", minWidth: 0 }}>
              Статус
              <select value={filter} onChange={(e) => setFilter(e.currentTarget.value)}>
                <option value="">Все</option>
                {[...new Set(runs.map((r) => r.status))].map((s) => (
                  <option key={s} value={s}>
                    {status(s)}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ flex: "1 1 9rem", minWidth: 0 }}>
              Дата
              <input type="date" value={day} onInput={(e) => setDay(e.currentTarget.value)} />
            </label>
          </div>
          <div
            style={{
              display: "grid",
              gap: "var(--space-4)",
              gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 18rem),1fr))",
            }}
          >
            <div>
              {matches.map((r) => (
                <button
                  type="button"
                  key={r.runId}
                  aria-pressed={selected === r}
                  style={{
                    display: "block",
                    textAlign: "left",
                    width: "100%",
                    borderBottomColor: "var(--border)",
                  }}
                  onClick={() => setId(r.runId)}
                >
                  {status(r.status)} · версия {r.version}
                  <small>
                    {new Date(r.startedAt).toLocaleString("ru-RU")} · {r.runId}
                  </small>
                </button>
              ))}
              {!matches.length && (
                <p role="status">
                  {loading ? "Загрузка…" : runs.length ? "Нет совпадений" : "Запусков пока нет"}
                </p>
              )}
            </div>
            {selected && <RunDetails store={store} runId={selected.runId} />}
          </div>
        </>
      )}
    </section>
  );
}
