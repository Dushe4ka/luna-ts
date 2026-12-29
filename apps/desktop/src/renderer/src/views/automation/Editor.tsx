/** @jsxImportSource react */
import {
  type AutomationCard,
  type AutomationDraft,
  type AutomationEdge,
  AutomationGraph,
  type AutomationNode,
  type AutomationSave,
  AutomationTrigger,
  type AutomationValidation,
  AutomationValue,
  type AutomationVersion,
  ScheduleRule,
} from "@luna/protocol";
import { type AutomationsStore, useAutomations } from "@luna/react";
import {
  type ReactElement,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { ApprovalInbox } from "./ApprovalInbox.tsx";
import { LocalAssistant, renderAutomationTools } from "./Assistant.tsx";
import {
  AssistantDialogue,
  type AssistInput,
  type AssistThread,
  sameScheme,
} from "./AssistantDialogue.tsx";
import { Catalog } from "./Catalog.tsx";
import { Debugger } from "./Debugger.tsx";
import { Glyph } from "./Glyph.tsx";
import { Graph, type Layout, portNames, title } from "./Graph.tsx";
import { HttpApprovals } from "./HttpApprovals.tsx";
import { Inspector, watchedPath } from "./Inspector.tsx";
import { differences, Library } from "./Library.tsx";
import { PanelPlacement, usePanelAnchor, usePanelPreference } from "./PanelPlacement.tsx";
import { presetOf } from "./presets.ts";
import { ScenarioTemplates } from "./ScenarioTemplates.tsx";
import { TableManager } from "./TableManager.tsx";
import { Empty, More, ToolPane, type ToolPanel, type View } from "./Workbench.tsx";
import "./editor.css";
import "./orbit.css";
import "./node-actions.css";

export type Draft = AutomationDraft;
type Placement = { replace?: string; edge?: number; from?: AutomationEdge["from"]; out?: string };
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
    case "remove": {
      if (!has(edit.id)) return graph;
      const incoming = edges.filter((e) => e.to.nodeId === edit.id);
      const outgoing = edges.filter((e) => e.from.nodeId === edit.id);
      const next = edges.filter((e) => e.from.nodeId !== edit.id && e.to.nodeId !== edit.id);
      const from = incoming[0]?.from;
      const to = outgoing[0]?.to;
      // Восстанавливаем линейную связь. Ветвления и обработчики ошибок
      // требуют явного выбора следующего блока.
      if (
        incoming.length === 1 &&
        outgoing.length === 1 &&
        from &&
        to &&
        outgoing[0]?.from.port === "out" &&
        from.nodeId !== to.nodeId &&
        !next.some((e) => e.from.nodeId === from.nodeId && e.from.port === from.port)
      ) {
        next.splice(
          edges.findIndex((e) => e.to.nodeId === edit.id),
          0,
          { from, to },
        );
      }
      return { ...graph, nodes: nodes.filter((n) => n.nodeId !== edit.id), edges: next };
    }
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
  if (card.type === "form") config.fields = "name, email, message";
  if (card.type === "script") {
    config.language = "javascript";
    config.code = "return input.value;";
  }
  if (card.type === "records") {
    config.operation = "upsert";
    config.table = "Заказы";
  }
  if (card.type === "switch") config.cases = ["a", "b"];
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
    ...(presetOf(card) ? { label: card.title } : {}),
    config: { ...config, ...structuredClone(presetOf(card)?.config ?? {}) },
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
export function resources(
  draft: Draft,
  targets?: ReadonlyMap<string, string>,
  telegram?: AutomationValidation["telegram"],
) {
  const chatName = (ref: string) => {
    if (!targets) return ref;
    const title = targets.get(ref);
    if (!title) {
      complete = false;
      return `Чат недоступен · ${ref.slice(-8)}`;
    }
    return title;
  };
  const lines = new Set<string>();
  let complete = true;
  // Проверка сервера включает и уведомления внутри личных блоков.
  for (const ref of telegram?.recipients ?? []) {
    lines.add(`Уведомление в Telegram · ${ref === "chat" ? "чат Luna" : chatName(ref)}`);
  }
  for (const permission of draft.content.permissions) {
    lines.add(
      permission.kind === "notify"
        ? `Уведомление${permission.target === "telegram" ? " в Telegram" : ""} · ${chatName(permission.recipient.ref)}`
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
    if (type === "records")
      add(
        config.operation === "upsert" || config.operation === "delete"
          ? "Изменение таблицы"
          : "Чтение таблицы",
        config.table,
      );
    if (type === "request")
      add(
        `Запрос ${String(config.method ?? "GET")}`,
        config.url ??
          (config.ref && typeof config.ref === "object" && "id" in config.ref
            ? config.ref.id
            : undefined),
      );
    if (type === "approval") {
      const target = config.recipient;
      const chat =
        target && typeof target === "object" && "ref" in target && typeof target.ref === "string"
          ? chatName(target.ref)
          : undefined;
      if (config.telegram && draft.sessionId.startsWith("auto_") && !chat) complete = false;
      add(
        "Согласование",
        config.telegram
          ? `Владелец в Luna и Telegram · ${chat ?? "чат сценария"}`
          : "Владелец в Luna",
      );
    }
    if (type === "webhook" || type === "form") add("Локальный приём", "Адрес включается отдельно");
    if (type === "notify" || (type === "signal" && config.name === "telegram")) {
      const r = config.recipient;
      const target =
        r && typeof r === "object" && "ref" in r && typeof r.ref === "string"
          ? chatName(r.ref)
          : draft.sessionId.startsWith("auto_")
            ? undefined
            : "чат Luna";
      if (type === "signal") add("Входящие сообщения Telegram", target);
      else add(config.target === "telegram" ? "Уведомление в Telegram" : "Уведомление", target);
    }
  }
  return { lines: [...lines], complete };
}

const requirementTitle = new Map(
  Object.entries({
    model: "Модель",
    read: "Чтение файлов",
    write: "Запись в проект",
    notify: "Уведомления",
    network: "Сеть",
    connection: "Подключения",
    tool: "Инструменты",
    agent: "Агент",
    profile: "Профиль",
    telegram: "Telegram",
    code: "Код",
  }),
);
const correction = new Map(
  Object.entries({
    invalid_telegram: "Проверьте подключение Telegram и доступ к выбранному чату.",
    signal_name: "Введите название сигнала.",
    invalid_approval: "Проверьте срок ожидания, получателя и поля согласования.",
    invalid_script: "Проверьте синтаксис кода и выбранный язык.",
    invalid_notification: "Укажите доступный чат и текст уведомления.",
    invalid_ai_config: "Проверьте задание и доступ к модели.",
    invalid_condition: "Выберите данные и задайте условие.",
    invalid_path: "Проверьте адрес источника или путь в проекте.",
    invalid_seconds: "Задайте длительность в целых секундах.",
    invalid_schedule: "Проверьте расписание.",
    invalid_graph: "Проверьте связи между шагами.",
    unavailable_block: "Проверьте подключение, параметры шага и разрешения.",
    invalid_input: "Проверьте входные данные.",
  }),
);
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
    targets?: Map<string, string> | undefined;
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
      let targets: Map<string, string> | undefined;
      if (
        saved.sessionId.startsWith("auto_") &&
        (result.telegram ||
          saved.content.graph.nodes.some(
            (n) =>
              n.type === "notify" ||
              (n.type === "signal" && n.config.name === "telegram") ||
              (n.type === "approval" && n.config.telegram === true),
          ))
      ) {
        const { items } = await store.command((api, signal) => api.recipients(signal));
        const seen = new Set<string>(),
          same = new Set<string>();
        for (const { title } of items) {
          if (seen.has(title)) same.add(title);
          seen.add(title);
        }
        targets = new Map(
          items.map(({ title, recipient }) => [
            recipient.ref,
            same.has(title) ? `${title} · ${recipient.ref.slice(-8)}` : title,
          ]),
        );
      }
      setReview({ candidate: saved, targets, result, requestId: crypto.randomUUID() });
      setFailed(false);
      status("");
    } catch {
      status("Проверка не удалась. Обновите черновик и повторите.");
    } finally {
      pending.current = false;
      busy(false);
    }
  }
  const access = review && resources(review.candidate, review.targets, review.result.telegram);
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
          {
            ...reviewOf(candidate),
            requestId,
            confirmed: true,
            ...(review.result.telegram && { telegramRevision: review.result.telegram.revision }),
          },
          signal,
        ),
      );
      setPublished(true);
      setReview(null);
      status(`Опубликована версия ${version.version}`);
      close?.();
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "invalid_telegram"
      )
        setReview(null);
      setFailed(true);
      status(
        error && typeof error === "object" && "code" in error && error.code === "invalid_telegram"
          ? "Проверьте подключение Telegram и доступ к выбранному чату. Затем повторите публикацию."
          : "Публикация не подтверждена. Проверьте версию перед повтором.",
      );
    } finally {
      pending.current = false;
      setSending(false);
      busy(false);
    }
  }
  if (!saved.draftId || published) return null;
  return (
    <>
      <button
        type="button"
        className="ae-icon ae-publish"
        disabled={blocked}
        onClick={check}
        aria-label="Проверить и опубликовать"
        title="Проверить и опубликовать"
      >
        <Glyph name="send" />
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
                <p>
                  {review.result.requirements.map((r) => requirementTitle.get(r) ?? r).join(" · ")}
                </p>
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
                    {n.label &&
                      cards.some((c) => c.type === n.type) &&
                      ` (${cards.find((c) => c.type === n.type)?.title})`}
                  </li>
                ))}
              </ol>
              {review.result.issues.map((issue) => (
                <p role="alert" key={JSON.stringify(issue)}>
                  {review.candidate.content.graph.nodes
                    .filter((n) => n.nodeId === issue.nodeId)
                    .map((n) => `${title(n, cards)} · `)}
                  {correction.get(issue.code) ?? "Проверьте параметры шага."}
                  <details>
                    <summary>Подробности</summary>
                    {[issue.nodeId, issue.field, issue.code].filter(Boolean).join(" · ")}
                  </details>
                </p>
              ))}
              {blocked && (
                <p role="alert">
                  {store.getSnapshot().connectionLost
                    ? "Публикация будет доступна после восстановления связи."
                    : "Черновик изменился. Проверьте новую версию."}
                </p>
              )}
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

