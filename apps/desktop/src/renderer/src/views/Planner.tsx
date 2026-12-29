/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import { type PlannerData, type ScheduledTask, scheduleLocal } from "@luna/protocol";
import { AutomationsStore, readable } from "@luna/react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Icon } from "../components/Icon.tsx";
import { useChannel } from "../state/channel.ts";
import {
  AutomationWorkspace,
  useAutomationWorkspace,
  type WorkspaceChoice,
} from "./AutomationWorkspace.tsx";
import { AutomationList } from "./automation/AutomationList.tsx";
import type { EditorProps } from "./automation/Editor.tsx";
import { AgendaList } from "./planner/AgendaList.tsx";
import { type Tab, webEvent } from "./planner/agenda.ts";
import { Details, Result } from "./planner/Details.tsx";
import { destinations, external, type Recipient, telegramAccount } from "./planner/delivery.ts";
import { Editor } from "./planner/Editor.tsx";
import { type RuleField, useEventWeb } from "./planner/EventView.tsx";
import "./automation/editor.css";
import "./planner/planner.css";

// Просмотр расписания не требует загрузки редактора и панелей отладки.
const AutomationEditor = lazy(async () => {
  const [{ AutomationEditor: Editor }, { renderAutomationTools }] = await Promise.all([
    import("./automation/Editor.tsx"),
    import("./automation/Assistant.tsx"),
  ]);
  return {
    default: (props: EditorProps) => (
      <Editor {...props} renderTools={props.renderTools ?? renderAutomationTools} />
    ),
  };
});

type Props = {
  automations?: WorkspaceChoice | undefined;
  onNewWorkflow?: () => void;
  editorGuard?: EditorProps["editorGuard"];
  renderAutomationTools?: EditorProps["renderTools"];
  client: LunaClient;
  sessionId: string | null;
  onClose: () => void;
  onOpenChat: (sessionId: string) => void;
  onAsk: () => void;
  initialTaskId?: string | undefined;
  initialField?: RuleField | undefined;
};

// Редактор и подтверждение удаления удерживают именно ту ревизию, которую видел человек.
type Panel =
  | { kind: "task" | "run"; id: string; field?: RuleField | undefined }
  | { kind: "edit"; task: ScheduledTask | null; event?: boolean; field?: RuleField | undefined }
  | { kind: "delete"; task: ScheduledTask };

const noSubscription = () => () => {};
const noSnapshot = () => null;
const changed = "luna-planner-change";

