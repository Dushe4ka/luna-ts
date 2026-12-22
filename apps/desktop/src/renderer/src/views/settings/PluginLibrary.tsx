/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import type {
  ImportReview,
  PluginAction,
  PluginCard,
  PluginChange,
  PluginInspect,
  PluginRefresh,
} from "@luna/protocol";
import { useCommands } from "@luna/react";
import {
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { LunaBridge, PickedSource } from "../../../../shared/bridge.ts";
import type { OpenTask } from "../../state/projects.ts";
import { PluginAccess, profileLabel } from "./PluginAccess.tsx";
import { initialSkills } from "./PluginCatalog.tsx";
import { publicAddress } from "./PluginProbe.tsx";
import {
  CurrentLaunches,
  InstalledParts,
  LaunchChanges,
  PluginMetadata,
  PluginReview,
} from "./PluginReview.tsx";
import { PluginSources, ScopePicker } from "./PluginSources.tsx";
import "./plugin-library.css";

const PluginStore = lazy(() => import("./PluginStore.tsx"));
const modes = {
  local: "Без интернета · Локальные источники",
  intranet: "Внутренняя сеть",
  online: "Сетевые источники по запросу",
};
type View =
  | { kind: "list" }
  | { kind: "add"; previous?: PluginCard }
  | { kind: "detail"; card: PluginCard; accessOnly?: boolean }
  | { kind: "review"; review: ImportReview; initialSkills?: string[]; previous?: PluginCard }
  | {
      kind: "confirm";
      card: PluginCard;
      action: PluginAction;
      change: PluginChange;
      accessOnly?: boolean;
      review?: ImportReview;
      names?: ReadonlyMap<string, string>;
    };

type Props = {
  onClose?: () => void;
  client: LunaClient;
  task: OpenTask;
  bridge: LunaBridge | undefined;
  query: string;
  onQuery: (text: string) => void;
  filter: string;
  setFilter: (filter: string) => void;
  onProfiles: (() => void) | undefined;
  exit: () => void;
  overlay: ReactNode;
  form: ReactNode;
  closeForm: () => void;
  standaloneCount: number;
  footer: ReactNode;
  children: ReactNode;
};

function Commands({
  client,
  workdir,
  query,
}: {
  client: LunaClient;
  workdir: string;
  query: string;
}) {
  const commands = useCommands(client, workdir);
  const list = commands.filter((c) =>
    `${c.name} ${c.help}`.toLowerCase().includes(query.trim().toLowerCase()),
  );
  if (!list.length) return null;
  return (
    <details>
      <summary>Команды чата · {list.length}</summary>
      <p className="st-hint">Введите / в чате и выберите команду.</p>
      {list.map((c) => (
        <p key={c.name}>
          <code>{c.name}</code> · {c.help}
        </p>
      ))}
    </details>
  );
}

type Notice = {
  change: PluginChange;
  names?: ReadonlyMap<string, string> | undefined;
};

function ChangeInfo({ change, names }: Notice) {
  return (
    <>
      <p>{change.message}</p>
      {!!change.profiles.length && (
        <p>Профили · {change.profiles.map((p) => profileLabel(p, names)).join(", ")}</p>
      )}
      {Array.from(new Set(change.issues), (issue) => (
        <p key={issue} className="st-warn">
          {issue}
        </p>
      ))}
    </>
  );
}

class SourcePickerError extends Error {}

function failure(error: unknown) {
  if (error instanceof SourcePickerError)
    return "Не удалось открыть источник. Проверьте подключение носителя. Выберите источник заново.";
  if (error instanceof ServerError) {
    if (error.status === 409)
      return "Состояние изменилось или проверка устарела. Заново выберите источник или пакет.";
    if (error.status === 403 && error.code === "policy_denied" && error.detail) return error.detail;
    if (error.status === 403)
      return "Доступ запрещён. Проверьте доверие к проекту и ограничения сети.";
    if (error.status === 413) return "Превышен допустимый размер пакета. Выберите другой источник.";
    if (error.status === 400) return "Проверьте формат пакета и параметры источника.";
  }
  return "Не удалось завершить действие. Обновите библиотеку и проверьте результат.";
}

export function PluginLibrary({
  onClose,
  client,
  task,
  bridge,
  query,
  onQuery,
  filter,
  setFilter,
  standaloneCount,
  onProfiles,
  exit,
  overlay,
  form,
  closeForm,
  footer,
  children,
}: Props) {
  const { id } = task;
  const [revision, reload] = useState(0);
  const refreshList = () => reload((n) => n + 1);
  const [view, setView] = useState<View>({ kind: "list" });
  const rootDir = task.projectRoot ?? task.workdir;
  const [projectDir, setProjectDir] = useState<string>();
  useEffect(() => {
    if (typeof client.listProjects !== "function") return;
    let live = true;
    void client.listProjects().then(
      (rows) => {
        if (live)
          setProjectDir(
            rows.find((row) => row.workdir === rootDir && row.kind === "project")?.workdir,
          );
      },
      () => {
        if (live) setProjectDir(undefined);
      },
    );
    return () => {
      live = false;
    };
  }, [client, rootDir]);
  const canProject = projectDir === rootDir;
  const [selectedScope, setScope] = useState<PluginCard["scope"]>("user");
  const scope = canProject ? selectedScope : "user";
  const [message, setMessage] = useState<Notice>();
  const [fault, setFault] = useState("");
  const [operation, setOperation] = useState<"read" | "write">();
  const busy = !!operation;
  const active = useRef<AbortController | null>(null);
  const root = useRef<HTMLElement>(null);
  const opener = useRef<string | null>(null);
  const previous = useRef(view);
  const list = view.kind === "list";
  useEffect(() => () => active.current?.abort(), []);
  useLayoutEffect(() => {
    if (previous.current === view) return;
    previous.current = view;
    const trigger =
      list && opener.current !== null
        ? [
            ...(root.current?.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
              "[data-plugin]",
            ) ?? []),
          ].find((b) => b.dataset.plugin === opener.current)
        : null;
    const target =
      trigger && !trigger.disabled
        ? trigger
        : root.current?.querySelector<HTMLElement>(
            ".shop-form [tabindex='-1'], .shop-search input",
          );
    target?.focus();
    target?.scrollIntoView?.({ block: "nearest" });
  }, [view, list]);
  function navigate(next: View, trigger = "") {
    if (list && next.kind !== "list") opener.current = trigger;
    setFault("");
    setMessage(undefined);
    setView(next);
  }
  function back() {
    navigate(
      view.kind === "confirm"
        ? { kind: "detail", card: view.card, accessOnly: !!view.accessOnly }
        : { kind: "list" },
    );
  }
  function cancelRead() {
    active.current?.abort();
    active.current = null;
    setOperation(undefined);
    back();
  }
  async function run<T>(
    request: (signal: AbortSignal) => Promise<T>,
    done: (value: T) => void,
    mode: "read" | "write" = "write",
  ) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setOperation(mode);
    setFault("");
    setMessage(undefined);
    try {
      const result = await request(controller.signal);
      if (!controller.signal.aborted) done(result);
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ServerError && e.status === 409) {
        navigate({ kind: "list" });
        refreshList();
      }
      setFault(failure(e));
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setOperation(undefined);
      }
    }
  }
  function finish(change: PluginChange) {
    navigate({ kind: "list" });
    setMessage({ change, names: view.kind === "confirm" ? view.names : undefined });
    refreshList();
  }
  function refresh(input: PluginRefresh) {
    void run((signal) => client.refreshPluginSource(id, input, signal), finish);
  }
  function apply(action: PluginAction) {
    void run(
      async (signal) => {
        if (action.action === "favorite") return client.applyPlugin(id, action, signal);
        const change =
          view.kind === "confirm"
            ? view.change
            : await client.previewPluginChange(id, action, signal);
        signal.throwIfAborted();
        return client.applyPlugin(
          id,
          change.confirmation ? { ...action, confirmation: change.confirmation } : action,
          signal,
        );
      },
      (change) => {
        if (action.action === "install") {
          setFilter("connected");
          onQuery("");
          refreshList();
          navigate({ kind: "list" });
          setMessage({
            change: {
              ...change,
              message: `${change.message} Откройте пакет, чтобы включить его для профиля.`,
            },
          });
          return;
        }
        if (action.action === "enable" && view.kind === "confirm") {
          finish({
            ...change,
            message:
              change.message +
              " Пример запроса в чате выбранного профиля — «Какие задачи я могу решить с помощью " +
              view.card.name +
              "?»",
          });
        } else finish(change);
      },
    );
  }
  const replacement = view.kind === "add" ? view.previous : undefined;
  function review(data: ImportReview) {
    navigate({ kind: "review", review: data, ...(replacement ? { previous: replacement } : {}) });
  }
  function inspect(input: PluginInspect, previous?: PluginCard) {
    void run(
      (signal) => client.inspectPlugin(id, input, signal),
      previous ? (data) => navigate({ kind: "review", review: data, previous }) : review,
      "read",
    );
  }
  function open(item: PluginCard, access = false) {
    setScope(item.scope);
    navigate(
      { kind: "detail", card: item, accessOnly: access },
      access ? `switch:${item.id}` : item.id,
    );
  }
  function inspectEntry(item: PluginCard, target: PluginCard["scope"]) {
    if (item.remoteUrl !== undefined) {
      setScope(item.scope);
      navigate({ kind: "detail", card: item }, `add:${item.id}`);
      return;
    }
    if (list) opener.current = `add:${item.id}`;
    void run(
      (signal) =>
        client.inspectPlugin(id, { scope: target, source: { kind: "entry", id: item.id } }, signal),
      (review) =>
        navigate(
          { kind: "review", review, initialSkills: initialSkills(item, review) },
          `add:${item.id}`,
        ),
      "read",
    );
  }
  const card = view.kind === "detail" ? view.card : null;
  const accessOnly = view.kind === "detail" && !!view.accessOnly;
  const entry = card?.installed ? card.updateEntry : card?.id;
  const remote = card?.remoteUrl !== undefined;
  const address = publicAddress(card?.remoteUrl ?? "");
  useLayoutEffect(() => {
    if (form && view.kind === "add") setView({ kind: "list" });
  }, [form, view.kind]);
  function leavePanel() {
    if (form) closeForm();
    else if (operation === "read") cancelRead();
    else if (!busy) back();
  }
  const status = (
    <>
      {fault && (
        <p role="alert" className="st-outcome st-outcome--error">
          {fault}
        </p>
      )}
      {message && (
        <div role="status">
          <ChangeInfo {...message} />
        </div>
      )}
      {busy && <p role="status">Выполняю…</p>}
    </>
  );
  if (typeof client.listPlugins !== "function")
    return (
      <section className="pl-library ext-group">
        <input
          type="search"
          className="st-input"
          aria-label="Поиск по названию или задаче"
          value={query}
          onInput={(e) => onQuery(e.currentTarget.value)}
        />
        {form || (
          <>
            {children}
            {footer}
          </>
        )}
        {overlay}
      </section>
    );
  return (
    <section ref={root} aria-label="Плагины">
      <Suspense fallback={<p role="status">Открываю магазин…</p>}>
        <PluginStore
          client={client}
          task={task}
          chat={onClose}
          exit={exit}
          onProfiles={onProfiles}
          filter={filter}
          pick={setFilter}
          query={query}
          find={onQuery}
          revision={revision}
          standaloneCount={standaloneCount}
          extras={
            <>
              {children}
              {filter === "all" && query.trim() && typeof client.commands === "function" && (
                <Commands client={client} workdir={task.workdir} query={query} />
              )}
            </>
          }
          overlay={overlay}
          back={leavePanel}
          notice={list ? status : null}
          manual={(item, action) => {
            if (!item) navigate({ kind: "add" });
            else if (action === "add" && !item.installed)
              inspectEntry(item, canProject ? item.scope : "user");
            else open(item, action === "access");
          }}
          panel={
            form
              ? () => form
              : list && !busy
                ? undefined
                : (page) => (
                    <section
                      className="pl-library ext-group"
                      tabIndex={-1}
                      aria-label="Настройка плагина"
                    >
                      <div className="ext-row">
                        <h3>
                          {view.kind === "add"
                            ? "Добавить в библиотеку"
                            : view.kind === "confirm"
                              ? "Подтверждение"
                              : accessOnly
                                ? "Доступ к плагину"
                                : card
                                  ? "О плагине"
                                  : "Состав пакета"}
                        </h3>
                        <button
                          className="btn btn--ghost"
                          type="button"
                          disabled={operation === "write"}
                          onClick={operation === "read" ? cancelRead : back}
                        >
                          {operation === "read"
                            ? "Отменить просмотр"
                            : card
                              ? "К магазину"
                              : "Отмена"}
                        </button>
                      </div>
                      {page && view.kind === "add" && (
                        <span className="st-hint">{modes[page.mode]}</span>
                      )}

                      {status}
                      {view.kind === "add" && !view.previous && (
                        <>
                          {footer}
                          {page && page.sources.length > 0 && (
                            <details>
                              <summary>Источники · {page.sources.length}</summary>
                              {page.sources.map((source) => (
                                <div className="ext-row" key={source.id}>
                                  <span>{source.name}</span>
                                  <button
                                    className="btn"
                                    type="button"
                                    disabled={busy}
                                    onClick={() => refresh({ id: source.id })}
                                  >
                                    Обновить источник
                                  </button>
                                </div>
                              ))}
                            </details>
                          )}

                          {typeof client.commands === "function" && (
                            <Commands client={client} workdir={task.workdir} query="" />
                          )}
                        </>
                      )}
                      {view.kind === "add" && !page && (
                        <p role="status">
                          Не удалось получить список источников.{" "}
                          <button type="button" className="btn" onClick={refreshList}>
                            Повторить
                          </button>
                        </p>
                      )}
                      {!list && (
                        <fieldset className="pl-pane ext-group" disabled={busy}>
                          {view.kind === "add" && page && (
                            <PluginSources
                              canProject={canProject}
                              client={client}
                              sessionId={id}
                              bridge={bridge}
                              previous={view.previous}
                              page={page}
                              inspect={inspect}
                              refresh={refresh}
                              pick={(kind, base) => {
                                void run(
                                  async (signal) => {
                                    let picked: PickedSource | null | undefined;
                                    try {
                                      picked = await bridge?.choosePluginSource?.(id, kind);
                                    } catch {
                                      throw new SourcePickerError();
                                    }
                                    if (!picked || signal.aborted) return null;
                                    if (kind === "catalog")
                                      return client.refreshPluginSource(
                                        id,
                                        { ticket: picked.ticket },
                                        signal,
                                      );
                                    return client.inspectPlugin(
                                      id,
                                      { ...base, source: { kind, ticket: picked.ticket } },
                                      signal,
                                    );
                                  },
                                  (result) => {
                                    if (!result) return;
                                    if ("reviewId" in result) review(result);
                                    else finish(result);
                                  },
                                  kind === "catalog" ? "write" : "read",
                                );
                              }}
                            />
                          )}
                          {view.kind === "review" && (
                            <PluginReview
                              initialSkills={view.initialSkills}
                              client={client}
                              sessionId={id}
                              onInspect={(source) =>
                                inspect({ scope: view.review.scope, source }, view.previous)
                              }
                              review={view.review}
                              previous={view.previous}
                              onInstall={(parts) => {
                                const action: PluginAction = {
                                  action: "install",
                                  reviewId: view.review.reviewId,
                                  parts,
                                };
                                const previous = view.previous;
                                if (!previous) {
                                  apply(action);
                                  return;
                                }
                                void run(
                                  (signal) => client.previewPluginChange(id, action, signal),
                                  (change) =>
                                    navigate({
                                      kind: "confirm",
                                      action,
                                      card: previous,
                                      change,
                                      review: view.review,
                                    }),
                                );
                              }}
                            />
                          )}
                          {card && (
                            <>
                              <PluginMetadata item={card} />
                              {card.installed ? (
                                <InstalledParts
                                  client={client}
                                  sessionId={id}
                                  card={card}
                                  onCredentialChange={(message) =>
                                    finish({ message, profiles: [], issues: [] })
                                  }
                                />
                              ) : (
                                <ScopePicker
                                  canProject={canProject}
                                  scope={scope}
                                  change={setScope}
                                />
                              )}
                              {!accessOnly && card.update && (
                                <p>
                                  Установлено {card.version} → доступно {card.update}
                                </p>
                              )}
                              {!accessOnly &&
                                entry &&
                                (remote &&
                                (page?.mode === "local" || address?.protocol !== "https:") ? (
                                  <p className="st-hint">Загрузка ZIP по сети недоступна.</p>
                                ) : (
                                  <>
                                    {remote && (
                                      <p>
                                        Запрос к <bdi>{address?.href}</bdi>
                                      </p>
                                    )}
                                    <button
                                      type="button"
                                      className={card.installed ? "btn" : "btn btn--primary"}
                                      onClick={() =>
                                        !card.installed && !remote
                                          ? inspectEntry(card, scope)
                                          : inspect(
                                              {
                                                scope: card.installed ? card.scope : scope,
                                                ...(card.installed ? { replaceId: card.id } : {}),
                                                source: { kind: "entry", id: entry },
                                              },
                                              card.installed ? card : undefined,
                                            )
                                      }
                                    >
                                      {remote
                                        ? "Скачать ZIP и посмотреть состав"
                                        : card.installed
                                          ? "Посмотреть обновление из каталога"
                                          : "Посмотреть состав"}
                                    </button>
                                  </>
                                ))}
                              {!accessOnly && card.installed && (
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() =>
                                    apply({
                                      action: "favorite",
                                      id: card.id,
                                      expectedRevision: card.revision,
                                      value: !card.favorite,
                                    })
                                  }
                                >
                                  {card.favorite ? "Убрать из избранного" : "В избранное"}
                                </button>
                              )}
                              {card.installed && (
                                <PluginAccess
                                  client={client}
                                  sessionId={id}
                                  card={card}
                                  update={
                                    accessOnly
                                      ? undefined
                                      : () => navigate({ kind: "add", previous: card })
                                  }
                                  preview={(action, names) =>
                                    void run(
                                      (signal) => client.previewPluginChange(id, action, signal),
                                      (change) =>
                                        navigate({
                                          kind: "confirm",
                                          action,
                                          change,
                                          card,
                                          names,
                                          accessOnly,
                                        }),
                                    )
                                  }
                                />
                              )}
                            </>
                          )}
                          {view.kind === "confirm" && (
                            <>
                              <PluginMetadata item={view.card} />
                              {view.review && view.action.action === "install" && (
                                <LaunchChanges
                                  card={view.card}
                                  review={view.review}
                                  parts={view.action.parts}
                                />
                              )}
                              {view.action.action === "rollback" && (
                                <CurrentLaunches card={view.card} />
                              )}
                              <ChangeInfo change={view.change} names={view.names} />
                              {view.action.action === "rollback" && (
                                <p>После отката доступ нужно выдать заново.</p>
                              )}
                              <button
                                type="button"
                                className="btn btn--primary"
                                onClick={() => apply(view.action)}
                              >
                                Подтвердить
                              </button>
                            </>
                          )}
                        </fieldset>
                      )}
                    </section>
                  )
          }
        />
      </Suspense>
    </section>
  );
}