const emptyLayout: Layout = {};
export interface EditorTools {
  saveSelection?: boolean;
  refreshCatalog?: () => void;
  saveDraft?: () => void;
  tab?: "Редактор" | "Запуски" | "Статистика";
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
  startWithAssistant?: boolean | undefined;
  backLabel?: string;
  editorGuard?: RefObject<((leave: () => void) => void) | null> | undefined;
  renderTools?: ((context: EditorTools) => ReactNode) | undefined;
  store: AutomationsStore;
  draftId: string | null;
  onClose?: () => void;
}
export function AutomationEditor({
  startWithAssistant = false,
  backLabel = "К планировщику",
  editorGuard,
  store,
  draftId,
  onClose,
  renderTools,
}: EditorProps): ReactElement {
  const {
    sessionId,
    enabled,
    reconnecting,
    connectionLost,
    details,
    selectedId,
    snapshot,
    error,
    loading,
  } = useAutomations(store);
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
          {backLabel}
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
      startWithAssistant={startWithAssistant}
      checkingAccess={reconnecting && !connectionLost}
      connectionLost={connectionLost}
      store={store}
      initial={initial}
      onCreated={(id) => {
        created.current = { sessionId, id };
        return store.select(id, { adoptCreated: true });
      }}
      renderTools={renderTools}
      backLabel={backLabel}
      editorGuard={editorGuard}
      close={onClose}
      error={connectionLost ? null : error}
    />
  );
}

