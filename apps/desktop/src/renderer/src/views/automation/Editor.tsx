/** @jsxImportSource react */
import {
  type AutomationCard,
  type AutomationDraft,
  type AutomationEdge,
  AutomationGraph,
  type AutomationNode,
  type AutomationSave,
  type AutomationValidation,
  AutomationValue,
  ScheduleRule,
} from "@luna/protocol";
import { type AutomationsStore, useAutomations } from "@luna/react";
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { Catalog } from "./Catalog.tsx";
import { Graph, type Layout, title } from "./Graph.tsx";
import { Inspector, watchedPath } from "./Inspector.tsx";
import { differences } from "./Library.tsx";
import "./editor.css";

export type Draft = AutomationDraft;
type Placement = { edge?: number; from?: AutomationEdge["from"]; out?: string };
export type GraphEdit =
  | { kind: "options"; options: Partial<Pick<Draft["content"], "permissions" | "settings">> }
  | ({ kind: "insert"; node: AutomationNode } & Placement)
  | { kind: "change"; node: AutomationNode }
  | { kind: "remove"; id: string }
  | { kind: "connect"; edge: AutomationEdge }
  | { kind: "disconnect"; index: number };

function cyclic(graph: AutomationGraph, edge: AutomationEdge) {
  const seen = new Set([edge.to.nodeId]);
  for (const id of seen)
    for (const e of graph.edges) if (e.from.nodeId === id) seen.add(e.to.nodeId);
  return seen.has(edge.from.nodeId);
}

function editGraph(graph: AutomationGraph, edit: GraphEdit): AutomationGraph {
  const { nodes, edges } = graph;
  const has = (id: string) => nodes.some((n) => n.nodeId === id);
  switch (edit.kind) {
    case "options":
      return graph;
    case "insert": {
      if (has(edit.node.nodeId) || nodes.length >= 256) return graph;
      const incoming = edit.edge === undefined ? undefined : edges[edit.edge];
      if (edit.edge !== undefined && !incoming) return graph;
      const from = incoming?.from ?? edit.from;
      if (from && (!has(from.nodeId) || edges.length >= 512)) return graph;
      const next = edges.slice();
      if (from) {
        const first = { from, to: { nodeId: edit.node.nodeId, port: "in" } };
        if (incoming)
          next.splice(edges.indexOf(incoming), 1, first, {
            from: { nodeId: edit.node.nodeId, port: edit.out ?? "out" },
            to: incoming.to,
          });
        else next.push(first);
      }
      const list = nodes.slice();
      list.splice(
        incoming ? nodes.findIndex((n) => n.nodeId === incoming.to.nodeId) : nodes.length,
        0,
        edit.node,
      );
      return { ...graph, nodes: list, edges: next };
    }
    case "change":
      return has(edit.node.nodeId)
        ? { ...graph, nodes: nodes.map((n) => (n.nodeId === edit.node.nodeId ? edit.node : n)) }
        : graph;
    case "remove":
      return has(edit.id)
        ? {
            ...graph,
            nodes: nodes.filter((n) => n.nodeId !== edit.id),
            edges: edges.filter((e) => e.from.nodeId !== edit.id && e.to.nodeId !== edit.id),
          }
        : graph;
    case "connect": {
      const { from, to } = edit.edge;
      if (
        edges.length >= 512 ||
        !has(from.nodeId) ||
        !has(to.nodeId) ||
        cyclic(graph, edit.edge) ||
        edges.some(
          (e) =>
            e.from.nodeId === from.nodeId &&
            e.to.nodeId === to.nodeId &&
            e.from.port === from.port &&
            e.to.port === to.port,
        )
      )
        return graph;
      return { ...graph, edges: [...edges, edit.edge] };
    }
    case "disconnect":
      return edges[edit.index]
        ? { ...graph, edges: edges.filter((_, i) => i !== edit.index) }
        : graph;
  }
}

export function applyEdit(draft: Draft, edit: GraphEdit): Draft {
  if (edit.kind === "options") return { ...draft, content: { ...draft.content, ...edit.options } };
  const graph = editGraph(draft.content.graph, edit);
  return graph === draft.content.graph ? draft : { ...draft, content: { ...draft.content, graph } };
}