function usePlanner(client: LunaClient | null) {
  const [data, setData] = useState<PlannerData | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    if (!client) return;
    const id = ++request.current;
    try {
      const snapshot = await client.planner();
      if (id === request.current) {
        setFailed(false);
        setNow(Date.now());
        setData(snapshot);
      }
    } catch {
      if (id === request.current) setFailed(true);
    }
  }, [client]);

  useEffect(() => {
    if (!client) return;
    void refresh();
    window.addEventListener(changed, refresh);
    window.addEventListener("focus", refresh);
    // Таймер меняет только подписи и предпросмотр. Запуски приходят через SSE.
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 30000);
    return () => {
      request.current++;
      window.clearInterval(timer);
      window.removeEventListener(changed, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [client, refresh]);
  function rememberCreated(task: ScheduledTask) {
    // Ответ создания доступен раньше перечитывания списка. SSE мог уже прислать новую ревизию.
    setData((snapshot) =>
      !snapshot || snapshot.tasks.some((item) => item.id === task.id)
        ? snapshot
        : { ...snapshot, tasks: [...snapshot.tasks, task] },
    );
  }
  return { data, now, failed, refresh, rememberCreated };
}

export function Planner({
  automations,
  onNewWorkflow,
  editorGuard,
  renderAutomationTools,
  client,
  sessionId,
  onClose,
  onOpenChat,
  onAsk,
  initialTaskId,
  initialField,
}: Props) {
  const agendaClient = automations ? null : client;
  const { data, now, failed, refresh, rememberCreated } = usePlanner(agendaClient);
  const channel = useChannel(agendaClient);
  const [filter, setFilter] = useState<Recipient>("all");
  const recipient = !channel.visible && filter !== "all" && external(filter) ? "all" : filter;
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<Tab>("all");
  const [panel, setPanel] = useState<Panel | null>(null);
  const [error, setError] = useState("");
  const [launch, setLaunch] = useState<{ taskId: string; previous: Set<string> } | null>(null);
  const [busy, setBusy] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef<HTMLElement | null>(null);

  const selected = panel && ("id" in panel ? panel.id : panel.task?.id);
  const task = data?.tasks.find((item) => item.id === selected);
  const requested = initialTaskId?.startsWith("automation:")
    ? initialTaskId.slice("automation:".length)
    : null;
  const workspace = useAutomationWorkspace(client, automations);
  const scope = automations ? workspace.sessionId : (task?.sessionId ?? sessionId);
  // Сервер D9.4 сообщает о доступности самим списком (404 при выключенном флаге).
  const store = useMemo(
    () =>
      scope && typeof client.automations === "function"
        ? new AutomationsStore({ client, sessionId: scope, initialId: requested })
        : null,
    [client, scope, requested],
  );
  const view = useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store?.getSnapshot ?? noSnapshot,
  );
  const [opened, setOpened] = useState<{ store: AutomationsStore; draftId: string | null } | null>(
    null,
  );
  const workflows = view?.enabled
    ? view.snapshot?.items.filter((a) => a.state !== "archived")
    : undefined;
  const linkedWorkflow = workflows?.find((a) => a.automationId === task?.id);
  const [lastWorkflow, setLastWorkflow] = useState<string | null>();
  const [guided, setGuided] = useState(false);
  function openWorkflow(item?: NonNullable<typeof linkedWorkflow>, withAssistant = false) {
    if (!store) return;
    setGuided(withAssistant);
    if (automations) setLastWorkflow(item?.automationId ?? null);
    void store.select(item?.automationId ?? null);
    setOpened({ store, draftId: item?.draftId ?? null });
  }
  const handled = useRef<string | null>(null);
  useEffect(() => {
    if (!automations?.create || handled.current || !store || !view?.enabled) return;
    handled.current = "new";
    setLastWorkflow(null);
    setOpened({ store, draftId: null });
  }, [automations?.create, store, view?.enabled]);
  useEffect(() => {
    if (!requested || handled.current === requested || !store || !view?.enabled) return;
    handled.current = requested;
    if (store.getSnapshot().selectedId !== requested) void store.select(requested);
    setOpened({ store, draftId: null });
  }, [requested, store, view?.enabled]);
  const inEditor = !!opened && opened.store === store && (view?.enabled || view?.reconnecting);
  const run =
    panel?.kind === "run" ? data?.history.find((item) => item.id === panel.id) : undefined;
  const linked = run && data?.tasks.find((item) => item.id === run.taskId);
  const status = channel.failed ? undefined : channel.status;
  const webTask =
    task && webEvent(task.rule) ? task : data?.tasks.find((row) => webEvent(row.rule));
  const webAccess = useEventWeb(agendaClient, webTask?.sessionId, status, channel.checking);
  const retryAccount = telegramAccount(linked, status);
  const editing = panel?.kind === "edit";
  const panelTitle = editing
    ? panel.task
      ? "Настроить"
      : "Новое поручение"
    : panel?.kind === "delete"
      ? "Удалить расписание?"
      : panel?.kind === "run"
        ? "Результат"
        : "Поручение";

  const show = useCallback((next: Panel | null) => {
    if (next && !previous.current && document.activeElement instanceof HTMLElement)
      previous.current = document.activeElement;
    setPanel(next);
    setLaunch(null);
    setError("");
  }, []);
  useEffect(() => {
    if (initialTaskId && !requested) {
      setFilter("all");
      setTab("all");
      setQuery("");
      show({ kind: "task", id: initialTaskId, field: initialField });
    }
  }, [initialTaskId, initialField, show, requested]);

  // Из чата приходит только адрес поля. Редактируем актуальную ревизию из планировщика.
  useEffect(() => {
    if (panel?.kind !== "task" || !panel.field || !task) return;
    if (task.rule.type === "event" && !task.running && task.state !== "done")
      show({ kind: "edit", task, field: panel.field });
    else show({ kind: "task", id: task.id });
  }, [panel, task, show]);

  useEffect(() => {
    if (panel) {
      if (panel.kind !== "edit") heading.current?.focus();
    } else if (previous.current) {
      const source = previous.current;
      previous.current = null;
      (source.isConnected && source !== document.body ? source : search.current)?.focus();
    }
  }, [panel]);

  const back = useCallback(() => {
    if (busy) return;
    if (panel && "task" in panel && panel.task) show({ kind: "task", id: panel.task.id });
    else show(null);
  }, [busy, panel, show]);
  const clear = useCallback(() => {
    setQuery("");
    search.current?.focus();
  }, []);
  useEffect(() => {
    if (inEditor) return;
    function keydown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector('dialog[open], [aria-modal="true"], .settings-layer')
      )
        return;
      const field = search.current;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        (event.code === "KeyK" || event.key.toLowerCase() === "k") &&
        field &&
        getComputedStyle(field.closest("section") ?? field).display !== "none"
      ) {
        event.preventDefault();
        field.focus();
        field.select();
      }
      if (event.key !== "Escape") return;
      if (event.target === field && field) {
        event.preventDefault();
        if (field.value) clear();
        else field.blur();
      } else if (panel) {
        event.preventDefault();
        back();
      }
    }
    document.addEventListener("keydown", keydown, true);
    return () => document.removeEventListener("keydown", keydown, true);
  }, [panel, back, clear, inEditor]);

  async function mutate(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setLaunch(null);
    setError("");
    try {
      await operation();
      window.dispatchEvent(new Event(changed));
    } catch (err) {
      setError(
        err instanceof ServerError && err.detail
          ? err.detail
          : err instanceof Error
            ? readable(err)
            : "Не удалось сохранить расписание.",
      );
      void refresh();
    } finally {
      setBusy(false);
    }
  }

  function change(row: ScheduledTask, action: "pause" | "resume" | "approve" | "delete" | "run") {
    void mutate(async () => {
      await client.changeSchedule(row.id, row.revision, action);
      if (action === "delete") show(null);
      if (action === "run") {
        // SSE может успеть принести даже готовый результат до ответа на запрос.
        setLaunch({ taskId: row.id, previous: new Set(data?.history.map((item) => item.id)) });
      }
    });
  }

  if (inEditor && opened && store)
    return (
      <section className="planner" aria-label={automations ? "Автоматизации" : "Планировщик"}>
        <Suspense fallback={<p role="status">Открываю схему…</p>}>
          <AutomationEditor
            backLabel={
              automations && requested
                ? "В чат"
                : automations
                  ? "К автоматизациям"
                  : "К планировщику"
            }
            editorGuard={editorGuard}
            store={store}
            draftId={opened.draftId}
            startWithAssistant={guided}
            renderTools={renderAutomationTools}
            onClose={() => {
              if (automations && requested) return onClose();
              setOpened(null);
              void store.select(null);
            }}
          />
        </Suspense>
      </section>
    );

  if (automations) {
    const list = {
      restore: lastWorkflow,
      query,
      onQuery: setQuery,
      search,
      items: workflows,
      error: view?.error ?? null,
      onRetry: () => (store ? void store.sync() : workspace.retry()),
      onOpen: openWorkflow,
      onClose,
    };
    if (workspace.chat)
      return (
        <div className="automation-history">
          <button
            type="button"
            className="planner-button"
            onClick={() => {
              setQuery("");
              workspace.chooseChat(null);
            }}
          >
            <Icon name="back" /> К автоматизациям области
          </button>
          <AutomationList
            {...list}
            key={scope}
            chat={workspace.chat.title}
            hasChats
            creating={false}
            onCreateChat={onClose}
          />
        </div>
      );
    return (
      <AutomationWorkspace
        {...list}
        choice={automations}
        workspace={workspace}
        onBuildWithLuna={() => openWorkflow(undefined, true)}
        restoreAssistant={guided}
      />
    );
  }

  const loadError = failed && (
    <p className="planner-error" role="alert">
      Не удалось обновить расписание.{" "}
      <button className="link" type="button" onClick={refresh}>
        Повторить
      </button>
    </p>
  );
  const actionError = error && (
    <p className="planner-error" role="alert">
      {error}
    </p>
  );

  return (
    <section className="planner" aria-label="Планировщик">
      <section className="planner-list" aria-label="Расписание">
        <header className="planner-bar">
          <button className="planner-button" type="button" onClick={onClose} aria-label="К чату">
            <Icon name="back" />
            <span>К чату</span>
          </button>
          <div className="planner-search">
            <Icon name="search" size={17} />
            <input
              type="search"
              placeholder="Поиск задач"
              aria-label="Поиск задач по названию, описанию, проекту или профилю"
              aria-keyshortcuts="Meta+k Control+k"
              maxLength={140}
              autoComplete="off"
              spellCheck={false}
              ref={search}
              value={query}
              onInput={(event) => {
                setQuery(event.currentTarget.value);
                if (scroll.current) scroll.current.scrollTop = 0;
              }}
            />
            {query ? (
              <button
                type="button"
                aria-label="Сбросить запрос"
                className="planner-button"
                onClick={clear}
              >
                <Icon name="close" size={16} />
              </button>
            ) : (
              <kbd>{/Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>
            )}
          </div>
          <select
            className="planner-recipient"
            aria-label="Получатель"
            value={recipient}
            onChange={(event) => {
              setFilter(event.currentTarget.value as Recipient);
              if (scroll.current) scroll.current.scrollTop = 0;
              if (!editing && !busy) show(null);
            }}
          >
            <option value="all">Все получатели</option>
            <option value="local">{destinations.local}</option>
            {channel.visible && <option value="telegram">{destinations.telegram}</option>}
            {channel.visible && <option value="both">Оба канала</option>}
            <option value="journal">{destinations.journal}</option>
          </select>
        </header>
        <div ref={scroll} className="planner-scroll">
          <div className="planner-desk">
            <div className="planner-head">
              <h1>Планировщик</h1>
              <button
                type="button"
                className="planner-button"
                aria-label="Создать задачу в чате"
                onClick={onAsk}
              >
                <Icon name="chat" size={18} />В чате
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy}
                onClick={() => show({ kind: "edit", task: null, event: tab === "event" })}
                aria-label="Новая задача"
                title="Создать задачу вручную"
              >
                <Icon name="plus" size={18} />
                <span>Новая задача</span>
              </button>
            </div>
            {workflows && !editing && (
              <section className="planner-actions ae-launch" aria-label="Автоматизации">
                <button
                  type="button"
                  className="planner-button"
                  disabled={busy}
                  onClick={() => (onNewWorkflow ? onNewWorkflow() : openWorkflow())}
                >
                  <Icon name="plus" />
                  Новый сценарий
                </button>
                {workflows
                  .filter(
                    (w) =>
                      !data?.tasks.some(
                        (t) => t.id === w.automationId && t.sessionId === w.sessionId,
                      ) && w.title.toLowerCase().includes(query.trim().toLowerCase()),
                  )
                  .map((w) => (
                    <button
                      type="button"
                      className="planner-button"
                      disabled={busy}
                      key={w.automationId}
                      onClick={() => openWorkflow(w)}
                    >
                      {w.title} · {w.draftId ? "Черновик" : "Схема"}
                    </button>
                  ))}
              </section>
            )}
            {!panel && (
              <>
                {loadError}
                {actionError}
              </>
            )}
            {data ? (
              <AgendaList
                data={data}
                tab={tab}
                query={query}
                recipient={recipient}
                visible={channel.visible}
                webAccess={webAccess}
                now={now}
                selected={selected ?? undefined}
                busy={busy || editing}
                onTab={(key) => {
                  setTab(key);
                  if (!editing && !busy) show(null);
                }}
                onClear={() => {
                  setFilter("all");
                  clear();
                }}
                onSelect={(item) => {
                  if (!busy) show({ kind: "status" in item ? "run" : "task", id: item.id });
                }}
                onToggle={(row) => change(row, row.state === "paused" ? "resume" : "pause")}
              />
            ) : (
              !failed && <p role="status">Загружаю расписание…</p>
            )}
          </div>
        </div>
      </section>
      {panel && (
        <aside className="planner-panel" aria-label={panelTitle}>
          <header className="planner-bar">
            <button
              className="planner-button"
              type="button"
              disabled={busy}
              aria-label="Назад"
              onClick={back}
            >
              <Icon name="back" />
            </button>
            <h2 tabIndex={-1} ref={heading}>
              {panelTitle}
            </h2>
            {panel.kind === "task" && task && task.state !== "done" && (
              <button
                type="button"
                className="planner-button"
                disabled={busy || task.running}
                aria-label="Изменить поручение"
                onClick={() => show({ kind: "edit", task })}
              >
                <Icon name="edit" />
              </button>
            )}
            <button
              type="button"
              className="planner-button"
              disabled={busy}
              aria-label="Закрыть панель"
              onClick={() => show(null)}
            >
              <Icon name="close" />
            </button>
          </header>
          {loadError}
          {!editing && actionError}
          {editing ? (
            <Editor
              key={panel.task?.id ?? "new"}
              client={client}
              sessionId={sessionId}
              task={panel.task}
              startWithEvent={!!panel.event}
              focusField={panel.field}
              channel={status}
              checking={channel.checking}
              busy={busy}
              now={now}
              error={error}
              cancel={back}
              save={(input, resolveSession, delayMs) =>
                void mutate(async () => {
                  const original = panel.task;
                  if (original && original.state !== "done") {
                    await client.changeSchedule(original.id, original.revision, "edit", input);
                    show({ kind: "task", id: original.id });
                  } else {
                    const session = await resolveSession();
                    // Отсчитываем относительный срок после подтверждения, даже при создании нового чата.
                    if (delayMs && input.rule.type === "once") {
                      const atMs = Date.now() + delayMs;
                      input.rule = { type: "once", atMs, ...scheduleLocal(atMs, input.zone, true) };
                    }
                    const created = await client.createSchedule(session, input);
                    rememberCreated(created);
                    show({ kind: "task", id: created.id });
                  }
                  setQuery("");
                  setFilter("all");
                  setTab("all");
                })
              }
            />
          ) : panel.kind === "delete" ? (
            <div className="planner-body">
              <h3>{panel.task.title}</h3>
              <p>Новых запусков не будет. Чат и история сохранятся.</p>
              <button
                type="button"
                className="btn btn--danger"
                disabled={busy}
                onClick={() => change(panel.task, "delete")}
              >
                Удалить расписание
              </button>
              <button type="button" className="planner-button" disabled={busy} onClick={back}>
                Отмена
              </button>
            </div>
          ) : run ? (
            <Result
              key={JSON.stringify([run.id, run.deliveries?.attempt, linked?.binding, retryAccount])}
              run={run}
              visible={channel.visible}
              recipient={retryAccount}
              busy={busy || channel.checking}
              retry={
                retryAccount
                  ? (attempt) => void mutate(() => client.retryDelivery(run.id, attempt))
                  : undefined
              }
              now={now}
              onOpenChat={onOpenChat}
              openTask={linked ? () => show({ kind: "task", id: linked.id }) : undefined}
            />
          ) : task ? (
            <Details
              openWorkflow={linkedWorkflow ? () => openWorkflow(linkedWorkflow) : undefined}
              key={task.id}
              client={client}
              task={task}
              visible={channel.visible}
              webAccess={webAccess}
              recipient={telegramAccount(task, status)}
              now={now}
              busy={busy || (channel.checking && external(task.delivery))}
              onOpenChat={onOpenChat}
              launch={
                launch?.taskId === task.id
                  ? (data?.history.findLast(
                      (item) => item.taskId === task.id && !launch.previous.has(item.id),
                    ) ?? "accepted")
                  : null
              }
              change={(action) => change(task, action)}
              edit={(field) => show({ kind: "edit", task, field })}
              remove={() => show({ kind: "delete", task })}
            />
          ) : (
            <p className="planner-body" role="status">
              {data ? "Запись недоступна." : failed ? "" : "Загрузка…"}
            </p>
          )}
        </aside>
      )}
    </section>
  );
}