type Positions = Record<string, Layout>;
// Место удалённого события существует только на холсте. В запрос сохранения,
// проверку и публикацию не попадают ни его настройки, ни временные связи.
type Slot = { id: string; type: string; version: number; links: AutomationEdge[] };
type Frame = {
  draft: Draft;
  positions: Positions;
  slot?: Slot | undefined;
  assistantTurn?: number | undefined;
};
function mountSource(graph: AutomationGraph, slot: Slot, source: AutomationNode): AutomationGraph {
  const targets = new Set(graph.nodes.map((n) => n.nodeId));
  return {
    ...graph,
    nodes: [source, ...graph.nodes],
    edges: [...graph.edges, ...slot.links.filter((e) => targets.has(e.to.nodeId))],
  };
}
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

function ConnectionStatus({ store }: { store: AutomationsStore }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    // Не отвлекаем при быстрой переподписке. Повторы самой подписки ведёт store.
    const timer = setTimeout(() => setVisible(true), 2000);
    return () => clearTimeout(timer);
  }, []);
  if (!visible) return null;
  return (
    <div className="ae-connection">
      <span role="status">Восстанавливаю связь…</span>
      <button
        className="ae-icon"
        type="button"
        aria-label="Восстановить связь"
        title="Восстановить связь с сервером Luna"
        onClick={() => void store.sync()}
      >
        <Glyph name="repeat" />
      </button>
    </div>
  );
}