function body(n: AutomationNode) {
  const parsed = AutomationGraph.safeParse(n.config.body);
  return parsed.success ? parsed.data : null;
}
export function subgraph(root: AutomationGraph, path: readonly string[]) {
  let graph = root;
  for (const id of path) {
    const node = graph.nodes.find((n) => n.nodeId === id);
    const child = node && body(node);
    if (!child) return null;
    graph = child;
  }
  return graph;
}
function nestedEdit(root: AutomationGraph, path: string[], edit: GraphEdit): GraphEdit | null {
  const [id, ...rest] = path;
  if (!id) return edit;
  const node = root.nodes.find((n) => n.nodeId === id);
  const child = node && body(node);
  if (!node || !child) return null;
  const inner = nestedEdit(child, rest, edit);
  if (!inner) return null;
  const graph = editGraph(child, inner);
  if (graph === child) return null;
  const value = AutomationValue.safeParse(graph);
  if (!value.success) return null;
  return {
    kind: "change",
    node: {
      ...node,
      config: {
        ...node.config,
        body: value.data,
      },
    },
  };
}

function createNode(card: AutomationCard): AutomationNode {
  const config: AutomationNode["config"] = {};
  if (card.type === "loop") {
    config.kind = "repeat";
    config.count = 1;
  }
  if (card.type === "parallel") config.branches = ["a", "b"];
  if (card.type === "notify") {
    config.target = "chat";
    config.text = "";
  }
  if (card.type === "file" || card.type === "table") config.folder = ".";
  if (["interval", "delay", "wait"].includes(card.type)) config.seconds = 60;
  if (card.type === "schedule")
    config.rule = { type: "repeat", time: "09:00", days: [1, 2, 3, 4, 5] };
  return {
    nodeId: `step_${crypto.randomUUID().replaceAll("-", "")}`,
    type: card.type,
    version: card.version,
    config,
    inputs: {},
  };
}
function timerError(n: AutomationNode) {
  if (n.type === "schedule") {
    const result = ScheduleRule.safeParse(n.config.rule);
    return !result.success || result.data.type === "event";
  }
  const seconds = n.config.seconds;
  return (
    ["delay", "interval", "wait"].includes(n.type) &&
    (typeof seconds !== "number" ||
      !Number.isSafeInteger(seconds) ||
      seconds < 1 ||
      seconds > 315360000)
  );
}

export function reviewOf(draft: Draft) {
  return {
    automationId: draft.automationId,
    expectedDraftRevision: draft.revision,
    expectedRevision: draft.definitionRevision,
    baseVersion: draft.baseVersion,
  };
}

// Те же приоритеты, что в filePermissions. Динамический путь нельзя подтверждать как статический.
export function resources(draft: Draft) {
  const lines = new Set<string>();
  let complete = true;
  for (const permission of draft.content.permissions) {
    lines.add(
      permission.kind === "notify"
        ? `Уведомление · ${permission.recipient.ref}`
        : `${permission.kind} · ${permission.resource}`,
    );
  }
  for (const node of draft.content.graph.nodes) {
    const { type, config, inputs } = node;
    function add(label: string, value: unknown) {
      if (typeof value !== "string" || !value.trim()) {
        complete = false;
        lines.add(`${label} · ресурс не определён`);
      } else lines.add(`${label} · ${value}`);
    }
    function path(key: string) {
      const binding = inputs[key];
      if (inputs.file) return undefined;
      return binding?.kind === "literal" ? binding.value : binding ? undefined : config[key];
    }
    if (type === "read") {
      if (config.sourceId === undefined) add("Чтение", path("path"));
      else {
        const source = draft.content.graph.nodes.find(
          (n) => n.nodeId === config.sourceId && n.type === "file",
        );
        add(
          "Чтение из события",
          source && source.config.event !== "deleted" && !Object.keys(inputs).length
            ? watchedPath(source)
            : undefined,
        );
      }
    }
    if (type === "write") add("Запись", path("path"));
    if (type === "csv") add("Добавление строки CSV", path("path"));
    if (type === "move") {
      add("Перемещение · чтение и удаление", path("path"));
      add("Перемещение · запись", path("to"));
    }
    if (type === "file" || type === "table")
      add(
        type === "file" ? "Наблюдать файлы в папке" : "Наблюдать таблицы в папке",
        watchedPath(node),
      );
    if (type === "web" || type === "rss")
      add(type === "web" ? "Проверять страницу" : "Читать RSS", config.url);
    if (type === "notify")
      add("Уведомление", (config.target ?? "chat") === "chat" ? "чат Luna" : config.target);
  }
  return { lines: [...lines], complete };
}

