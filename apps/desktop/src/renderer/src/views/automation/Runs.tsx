/** @jsxImportSource react */

import type { AutomationHistoryFilter, AutomationsClient } from "@luna/client";
import { type AutomationDetails, AutomationTrigger } from "@luna/protocol";
import { useAutomations } from "@luna/react";
import { useCallback, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { type EditorTools, resources } from "./Editor.tsx";

import { Pages, RunDetails, Stats, status, useInspection } from "./History.tsx";

export { RunDetails, type RunProps } from "./History.tsx";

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

function dateFilter(day: string) {
  if (!day) return {};
  const date = new Date(`${day}T00:00:00`);
  const from = date.getTime();
  date.setDate(date.getDate() + 1);
  return { from, to: date.getTime() - 1 };
}

function Statistics({ store }: { store: EditorTools["store"] }) {
  const [day, setDay] = useState("");
  const read = useCallback(
    (api: AutomationsClient, id: string, signal: AbortSignal) =>
      api.stats(id, dateFilter(day), signal),
    [day],
  );
  const { data, error, refresh } = useInspection(store, read);
  return (
    <>
      <div className="ae-row">
        <label>
          Дата запуска
          <input type="date" value={day} onInput={(e) => setDay(e.currentTarget.value)} />
        </label>
        <button type="button" onClick={refresh}>
          Обновить
        </button>
      </div>
      {data ? (
        <Stats stats={data} />
      ) : error ? (
        <p role="alert">Не удалось прочитать статистику. Обновите данные.</p>
      ) : (
        <p role="status">Читаю статистику…</p>
      )}
    </>
  );
}

type Filters = Omit<AutomationHistoryFilter, "runId" | "preview">;

function groupCode(id: string) {
  return id.length > 13 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function HeldSummaries({
  store,
  details,
}: {
  store: EditorTools["store"];
  details: AutomationDetails;
}) {
  const { automationId: id, currentVersion: version } = details.definition;
  const read = useCallback(
    (api: AutomationsClient, id: string, signal: AbortSignal) => api.heldGroups(id, signal),
    [],
  );
  const { data, error, refresh } = useInspection(store, read);
  const [selected, choose] = useState<{ id: string; action: "partial" | "cancel" }>();
  const [problem, setProblem] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const groups = data?.filter((item) => item.version === version);
  const rows = groups?.map((item) => {
    const node = details.published?.graph.nodes.find((n) => n.nodeId === item.nodeId);
    const code = groupCode(item.id);
    const matches = groups.filter((g) => groupCode(g.id) === code);
    const suffix = matches.length > 1 ? ` №${matches.indexOf(item) + 1}` : "";
    return { ...item, label: `${node?.label || item.nodeId} · группа ${code}${suffix}` };
  });
  const choice = rows?.find((group) => group.id === selected?.id);
  async function resolve() {
    if (!choice || !selected || lock.current) return;
    lock.current = true;
    setBusy(true);
    setProblem(false);
    try {
      await store.inspect(id, (api, signal) =>
        api.resolveGroup(
          id,
          choice.id,
          { action: selected.action, version, confirmed: true },
          signal,
        ),
      );
    } catch {
      setProblem(true);
    } finally {
      lock.current = false;
      setBusy(false);
      choose(undefined);
      refresh();
    }
  }
  if (error)
    return (
      <button type="button" onClick={refresh}>
        Не удалось загрузить сводки. Повторить
      </button>
    );
  if (!rows?.length && !problem) return null;
  return (
    <section
      aria-label="Сводки, ожидающие решения"
      style={{ display: "grid", gap: "var(--space-3)" }}
    >
      {problem && <p role="alert">Состояние могло измениться. Проверьте сводку перед повтором.</p>}
      {rows?.map((item) => {
        const total = item.count + item.failed;
        return (
          <fieldset key={item.id} style={{ minWidth: 0, margin: 0, padding: 0, border: 0 }}>
            <legend>
              <strong>{item.label}</strong>
            </legend>
            <p>
              Сводка на паузе.{" "}
              {item.missingKey
                ? "Не удалось определить группу для записи."
                : item.failed
                  ? `Записей с ошибкой — ${item.failed}.`
                  : "Часть записей не удалось распределить по группам."}
            </p>
            <div className="ae-row">
              {item.count > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => choose({ id: item.id, action: "partial" })}
                >
                  {item.failed
                    ? `Продолжить с ${item.count} из ${total}`
                    : `Продолжить с неполной сводкой · ${item.count}`}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => choose({ id: item.id, action: "cancel" })}
              >
                Отменить сводку
              </button>
            </div>
          </fieldset>
        );
      })}
      {choice && selected && (
        <ConfirmDialog
          title={selected.action === "partial" ? "Продолжить обработку?" : "Отменить эту сводку?"}
          message={
            <>
              <strong style={{ overflowWrap: "anywhere" }}>{choice.label}</strong>
              <p>
                {selected.action === "partial"
                  ? "Luna выполнит следующие действия только для обработанных записей."
                  : "Эта сводка не будет отправлена. Расписание сохранится."}
              </p>
            </>
          }
          confirmLabel={
            selected.action === "partial" ? "Продолжить с неполными данными" : "Отменить сводку"
          }
          cancelLabel={selected.action === "cancel" ? "Назад" : "Отмена"}
          confirmDisabled={busy}
          onConfirm={resolve}
          onCancel={() => {
            if (!busy) choose(undefined);
          }}
        />
      )}
    </section>
  );
}
function Log({ tools, details }: { tools: EditorTools; details: AutomationDetails }) {
  const { store } = tools;
  const [filter, setFilter] = useState<Filters>({});
  const [notice, setNotice] = useState<{ message: string; error: boolean }>();
  const [id, setId] = useState("");
  const [pages, setPages] = useState<number[]>([]);
  const before = pages.at(-1);
  const read = useCallback(
    (api: AutomationsClient, id: string, signal: AbortSignal) =>
      api.runHistory(id, { ...filter, ...(before ? { before } : {}) }, signal),
    [before, filter],
  );
  const { data, error, refresh } = useInspection(store, read);
  const selected = data?.items.find((r) => r.runId === id);
  function go(path: number[]) {
    setNotice(undefined);
    setId("");
    setPages(path);
  }
  return (
    <>
      {notice && <p role={notice.error ? "alert" : "status"}>{notice.message}</p>}
      <Controls tools={tools} details={details} version={selected?.version} />
      {details.definition.state === "active" &&
        details.published?.graph.nodes.some(
          (n) => n.type === "collect" || n.type.startsWith("block.") || n.type === "block",
        ) && (
          <HeldSummaries
            store={store}
            details={details}
            key={`${details.definition.automationId}-${details.definition.currentVersion}`}
          />
        )}
      <form
        className="ae-row"
        onSubmit={(e) => {
          e.preventDefault();
          const fields = new FormData(e.currentTarget);
          const value = (k: string) => String(fields.get(k) ?? "").trim();
          go([]);
          setFilter({
            ...dateFilter(value("day")),
            search: value("search"),
            nodeId: value("nodeId"),
            source: value("source"),
            status: value("status"),
          });
        }}
        onReset={() => {
          go([]);
          setFilter({});
        }}
      >
        <label style={{ flex: "1 1 14rem", minWidth: 0 }}>
          Поиск по журналу
          <input name="search" type="search" />
        </label>
        <label>
          Статус
          <select name="status">
            <option value="">Все</option>
            {[
              "ok",
              "partial",
              "failed",
              "skipped",
              "paused",
              "running",
              "waiting",
              "ready",
              "uncertain",
              "cancelled",
            ].map((s) => (
              <option key={s} value={s}>
                {status(s)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Дата
          <input type="date" name="day" />
        </label>
        <label style={{ flex: "1 1 10rem", minWidth: 0 }}>
          ID источника
          <input name="source" />
        </label>
        <label style={{ flex: "1 1 10rem", minWidth: 0 }}>
          ID блока
          <input name="nodeId" />
        </label>
        <button type="submit">Найти</button>
        <button type="reset">Сбросить</button>
        <button type="button" onClick={refresh}>
          Обновить
        </button>
      </form>
      {error ? (
        <p role="alert">Не удалось загрузить журнал. Проверьте доступ и обновите данные.</p>
      ) : !data ? (
        <p role="status">Читаю журнал…</p>
      ) : (
        <div
          style={{
            display: "grid",
            gap: "var(--space-4)",
            gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 18rem),1fr))",
          }}
        >
          <div>
            {data.items.map((r) => (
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
                onClick={() => {
                  setNotice(undefined);
                  setId(r.runId);
                }}
              >
                {status(r.status)} · версия {r.version}
                <small>
                  {new Date(r.startedAt).toLocaleString("ru-RU")} · {r.source} · {r.runId}
                </small>
              </button>
            ))}
            {!data.items.length && <p role="status">Нет запусков по этим условиям</p>}
            <Pages before={pages} next={data.next} go={go} />
          </div>
          {selected && (
            <RunDetails
              store={store}
              runId={selected.runId}
              version={selected.version}
              onResolution={(message, error) => {
                setNotice({ message, error });
                refresh();
              }}
            />
          )}
        </div>
      )}
    </>
  );
}

export function Runs(tools: EditorTools) {
  const { store, tab, draft } = tools;
  const { details, selectedId } = useAutomations(store);
  if (!selectedId || selectedId !== draft.automationId || !details)
    return <p>Откройте сохранённый сценарий в планировщике, чтобы увидеть журнал.</p>;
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
      {tab === "Статистика" ? (
        <Statistics store={store} />
      ) : (
        <Log tools={tools} details={details} />
      )}
    </section>
  );
}