function Workspace({
  startWithAssistant,
  backLabel,
  editorGuard,
  checkingAccess,
  connectionLost,
  store,
  renderTools,
  initial,
  onCreated,
  close,
  error,
}: {
  startWithAssistant: boolean;
  backLabel: string;
  editorGuard: EditorProps["editorGuard"];
  store: AutomationsStore;
  checkingAccess: boolean;
  connectionLost: boolean;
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
  const graph = useMemo(
    () => subgraph(draft.content.graph, path) ?? draft.content.graph,
    [draft.content.graph, path],
  );
  const slot = !path.length ? frame.slot : undefined;
  const displayed = useMemo(
    () =>
      slot
        ? mountSource(graph, slot, {
            nodeId: slot.id,
            type: slot.type,
            version: slot.version,
            inputs: {},
            config: {},
            label: "Выбрать событие",
          })
        : graph,
    [slot, graph],
  );
  const scope = JSON.stringify(path);
  const [selected, setSelected] = useState("");
  const node = graph.nodes.find((n) => n.nodeId === selected);
  const standard = !renderTools || renderTools === renderAutomationTools;
  const [localTools, setLocalTools] = useState(false);
  const [wideChat, setWideChat] = useState(false);
  const [thread, setThread] = useState<AssistThread>({ turns: [] });
  const assistInput = useRef<AssistInput | null>(null);
  const previous = past.at(-1)?.draft;
  const [panel, setPanel] = useState<"inspector" | ToolPanel | Placement | null>(
    standard && startWithAssistant && !initial.automationId ? "Помощник" : null,
  );
  const place = typeof panel === "object" ? panel : null;
  const tool = typeof panel === "string" && panel !== "inspector" ? panel : null;
  const expanded = tool === "Помощник" && wideChat;
  const tab = tool === "Запуски" || tool === "Статистика" ? tool : "Редактор";
  const [mode, setMode] = useState<View | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [docked, setDocked] = usePanelPreference();
  const [pendingRule, setPendingRule] = useState(false);
  const [previewPort, preview] = useState<string | null>(null);
  const [shortcut, setShortcut] = useState<"until" | "personal" | null>(null);
  const work = useRef<HTMLDivElement>(null);
  const range = useRef({ down: false, changed: false });
  const view = mode ?? (narrow ? "Шаги" : "Схема");
  const canvas = view === "Схема" && !narrow;
  const anchor =
    panel === "inspector" && node
      ? "step"
      : place?.edge !== undefined || place?.from
        ? "link"
        : null;
  const compact = canvas && !docked && !!anchor;
  const shell = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [replacement, setReplacement] = useState<AutomationVersion | null>(null);
  useLayoutEffect(() => {
    const host = shell.current;
    if (checkingAccess || !host || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) setNarrow(entry.contentRect.width < 720);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [checkingAccess]);
  const [discardRule, setDiscardRule] = useState<(() => void) | null>(null);
  function leaveRule(next: () => void) {
    if (!pendingRule) return next();
    setDiscardRule(() => next);
  }
  function show(next: typeof panel, via: "until" | "personal" | null = null, id = selected) {
    if (next === "inspector" && panel === next && id === selected) return;
    leaveRule(() => {
      setSelected(id);
      openPanel(next, via);
    });
  }
  function openPanel(next: typeof panel, via: "until" | "personal" | null) {
    setWideChat(false);
    setShortcut(via);
    const target = document.activeElement;
    if (
      target instanceof HTMLElement &&
      shell.current?.contains(target) &&
      !target.closest(".ae-pane")
    ) {
      opener.current = target;
    }
    setPanel(next);
  }
  function hide() {
    leaveRule(closePanel);
  }
  function closePanel() {
    setWideChat(false);
    setShortcut(null);
    setPanel(null);
    const target = opener.current;
    if (tool === "Помощник" && (!target?.isConnected || target.closest(".ae-stage"))) {
      // На узком холсте кнопка станет доступной только после снятия inert.
      focusAssistant.current = true;
      return;
    }
    if (narrow && selected) {
      refocus.current = selected;
      return;
    }
    if (target?.isConnected && !target.closest(".ae-inspector"))
      target.focus({ preventScroll: true });
    else
      shell.current
        ?.querySelector<HTMLElement>(
          '.ae-node[aria-pressed="true"], .ae-empty button, .ae-more summary',
        )
        ?.focus();
  }
  const [focusName, setFocusName] = useState<{ select: boolean } | null>(null);
  function inspect(id: string, focus?: "node" | "rename") {
    setFocusName(focus === "node" ? null : { select: focus === "rename" });
    show("inspector", null, id);
  }
  function chooseMode(side: boolean) {
    setDocked(side);
    if (!panel) {
      const first = node ?? graph.nodes.find((n) => n.type === "if") ?? graph.nodes[0];
      if (first) inspect(first.nodeId, "node");
    }
  }
  function replaceSource(id: string) {
    show({ replace: id }, null, id);
  }
  function applyTemplate(content: AutomationVersion, name?: string) {
    const title =
      name && !draft.automationId && draft.title === "Новый сценарий" ? name : draft.title;
    record({ draft: { ...draft, content, title }, positions: {} });
    setReplacement(null);
    setPath([]);
    setSelected("");
    hide();
  }
  function chooseTemplate(content: AutomationVersion, name?: string) {
    if (draft.content.graph.nodes.length || draft.automationId) setReplacement(content);
    else applyTemplate(content, name);
  }
  function append(nodeId: string, port: string) {
    show({ from: { nodeId, port } }, null, nodeId);
  }
  const [cards, setCards] = useState<AutomationCard[] | null>(null);
  usePanelAnchor(
    work,
    anchor,
    selected,
    node?.type === "if" || node?.type === "switch",
    panel,
    compact && !!cards && !checkingAccess,
  );
  function isTrigger(id: string) {
    const n = graph.nodes.find((n) => n.nodeId === id);
    return (
      !!n &&
      (AutomationTrigger.safeParse({ nodeId: id, type: n.type }).success ||
        !!cards?.some((c) => c.trigger && c.type === n.type && c.version === n.version))
    );
  }
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [confirm, setConfirm] = useState<(() => void) | null>(null);

  const newer =
    initial.automationId === saved.automationId &&
    (initial.definitionRevision > saved.definitionRevision || initial.revision > saved.revision);
  const dirty = pendingRule || draft.content !== saved.content || draft.title !== saved.title;
  // Переход из боковой панели проходит через то же подтверждение, что и кнопка возврата.
  useLayoutEffect(() => {
    if (!editorGuard || (!dirty && !busy)) return;
    editorGuard.current = (leave) => {
      if (!busy) setConfirm(() => leave);
    };
    return () => {
      editorGuard.current = null;
    };
  }, [editorGuard, dirty, busy]);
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
  const [removed, setRemoved] = useState<{ id: string; name: string; scope: string } | null>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef<string | null>(null);
  const focusAssistant = useRef(false);
  const resumeInspector = useRef<{ frame: Frame; id: string; scope: string } | null>(null);
  useLayoutEffect(() => {
    if (removed) restoreButton.current?.focus({ preventScroll: true });
  }, [removed]);
  useLayoutEffect(() => {
    if (focusAssistant.current) {
      focusAssistant.current = false;
      shell.current
        ?.querySelector<HTMLElement>(".ae-help, .ae-empty .ae-control")
        ?.focus({ preventScroll: true });
    }
    if (refocus.current !== null) {
      const id = refocus.current;
      refocus.current = null;
      const target = Array.from(
        shell.current?.querySelectorAll<HTMLButtonElement>(".ae-node") ?? [],
      ).find((n) => n.dataset.nodeId === id);
      (
        target ??
        shell.current?.querySelector<HTMLElement>(".ae-empty button, .ae-node, .ae-more summary")
      )?.focus({ preventScroll: true });
    }
  });

  function record(next: Frame, assistantTurn?: number) {
    resumeInspector.current = null;
    setRemoved(null);
    if (!range.current.down || !range.current.changed) setPast([...past.slice(-99), frame]);
    range.current.changed = range.current.down;
    setFuture([]);
    setFrame({ ...next, assistantTurn });
    setStatus("");
  }
  function apply(edit: GraphEdit) {
    const root = edit.kind === "options" ? edit : nestedEdit(draft.content.graph, path, edit);
    const next = root ? applyEdit(draft, root) : draft;
    if (next === draft) {
      setStatus("Проверьте связь и ограничения размера схемы.");
      return false;
    }
    let layout = positions;
    if (edit.kind === "remove" && positions[scope]) {
      const { [edit.id]: _old, ...rest } = positions[scope];
      layout = { ...positions, [scope]: rest };
    }
    let nextSlot = frame.slot;
    if (!path.length) {
      // Пока у ветки нет события, её первая связь живёт только в слоте.
      // Удаление следующего шага подчиняется тем же правилам, что и в полном графе.
      if (slot && edit.kind === "remove" && slot.links.some((e) => e.to.nodeId === edit.id)) {
        const links = editGraph(displayed, edit).edges.filter((e) => e.from.nodeId === slot.id);
        nextSlot = { ...slot, links };
      }
      if (
        edit.kind === "remove" &&
        isTrigger(edit.id) &&
        next.content.graph.nodes.length &&
        !next.content.graph.nodes.some((n) => isTrigger(n.nodeId))
      ) {
        const deleted = graph.nodes.find((n) => n.nodeId === edit.id);
        const links = graph.edges.filter((e) => e.from.nodeId === edit.id);
        if (deleted && links.length) {
          nextSlot = { id: deleted.nodeId, type: deleted.type, version: deleted.version, links };
          layout = positions;
        }
      }
      if (
        !next.content.graph.nodes.length ||
        (edit.kind === "insert" &&
          AutomationTrigger.safeParse({ type: edit.node.type, nodeId: edit.node.nodeId }).success)
      )
        nextSlot = undefined;
    }
    record({ ...frame, draft: next, positions: layout, slot: nextSlot });
    return true;
  }
  function remove(id: string) {
    leaveRule(() => removeStep(id));
  }
  function removeStep(id: string) {
    const target = graph.nodes.find((n) => n.nodeId === id);
    if (!target || busy || !apply({ kind: "remove", id })) return;
    setPanel(null);
    setSelected("");
    setRemoved({ id, name: title(target, cards ?? []), scope });
  }
  function travel(back: boolean) {
    leaveRule(() => restore(back));
  }
  function restore(back: boolean) {
    const stack = back ? past : future;
    const next = stack.at(-1);
    if (!next) return;
    if (back && removed?.scope === scope) refocus.current = removed.id;
    setRemoved(null);
    setPast(back ? past.slice(0, -1) : [...past, frame]);
    setFuture(back ? [...future, frame] : future.slice(0, -1));
    setFrame(next);
    const restored = subgraph(next.draft.content.graph, path);
    // При повторе удаления фокусируем замену события или соседний шаг.
    // Следующее клавиатурное действие остаётся в редакторе.
    const active = document.activeElement?.closest<HTMLElement>(".ae-node");
    const focusedId = active?.dataset.nodeId;
    if (
      active &&
      focusedId &&
      shell.current?.contains(active) &&
      (active.hasAttribute("data-vacant") || !restored?.nodes.some((n) => n.nodeId === focusedId))
    )
      refocus.current =
        next.slot?.id === focusedId || active.hasAttribute("data-vacant")
          ? focusedId
          : (graph.edges.find((e) => e.to.nodeId === focusedId)?.from.nodeId ?? "");
    const resume = resumeInspector.current;
    resumeInspector.current = null;
    if (!panel && resume?.frame === next && resume.scope === scope) {
      if (!narrow) refocus.current = resume.id;
      inspect(resume.id, narrow ? undefined : "node");
    } else if (
      pendingRule ||
      place ||
      !restored ||
      (panel === "inspector" && !restored.nodes.some((n) => n.nodeId === selected))
    ) {
      if (panel === "inspector" && node && !pendingRule)
        resumeInspector.current = { frame, id: selected, scope };
      if (!refocus.current)
        refocus.current =
          (!path.length && next.slot?.id === selected ? selected : undefined) ??
          graph.edges.find((e) => e.to.nodeId === selected)?.from.nodeId ??
          restored?.nodes[0]?.nodeId ??
          "";
      setPanel(null);
      setSelected("");
    }
    setStatus("");
    if (!restored) setPath([]);
  }
  function pick(card: AutomationCard, location: Placement | null = place) {
    if (!location || card.unavailable) return;
    const n = createNode(card);
    if (location.replace) {
      if (!card.trigger || path.length) return;
      const source = { ...n, nodeId: location.replace };
      if (slot?.id === location.replace) {
        const restored = mountSource(graph, slot, source);
        if (restored.nodes.length > 256 || restored.edges.length > 512) {
          setStatus("Сначала освободите место для события и его связей.");
          return;
        }
        record({ draft: { ...draft, content: { ...draft.content, graph: restored } }, positions });
      } else if (!isTrigger(location.replace) || !apply({ kind: "change", node: source })) return;
      if (!narrow) refocus.current = source.nodeId;
      inspect(source.nodeId, narrow ? undefined : "node");
      return;
    }
    if (
      !apply({
        kind: "insert",
        ...location,
        node: n,
        out:
          card.type === "parallel" ? "a" : card.type === "loop" ? "done" : (card.ports[0] ?? "out"),
      })
    )
      return;
    if (!narrow) refocus.current = n.nodeId;
    inspect(n.nodeId, narrow ? undefined : "node");
  }
  function insert(edge: number) {
    show({ edge }, null, graph.edges[edge]?.from.nodeId ?? "");
  }
  async function save() {
    if (pendingRule) {
      setStatus("Сначала примените изменения в условии.");
      return;
    }
    if (frame.slot) {
      setStatus("Выберите событие или верните удалённый шаг перед сохранением.");
      return;
    }
    const bad = draft.content.graph.nodes.find(timerError);
    if (bad) {
      setPath([]);
      inspect(bad.nodeId);
      setStatus("Проверьте время запуска или длительность таймера.");
      return;
    }
    setBusy(true);
    setRemoved(null);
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
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  if (checkingAccess)
    return (
      <div role="status" className="ae-row">
        Проверяю доступ. Изменения остаются в этом окне.
        <button type="button" className="btn" onClick={() => void store.sync()}>
          Восстановить связь
        </button>
      </div>
    );
  const historyActions = (
    <>
      <button
        className="ae-icon"
        type="button"
        aria-label="Отменить"
        title="Отменить"
        disabled={!past.length}
        onClick={() => travel(true)}
      >
        <Glyph name="undo" />
        <span className="ae-description">Отменить</span>
      </button>
      <button
        className="ae-icon"
        type="button"
        aria-label="Повторить"
        title="Повторить"
        disabled={!future.length}
        onClick={() => travel(false)}
      >
        <Glyph name="redo" />
        <span className="ae-description">Повторить</span>
      </button>
    </>
  );
  const tools: EditorTools = {
    tab,
    saveSelection: shortcut === "personal",
    ...(!connectionLost &&
    !frame.slot &&
    !pendingRule &&
    !newer &&
    draft.title.trim() &&
    draft.content.graph.nodes.length
      ? { saveDraft: save }
      : {}),
    refreshCatalog: () => setRetry((n) => n + 1),
    cards: cards ?? [],
    dirty,
    conflict: newer,
    store,
    draft: { ...saved, content: draft.content, title: draft.title },
    selectedId: node?.nodeId ?? null,
    path,
    apply,
  };
  const edge = place?.edge === undefined ? undefined : graph.edges[place.edge];
  const from = edge?.from ?? place?.from;
  const before = graph.nodes.find((n) => n.nodeId === edge?.to.nodeId);
  const after = graph.nodes.find((n) => n.nodeId === from?.nodeId);
  const context =
    after && from
      ? `После «${title(after, cards ?? [])}»${from.port === "out" ? "" : ` · ${portNames.get(from.port) ?? from.port}`}${before ? ` перед «${title(before, cards ?? [])}»` : ""}`
      : undefined;
  const root = !path.length;
  const empty = !graph.nodes.length;
  const assistant = standard
    ? () => {
        setLocalTools(false);
        show(tool === "Помощник" ? null : "Помощник");
      }
    : undefined;
  return (
    <section
      ref={shell}
      className="ae"
      aria-label="Редактор автоматизации"
      onKeyDown={(e) => {
        if (
          !busy &&
          !e.defaultPrevented &&
          !e.nativeEvent.isComposing &&
          (e.metaKey || e.ctrlKey) &&
          !e.altKey &&
          e.key.toLowerCase() === "z" &&
          e.target instanceof HTMLElement &&
          !e.target.closest("input,textarea,select,[contenteditable],[role=dialog]") &&
          e.target.closest(".ae-stage,.ae-header")
        ) {
          e.preventDefault();
          e.stopPropagation();
          travel(!e.shiftKey);
          return;
        }
        if (
          e.key === "Escape" &&
          !e.repeat &&
          !e.defaultPrevented &&
          !e.nativeEvent.isComposing &&
          panel &&
          !busy
        ) {
          e.preventDefault();
          e.stopPropagation();
          if (tool === "Помощник" && localTools) setLocalTools(false);
          else if (expanded) setWideChat(false);
          else hide();
        }
      }}
    >
      <fieldset disabled={busy} className="ae-shell">
        <header className="ae-header">
          {close && (
            <>
              <button
                className="ae-back"
                type="button"
                aria-label={backLabel}
                title={backLabel}
                onClick={() => (dirty ? setConfirm(() => close) : close())}
              >
                <Glyph name="back" />
                <span>{backLabel === "К автоматизациям" ? "Автоматизации" : backLabel}</span>
              </button>
              <span className="ae-slash" aria-hidden="true">
                /
              </span>
            </>
          )}
          <label className="ae-title">
            <input
              aria-label="Название сценария"
              maxLength={240}
              value={draft.title}
              title={draft.title}
              placeholder="Название сценария"
              onInput={(e) =>
                record({ ...frame, draft: { ...draft, title: e.currentTarget.value } })
              }
            />
            <Glyph name="edit" size={16} />
          </label>
          {connectionLost && <ConnectionStatus store={store} />}
          <small className="ae-state">
            {dirty
              ? "Есть изменения"
              : saved.draftId
                ? "Сохранено"
                : saved.baseVersion
                  ? `Версия ${saved.baseVersion}`
                  : "Черновик"}
          </small>
          {!narrow && historyActions}
          <button
            type="button"
            className="ae-icon ae-save"
            data-dirty={dirty}
            title="Сохранить черновик"
            aria-label="Сохранить черновик"
            disabled={
              connectionLost || newer || !draft.title.trim() || !draft.content.graph.nodes.length
            }
            onClick={save}
          >
            <Glyph name="save" />
            Сохранить черновик
          </button>
          <Publication
            cards={cards ?? []}
            store={store}
            saved={saved}
            blocked={connectionLost || dirty || newer}
            close={close}
            status={setStatus}
            busy={setBusy}
          />
          {standard && !empty && (
            <button
              type="button"
              className="btn btn--primary ae-test"
              aria-label="Проверить"
              disabled={connectionLost}
              title="Проверить на примере"
              aria-expanded={tool === "Проба"}
              onClick={() => show(tool === "Проба" ? null : "Проба")}
            >
              <Glyph name="play" />
              <span>Проверить</span>
            </button>
          )}
          <More
            tab={tab}
            panel={tool}
            open={(name) => {
              if (name === "Помощник") setLocalTools(true);
              show(name);
            }}
            standard={standard}
            actions={narrow ? historyActions : null}
            root={root}
          />
        </header>
        {saved.baseVersion > 0 && <HttpApprovals store={store} id={saved.automationId} />}
        {saved.baseVersion > 0 && <ApprovalInbox store={store} automationId={saved.automationId} />}
        {!standard && tab === "Редактор" && renderTools?.(tools)}
        {replacement && (
          <ConfirmDialog
            title="Применить шаблон к черновику?"
            message="Шаги, настройки и права в редакторе заменятся содержимым шаблона. Изменение можно отменить. Опубликованная версия сохранится."
            confirmLabel="Применить шаблон"
            onConfirm={() => applyTemplate(replacement)}
            onCancel={() => setReplacement(null)}
          />
        )}
        {newer && (
          <div className="ae-row" role="status">
            Черновик изменился в другом окне. После загрузки можно вернуть свои правки кнопкой
            «Отменить».
            <button
              type="button"
              onClick={() => {
                record({ ...frame, slot: undefined, draft: initial });
                setSaved(initial);
                setPanel(null);
                setSelected("");
                setPath([]);
                setConfirm(null);
              }}
            >
              Загрузить версию сервера
            </button>
          </div>
        )}
        {discardRule && (
          <ConfirmDialog
            title="Отменить правку условия?"
            message="В условии остались неприменённые изменения."
            cancelLabel="Продолжить правку"
            confirmLabel="Отменить правку"
            onCancel={() => setDiscardRule(null)}
            onConfirm={() => {
              setDiscardRule(null);
              discardRule();
            }}
          />
        )}
        {confirm && dirty && (
          <ConfirmDialog
            title="Выйти без сохранения?"
            message="Последние изменения сценария будут потеряны."
            tone="danger"
            cancelLabel="Продолжить правку"
            confirmLabel="Выйти без сохранения"
            onCancel={() => setConfirm(null)}
            onConfirm={confirm}
          />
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
        <div
          ref={work}
          className={compact ? "ae-work ae-compact" : "ae-work"}
          data-panel={panel ? (compact ? "near" : "side") : "none"}
          onPointerDownCapture={(e) => {
            range.current.down = e.target instanceof HTMLInputElement && e.target.type === "range";
            range.current.changed = false;
            dragStart.current =
              panel &&
              e.button === 0 &&
              e.target instanceof Element &&
              e.target.closest(".ae-canvas") &&
              !e.target.closest("button")
                ? { x: e.clientX, y: e.clientY }
                : null;
          }}
          onPointerUpCapture={(e) => {
            range.current.down = false;
            const start = dragStart.current;
            dragStart.current = null;
            if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 4) hide();
          }}
          onPointerCancelCapture={() => {
            range.current.down = false;
            dragStart.current = null;
          }}
        >
          <div className="ae-stage" inert={expanded || (narrow && !!panel)}>
            {(!empty || !root) && (
              <div className="ae-toolbar">
                {!root && (
                  <button
                    type="button"
                    className="ae-control"
                    aria-label="К родительскому блоку"
                    title="К родительскому блоку"
                    onClick={() => {
                      leaveRule(() => {
                        setPath(path.slice(0, -1));
                        setSelected(path.at(-1) ?? "");
                        openPanel("inspector", null);
                      });
                    }}
                  >
                    <Glyph name="back" />
                  </button>
                )}
                {!empty && (
                  <>
                    <div className="ae-control ae-switch">
                      {(["Схема", "Шаги", "Конструктор"] as const).map((name) => (
                        <button
                          type="button"
                          key={name}
                          aria-label={name}
                          aria-pressed={view === name}
                          title={name === "Конструктор" ? "Конструктор · шаги с параметрами" : name}
                          onClick={() => setMode(name)}
                        >
                          <Glyph
                            name={
                              name === "Схема"
                                ? "automation"
                                : name === "Шаги"
                                  ? "list"
                                  : "settings"
                            }
                            size={16}
                          />
                          {name !== "Конструктор" && <span>{name}</span>}
                        </button>
                      ))}
                    </div>
                    {canvas && <PanelPlacement docked={docked} select={chooseMode} />}
                    <button
                      className="ae-control ae-new"
                      type="button"
                      aria-label="Добавить источник"
                      title="Добавить источник"
                      onClick={() => (slot ? replaceSource(slot.id) : show({}))}
                    >
                      <Glyph name="plus" />
                      <span>Добавить источник</span>
                    </button>
                  </>
                )}
              </div>
            )}
            {empty ? (
              <Empty
                cards={cards ?? []}
                first={() => show({})}
                assistant={assistant}
                templates={() => show("Шаблоны")}
                pick={(card) => pick(card, {})}
              />
            ) : (
              <>
                <Graph
                  key={scope}
                  graph={displayed}
                  docked={canvas && (docked || (!!panel && !compact))}
                  align={() => {
                    if (Object.keys(positions[scope] ?? {}).length)
                      record({ ...frame, positions: { ...positions, [scope]: {} } });
                  }}
                  previewPort={panel === "inspector" ? previewPort : null}
                  replace={root ? replaceSource : undefined}
                  isTrigger={isTrigger}
                  vacant={(id) => slot?.id === id}
                  checkUntil={
                    standard && root && !slot
                      ? (id) => {
                          show("Проба", "until", id);
                        }
                      : undefined
                  }
                  saveBlock={
                    standard
                      ? (id) => {
                          show("Библиотека и доступ", "personal", id);
                        }
                      : undefined
                  }
                  cards={cards ?? []}
                  positions={positions[scope] ?? emptyLayout}
                  builder={view !== "Схема"}
                  raw={view === "Конструктор"}
                  selected={selected}
                  select={inspect}
                  remove={remove}
                  activeEdge={place?.edge}
                  activeFrom={place?.from}
                  insert={insert}
                  append={append}
                  move={(id, p) =>
                    record({
                      ...frame,
                      positions: { ...positions, [scope]: { ...positions[scope], [id]: p } },
                    })
                  }
                />
                {assistant && (
                  <button
                    type="button"
                    className="ae-control ae-help"
                    aria-label="С Луной"
                    aria-expanded={tool === "Помощник"}
                    onClick={assistant}
                  >
                    <Glyph name="spark" />
                    <span>С Луной</span>
                  </button>
                )}
              </>
            )}
            {removed && (
              <div role="status" className="ae-removed">
                <span title={removed.name}>Шаг «{removed.name}» удалён</span>
                <button ref={restoreButton} type="button" onClick={() => travel(true)}>
                  <Glyph name="undo" size={16} />
                  Вернуть
                </button>
              </div>
            )}
          </div>
          {narrow && panel && !expanded && (
            <button
              type="button"
              className="ae-shade"
              aria-label="Вернуться к схеме"
              onClick={hide}
            />
          )}
          {place &&
            (cards ? (
              <Catalog
                key={JSON.stringify(place)}
                scope={draft.sessionId}
                refresh={async (type) => {
                  const list = await store.command(async (api, signal) => {
                    await api.refreshCatalog({ type, confirmed: true }, signal);
                    return api.catalog(signal);
                  });
                  setCards(list);
                }}
                cards={cards}
                source={!from}
                context={place.replace ? "Выберите событие для этой ветки" : context}
                pick={pick}
                close={hide}
              />
            ) : (
              <aside className="ae-pane">
                <button type="button" onClick={hide}>
                  Закрыть
                </button>
                <p role="status">{status || "Загрузка каталога…"}</p>
              </aside>
            ))}
          {panel === "inspector" && node && (
            <div className="ae-inspector">
              <Inspector
                select={(id) => inspect(id, "node")}
                replace={
                  root && isTrigger(node.nodeId) ? () => replaceSource(node.nodeId) : undefined
                }
                onPreview={preview}
                onPending={setPendingRule}
                close={hide}
                dock={compact ? () => chooseMode(true) : undefined}
                key={scope + node.nodeId}
                ctx={{
                  store,
                  automationId: saved.automationId,
                  version: saved.baseVersion,
                  published: !dirty && !saved.draftId && !path.length,
                }}
                node={node}
                graph={graph}
                cards={cards ?? []}
                change={(n) => apply({ kind: "change", node: n })}
                append={(port) => append(node.nodeId, port)}
                connect={(port, to) =>
                  apply({
                    kind: "connect",
                    edge: {
                      from: { nodeId: node.nodeId, port },
                      to: { nodeId: to, port: "in" },
                    },
                  })
                }
                focusName={focusName}
                remove={() => remove(node.nodeId)}
                disconnect={(index) => apply({ kind: "disconnect", index })}
                insert={insert}
                nested={
                  path.length < 8 && body(node)
                    ? () => {
                        setPath([...path, node.nodeId]);
                        setPanel(null);
                        setSelected("");
                      }
                    : undefined
                }
              />
            </div>
          )}
          {tool === "Помощник" && (
            <AssistantDialogue
              key={JSON.stringify([path, tools.selectedId])}
              tools={tools}
              thread={thread}
              inputCache={assistInput}
              historyToken={future}
              update={setThread}
              expanded={expanded}
              setExpanded={setWideChat}
              localTools={localTools}
              setLocalTools={setLocalTools}
              connectionLost={connectionLost}
              busy={busy || !!confirm || !!replacement}
              close={hide}
              accept={({ title, content }, turnId) => {
                record({ draft: { ...draft, title, content }, positions }, turnId);
                setPath([]);
                if (!root || !content.graph.nodes.some((n) => n.nodeId === selected))
                  setSelected("");
              }}
              check={() => show("Проба")}
              undo={
                previous &&
                thread.applied &&
                frame.assistantTurn === thread.turns.at(-1)?.id &&
                sameScheme(previous, thread.applied.before)
                  ? () => travel(true)
                  : undefined
              }
            >
              <LocalAssistant expanded tools={tools} first={() => show({})} />
            </AssistantDialogue>
          )}
          {tool && tool !== "Помощник" && (
            <ToolPane
              key={JSON.stringify([tool, shortcut, shortcut && selected])}
              name={tool}
              close={hide}
            >
              {tool === "Таблицы" && <TableManager store={store} />}
              {tool === "Шаблоны" && <ScenarioTemplates onChoose={chooseTemplate} />}
              {tool === "Проба" && <Debugger key={scope} {...tools} until={shortcut === "until"} />}
              {tool === "Библиотека и доступ" && <Library {...tools} />}
              {tab !== "Редактор" && (renderTools ?? renderAutomationTools)(tools)}
            </ToolPane>
          )}
        </div>
      </fieldset>
    </section>
  );
}