function Publication({
  store,
  cards,
  saved,
  blocked,
  close,
  status,
  busy,
}: {
  store: AutomationsStore;
  saved: Draft;
  cards: AutomationCard[];
  blocked: boolean;
  close: (() => void) | undefined;
  status: (s: string) => void;
  busy: (b: boolean) => void;
}) {
  const [review, setReview] = useState<{
    candidate: Draft;
    result: AutomationValidation;
    requestId: string;
  } | null>(null);
  const [published, setPublished] = useState(false);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  async function check() {
    if (pending.current || blocked) return;
    pending.current = true;
    busy(true);
    status("Проверяю схему…");
    try {
      const result = await store.command((api, signal) =>
        api.validate(saved.draftId, reviewOf(saved), signal),
      );
      setReview({ candidate: saved, result, requestId: crypto.randomUUID() });
      setFailed(false);
      status("");
    } catch {
      status("Проверка не удалась. Обновите черновик и повторите.");
    } finally {
      pending.current = false;
      busy(false);
    }
  }
  const access = review && resources(review.candidate);
  const publishedContent = store.getSnapshot().details?.published;
  const changes =
    review && publishedContent ? differences(publishedContent, review.candidate.content) : [];
  async function publish() {
    if (
      !review?.result.valid ||
      !access?.complete ||
      review.candidate !== saved ||
      blocked ||
      pending.current
    )
      return;
    pending.current = true;
    setSending(true);
    busy(true);
    const { candidate, requestId } = review;
    try {
      const version = await store.command((api, signal) =>
        api.publish(
          candidate.draftId,
          { ...reviewOf(candidate), requestId, confirmed: true },
          signal,
        ),
      );
      setPublished(true);
      setReview(null);
      status(`Опубликована версия ${version.version}`);
      close?.();
    } catch {
      setFailed(true);
      status("Публикация не подтверждена. Проверьте версию перед повтором.");
    } finally {
      pending.current = false;
      setSending(false);
      busy(false);
    }
  }
  if (!saved.draftId || published) return null;
  return (
    <>
      <button type="button" disabled={blocked} onClick={check}>
        Проверить и опубликовать
      </button>
      {review && access && (
        <ConfirmDialog
          title={review.result.valid ? "Опубликовать сценарий?" : "Исправьте схему"}
          confirmLabel={sending ? "Публикую…" : "Опубликовать"}
          confirmDisabled={
            blocked ||
            sending ||
            !review.result.valid ||
            !access.complete ||
            review.candidate !== saved
          }
          onCancel={() => {
            if (!sending) setReview(null);
          }}
          onConfirm={publish}
          message={
            <div className="ae-review">
              <strong>
                {review.candidate.title} · версия {review.candidate.baseVersion + 1}
              </strong>
              <p>Сценарий станет активным и сможет выполнять эти действия в фоне.</p>
              {changes.length > 0 && (
                <details>
                  <summary>Изменения относительно публикации · {changes.length}</summary>
                  <ul>
                    {changes.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </details>
              )}
              {review.result.requirements.includes("model") && (
                <p>Сценарий обращается к модели. Стоимость заранее неизвестна.</p>
              )}
              <strong>Разрешения и ресурсы</strong>
              {review.result.requirements.length > 0 && (
                <p>{review.result.requirements.join(" · ")}</p>
              )}
              {access.lines.length ? (
                <ul>
                  {access.lines.map((line) => (
                    <li key={line}>
                      <bdi>{line}</bdi>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>Конкретные ресурсы не указаны.</p>
              )}
              {!access.complete && (
                <p role="alert">Укажите точные пути и адреса в настройках шагов.</p>
              )}
              <strong>Шаги сценария</strong>
              <ol>
                {review.candidate.content.graph.nodes.map((n) => (
                  <li key={n.nodeId}>
                    {title(n, cards)}
                    {n.label && ` (${n.type})`}
                  </li>
                ))}
              </ol>
              {review.result.issues.map((issue) => (
                <p role="alert" key={JSON.stringify(issue)}>
                  {[issue.nodeId, issue.field, issue.code].filter(Boolean).join(" · ")}
                </p>
              ))}
              {blocked && <p role="alert">Черновик изменился. Проверьте новую версию.</p>}
              {failed && (
                <p role="alert">Нет подтверждения от сервера. Повтор отправит тот же запрос.</p>
              )}
            </div>
          }
        />
      )}
    </>
  );
}

const tabs = ["Редактор", "Запуски", "Статистика"] as const;
export interface EditorTools {
  tab?: (typeof tabs)[number];
  cards?: AutomationCard[];
  dirty?: boolean;
  conflict?: boolean;
  store: AutomationsStore;
  draft: Draft;
  selectedId: string | null;
  path: readonly string[];
  apply: (edit: GraphEdit) => boolean;
}
export interface EditorProps {
  renderTools?: ((context: EditorTools) => ReactNode) | undefined;
  store: AutomationsStore;
  draftId: string | null;
  onClose?: () => void;
}
export function AutomationEditor({
  store,
  draftId,
  onClose,
  renderTools,
}: EditorProps): ReactElement {
  const { sessionId, enabled, reconnecting, details, selectedId, snapshot, error, loading } =
    useAutomations(store);
  const id = draftId
    ? snapshot?.items.find((item) => item.draftId === draftId)?.automationId
    : null;
  useEffect(() => {
    if (id && selectedId !== id) void store.select(id);
  }, [store, id, selectedId]);
  // При публикации из другого окна draftId исчезает. Сохраняем локальную
  // историю только для уже открытого сценария и показываем конфликт ревизий.
  const opened = useRef<{ draftId: string; id: string; sessionId: string } | null>(null);
  useEffect(() => {
    if (draftId && selectedId && details?.draft?.draftId === draftId)
      opened.current = { draftId, id: selectedId, sessionId };
  }, [draftId, selectedId, details, sessionId]);
  const same =
    opened.current?.draftId === draftId &&
    opened.current?.id === selectedId &&
    opened.current?.sessionId === sessionId;
  const ready = useRef<string | null>(null);
  // Назначение серверного ID после POST не открывает новый редактор.
  // Пока загружается карточка, оставляем на месте ввод, выделение и стек отмены.
  const created = useRef<{ sessionId: string; id: string } | null>(null);
  const adopted =
    !draftId && created.current?.sessionId === sessionId && created.current.id === selectedId;
  const key = JSON.stringify([sessionId, adopted ? null : selectedId, draftId]);
  const waiting =
    (draftId && !same && details?.draft?.draftId !== draftId) ||
    (selectedId && !details && !adopted);
  useEffect(() => {
    if (enabled && !waiting) ready.current = key;
  }, [enabled, waiting, key]);
  if (!enabled && !reconnecting) return <span hidden />;
  if (reconnecting ? ready.current !== key : waiting) {
    return (
      <div role="status">
        {loading ? "Открываю черновик…" : (error ?? "Черновик недоступен")}
        <button type="button" onClick={onClose}>
          К планировщику
        </button>
      </div>
    );
  }
  const def = details?.definition;
  const initial: Draft = details?.draft ?? {
    sessionId,
    draftId: "",
    automationId: def?.automationId ?? "",
    title: def?.title ?? "Новый сценарий",
    revision: 0,
    definitionRevision: def?.revision ?? 0,
    baseVersion: def?.currentVersion ?? 0,
    updatedAt: 0,
    content: details?.published ?? {
      schemaVersion: 1,
      graph: { nodes: [], edges: [] },
      settings: {},
      dependencies: [],
      permissions: [],
    },
  };
  return (
    <Workspace
      key={key}
      reconnecting={reconnecting}
      store={store}
      initial={initial}
      onCreated={(id) => {
        created.current = { sessionId, id };
        return store.select(id);
      }}
      renderTools={renderTools}
      close={onClose}
      error={error}
    />
  );
}

type Positions = Record<string, Layout>;
type Frame = { draft: Draft; positions: Positions };
function layoutKey(d: Draft) {
  return `luna.layout.${JSON.stringify([d.sessionId, d.automationId])}`;
}
function loadPositions(d: Draft): Positions {
  if (!d.automationId) return {};
  try {
    const data = JSON.parse(localStorage.getItem(layoutKey(d)) ?? "{}");
    const result: Positions = {};
    for (const [path, layout] of Object.entries(data)) {
      if (!path.startsWith("[") || !layout || typeof layout !== "object") continue;
      result[path] = Object.fromEntries(
        Object.entries(layout).filter(([, p]) => Number.isFinite(p?.x) && Number.isFinite(p?.y)),
      );
    }
    return result;
  } catch {
    return {};
  }
}

function Workspace({
  reconnecting,
  store,
  renderTools,
  initial,
  onCreated,
  close,
  error,
}: {
  store: AutomationsStore;
  reconnecting: boolean;
  initial: Draft;
  onCreated: (id: string) => Promise<void>;
  renderTools: EditorProps["renderTools"];
  close: (() => void) | undefined;
  error: string | null;
}) {
  const [frame, setFrame] = useState<Frame>(() => ({
    draft: initial,
    positions: loadPositions(initial),
  }));
  const { draft, positions } = frame;
  const [saved, setSaved] = useState(initial);
  const pendingSave = useRef<{ body: string; requestId: string } | null>(null);
  const [past, setPast] = useState<Frame[]>([]);
  const [future, setFuture] = useState<Frame[]>([]);
  const [path, setPath] = useState<string[]>([]);
  const graph = subgraph(draft.content.graph, path) ?? draft.content.graph;
  const scope = JSON.stringify(path);
  const [selected, setSelected] = useState("");
  const node = graph.nodes.find((n) => n.nodeId === selected);
  const [tab, setTab] = useState<(typeof tabs)[number]>("Редактор");
  const [builder, setBuilder] = useState(false);
  const [place, setPlace] = useState<Placement | null>(null);
  const [cards, setCards] = useState<AutomationCard[] | null>(null);
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [confirm, setConfirm] = useState(false);

  const newer =
    initial.automationId === saved.automationId &&
    (initial.definitionRevision > saved.definitionRevision || initial.revision > saved.revision);
  const dirty = draft.content !== saved.content || draft.title !== saved.title;
  useEffect(() => {
    if (retry) setStatus("");
    let active = true;
    store
      .command((api, signal) => api.catalog(signal))
      .then(
        (list) => {
          if (active) setCards(list);
        },
        () => {
          if (active) setStatus("Не удалось загрузить каталог.");
        },
      );
    return () => {
      active = false;
    };
  }, [store, retry]);
  useEffect(() => {
    if (!saved.automationId) return;
    try {
      localStorage.setItem(layoutKey(saved), JSON.stringify(positions));
    } catch {
      setStatus("Не удалось сохранить расположение блоков.");
    }
  }, [saved, positions]);
  function record(next: Frame) {
    setPast([...past.slice(-99), frame]);
    setFuture([]);
    setFrame(next);
    setStatus("");
  }
  function apply(edit: GraphEdit) {
    const root = edit.kind === "options" ? edit : nestedEdit(draft.content.graph, path, edit);
    const next = root ? applyEdit(draft, root) : draft;
    if (next === draft) {
      setStatus("Проверьте связь и ограничения размера схемы.");
      return false;
    }
    record({ ...frame, draft: next });
    return true;
  }
  function travel(back: boolean) {
    const stack = back ? past : future;
    const next = stack.at(-1);
    if (!next) return;
    setPast(back ? past.slice(0, -1) : [...past, frame]);
    setFuture(back ? [...future, frame] : future.slice(0, -1));
    setFrame(next);
    setPlace(null);
    setStatus("");
    if (!subgraph(next.draft.content.graph, path)) setPath([]);
  }
  function pick(card: AutomationCard) {
    if (!place) return;
    const n = createNode(card);
    if (
      !apply({
        kind: "insert",
        ...place,
        node: n,
        out:
          card.type === "parallel" ? "a" : card.type === "loop" ? "done" : (card.ports[0] ?? "out"),
      })
    )
      return;
    setPlace(null);
    setSelected(n.nodeId);
  }
  function insert(edge: number) {
    setPlace({ edge });
  }
  async function save() {
    const bad = draft.content.graph.nodes.find(timerError);
    if (bad) {
      setPath([]);
      setSelected(bad.nodeId);
      setPlace(null);
      setStatus("Проверьте время запуска или длительность таймера.");
      return;
    }
    setBusy(true);
    setStatus("Сохраняю черновик…");
    const payload = {
      ...(saved.automationId ? { automationId: saved.automationId } : {}),
      expectedRevision: saved.definitionRevision,
      expectedDraftRevision: saved.revision,
      baseVersion: saved.baseVersion,
      title: draft.title,
      content: draft.content,
    };
    try {
      // После потери ответа сервер узнаёт повтор по ключу и неизменному телу.
      const body = JSON.stringify([saved.draftId, payload]);
      if (pendingSave.current?.body !== body) {
        pendingSave.current = { body, requestId: crypto.randomUUID() };
      }
      const input: AutomationSave = { ...payload, requestId: pendingSave.current.requestId };
      const result = await store.command((api, signal) =>
        saved.draftId
          ? api.updateDraft(saved.draftId, input, signal)
          : api.createDraft(input, signal),
      );
      pendingSave.current = null;
      setSaved(result);
      setFrame({ ...frame, draft: result });
      if (!saved.automationId) await onCreated(result.automationId);
      setStatus("Черновик сохранён");
    } catch {
      setStatus("Черновик не сохранён. Проверьте параметры и версию.");
    } finally {
      setBusy(false);
    }
  }
  if (reconnecting)
    return (
      <div role="status" className="ae-row">
        Проверяю доступ. Изменения остаются в этом окне.
        <button type="button" className="btn" onClick={() => void store.sync()}>
          Восстановить связь
        </button>
      </div>
    );
  return (
    <section className="ae" aria-label="Редактор автоматизации">
      <fieldset disabled={busy} className="ae-shell">
        <header className="ae-row">
          {close && (
            <button type="button" onClick={() => (dirty ? setConfirm(true) : close())}>
              К планировщику
            </button>
          )}
          {renderTools && (
            <div role="tablist" aria-label="Автоматизация" className="ae-row">
              {tabs.map((name, i) => (
                <button
                  type="button"
                  key={name}
                  role="tab"
                  aria-selected={name === tab}
                  tabIndex={name === tab ? 0 : -1}
                  style={
                    name === tab
                      ? { borderBottomColor: "var(--accent)", fontWeight: 600 }
                      : undefined
                  }
                  onClick={() => setTab(name)}
                  onKeyDown={(e) => {
                    const offset = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                    const index =
                      e.key === "Home"
                        ? 0
                        : e.key === "End"
                          ? tabs.length - 1
                          : offset
                            ? (i + offset + tabs.length) % tabs.length
                            : -1;
                    const next = tabs[index];
                    if (!next) return;
                    e.preventDefault();
                    setTab(next);
                    e.currentTarget.parentElement?.querySelectorAll("button")[index]?.focus();
                  }}
                >
                  {name}
                </button>
              ))}
            </div>
          )}
          {tab === "Редактор" ? (
            <>
              <input
                aria-label="Название сценария"
                maxLength={240}
                value={draft.title}
                onInput={(e) =>
                  record({ ...frame, draft: { ...draft, title: e.currentTarget.value } })
                }
              />
              <button type="button" aria-pressed={!builder} onClick={() => setBuilder(false)}>
                Схема
              </button>
              <button type="button" aria-pressed={builder} onClick={() => setBuilder(true)}>
                Конструктор
              </button>
              <button
                type="button"
                aria-label="Отменить"
                title="Отменить"
                disabled={!past.length}
                onClick={() => travel(true)}
              >
                <span className="ae-wide">Отменить</span>
                <span className="ae-compact">↶</span>
              </button>
              <button
                type="button"
                aria-label="Повторить"
                title="Повторить"
                disabled={!future.length}
                onClick={() => travel(false)}
              >
                <span className="ae-wide">Повторить</span>
                <span className="ae-compact">↷</span>
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={newer || !draft.title.trim() || !draft.content.graph.nodes.length}
                onClick={save}
              >
                Сохранить черновик
              </button>
              <Publication
                cards={cards ?? []}
                store={store}
                saved={saved}
                blocked={dirty || newer}
                close={close}
                status={setStatus}
                busy={setBusy}
              />
            </>
          ) : (
            <strong>{draft.title}</strong>
          )}
        </header>
        {renderTools?.({
          tab,
          cards: cards ?? [],
          dirty,
          conflict: newer,
          store,
          draft: { ...saved, content: draft.content, title: draft.title },
          selectedId: node?.nodeId ?? null,
          path,
          apply,
        })}
        {newer && (
          <div className="ae-row" role="status">
            Черновик изменился в другом окне. После загрузки можно вернуть свои правки кнопкой
            «Отменить».
            <button
              type="button"
              onClick={() => {
                record({ ...frame, draft: initial });
                setSaved(initial);
                setPlace(null);
                setSelected("");
                setPath([]);
                setConfirm(false);
              }}
            >
              Загрузить версию сервера
            </button>
          </div>
        )}
        {confirm && (
          <div className="ae-row" role="alert">
            Изменения не сохранены.
            <button type="button" onClick={() => setConfirm(false)}>
              Продолжить правку
            </button>
            <button type="button" onClick={close}>
              Выйти без сохранения
            </button>
          </div>
        )}
        {(status || error) && (
          <div role="status">
            {status} {error}
            {!cards && (
              <button
                type="button"
                onClick={() => {
                  setRetry(retry + 1);
                }}
              >
                Загрузить каталог
              </button>
            )}
          </div>
        )}
        {tab === "Редактор" && (
          <>
            <div className="ae-row">
              {path.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setPath(path.slice(0, -1));
                    setSelected(path.at(-1) ?? "");
                    setPlace(null);
                  }}
                >
                  К родительскому блоку
                </button>
              )}
              {graph.nodes.length > 0 && (
                <button type="button" onClick={() => setPlace({})}>
                  Добавить источник
                </button>
              )}
              <small>
                {dirty ? "Есть изменения" : "Черновик"}
                <span className="ae-wide">
                  {" "}
                  ·{" "}
                  {builder
                    ? "Раскройте шаг для настройки"
                    : "Перемещайте блоки мышью или стрелками"}
                </span>
              </small>
            </div>
            <div className="ae-work">
              <Graph
                graph={graph}
                cards={cards ?? []}
                positions={positions[scope] ?? {}}
                builder={builder}
                selected={selected}
                select={(id) => {
                  setSelected(id);
                  setPlace(null);
                }}
                insert={insert}
                first={() => setPlace({})}
                move={(id, p) =>
                  record({
                    ...frame,
                    positions: { ...positions, [scope]: { ...positions[scope], [id]: p } },
                  })
                }
              />
              {place ? (
                cards ? (
                  <Catalog
                    scope={draft.sessionId}
                    cards={cards}
                    source={!place.from && place.edge === undefined}
                    pick={pick}
                    close={() => setPlace(null)}
                  />
                ) : (
                  <p role="status">Загрузка каталога…</p>
                )
              ) : (
                node && (
                  <Inspector
                    key={scope + node.nodeId}
                    node={node}
                    graph={graph}
                    cards={cards ?? []}
                    change={(n) => apply({ kind: "change", node: n })}
                    append={(port) => setPlace({ from: { nodeId: node.nodeId, port } })}
                    connect={(port, to) =>
                      apply({
                        kind: "connect",
                        edge: {
                          from: { nodeId: node.nodeId, port },
                          to: { nodeId: to, port: "in" },
                        },
                      })
                    }
                    remove={() => apply({ kind: "remove", id: node.nodeId })}
                    disconnect={(index) => apply({ kind: "disconnect", index })}
                    insert={insert}
                    nested={
                      path.length < 8 && body(node)
                        ? () => {
                            setPath([...path, node.nodeId]);
                            setSelected("");
                          }
                        : undefined
                    }
                  />
                )
              )}
            </div>
          </>
        )}
      </fieldset>
    </section>
  );
}
