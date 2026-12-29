/** @jsxImportSource react */
import { type LunaClient, ServerError } from "@luna/client";
import type { AutomationSave, AutomationScope, AutomationSummary } from "@luna/protocol";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon.tsx";
import { PERSONAL_KEY, type RailItem } from "../state/projects.ts";
import { Glyph } from "./automation/Glyph.tsx";
import "./automation-workspace.css";
import "./automation/assistant.css";

export interface WorkspaceChoice {
  key: string;
  create: boolean;
  projects: readonly RailItem[];
  select: (key: string) => void;
}

/** Обычный планировщик не запрашивает и не создаёт область. Открытый чат здесь не участвует. */
export function useAutomationWorkspace(client: LunaClient, choice?: WorkspaceChoice) {
  const key = choice?.key;
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; scope: AutomationScope } | null>(null);
  const scope = loaded && loaded.key === key ? loaded.scope : null;
  const [error, setError] = useState<string | null>(null);
  const [legacyId, setLegacyId] = useState<string | null>(null);
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    setLoaded(null);
    if (attempt > 0) setError(null);
    async function load(workdir: string) {
      try {
        const result = await client.automationScope(
          workdir === PERSONAL_KEY ? { kind: "personal" } : { kind: "project", workdir },
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setError(null);
          setLoaded({ key: workdir, scope: result });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(
          err instanceof ServerError && err.status === 403
            ? "Проверьте, что папка доступна и вы доверяете проекту."
            : err instanceof ServerError && err.status === 404
              ? "Обновите сервер Luna, чтобы открыть автоматизации без чата."
              : "Не удалось открыть автоматизации.",
        );
      }
    }
    void load(key);
    return () => controller.abort();
  }, [key, client, attempt]);
  const chat = scope?.legacy.find((row) => row.sessionId === legacyId);
  return {
    client,
    scope,
    error,
    chat,
    sessionId: chat?.sessionId ?? scope?.sessionId ?? null,
    chooseChat: setLegacyId,
    retry: () => setAttempt((n) => n + 1),
  };
}

type ImportProps = {
  client: LunaClient;
  scope: AutomationScope;
  onImported: () => void;
};

function ChatImport({ client, scope, onImported }: ImportProps) {
  const [source, setSource] = useState("");
  const chat = scope.legacy.find((row) => row.sessionId === source);
  const [busy, setBusy] = useState(false);
  return (
    <details className="automation-import">
      <summary>Импорт из чата</summary>
      <p>
        Копия появится в области «{scope.kind === "personal" ? "Личное" : scope.workdir}». Оригинал
        и история запусков останутся в чате. При публикации заново подтвердите разрешения.
      </p>
      <p>
        <strong>Перед включением копии отключите старое расписание в чате,</strong> чтобы избежать
        двойных запусков.
      </p>
      <label>
        Из какого чата
        <select
          className="planner-recipient"
          value={source}
          disabled={busy}
          onChange={(e) => setSource(e.currentTarget.value)}
        >
          <option value="">Выберите чат</option>
          {scope.legacy.map((row) => (
            <option key={row.sessionId} value={row.sessionId}>
              {row.title}
            </option>
          ))}
        </select>
      </label>
      {chat && (
        <ImportScenario
          key={chat.sessionId}
          client={client}
          source={chat.sessionId}
          destination={scope.sessionId}
          busy={busy}
          setBusy={setBusy}
          onImported={onImported}
        />
      )}
    </details>
  );
}

type ImportOption = { item: AutomationSummary; draft: boolean };

function ImportScenario({
  client,
  source,
  destination,
  busy,
  setBusy,
  onImported,
}: {
  client: LunaClient;
  source: string;
  destination: string;
  busy: boolean;
  setBusy: (value: boolean) => void;
  onImported: () => void;
}) {
  const [options, setOptions] = useState<ImportOption[]>();
  const [index, setIndex] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<{ title: string; needsRecipient: boolean } | null>(null);
  const pending = useRef<AutomationSave | null>(null);
  const lifetime = useRef<AbortSignal | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    if (attempt > 0) setError("");
    lifetime.current = controller.signal;
    const { signal } = controller;
    async function load() {
      const api = client.automations(source);
      const choices: ImportOption[] = [];
      // Размер страницы локального хранилища автоматизаций.
      const pageSize = 50;
      for (let offset = 0; !signal.aborted; offset += pageSize) {
        const { items } = await api.snapshot({ signal, offset });
        for (const item of items) {
          if (item.state === "archived") continue;
          if (item.draftId) choices.push({ item, draft: true });
          if (item.currentVersion) choices.push({ item, draft: false });
        }
        if (items.length < pageSize) break;
      }
      if (!signal.aborted) setOptions(choices);
    }
    void load().catch(() => {
      if (!signal.aborted) setError("Не удалось загрузить сценарии чата.");
    });
    return () => controller.abort();
  }, [client, source, attempt]);
  const selected = index === "" ? undefined : options?.[Number(index)];
  async function importDraft() {
    const signal = lifetime.current;
    if (!selected || busy || !signal || signal.aborted || source === destination) return;
    setBusy(true);
    setError("");
    try {
      // Повтор после потери ответа использует прежнюю квитанцию, даже если оригинал изменился.
      if (!pending.current) {
        const { item, draft } = selected;
        const details = await client.automations(source).details(item.automationId, signal);
        const content = draft ? details.draft?.content : details.published;
        if (signal.aborted) return;
        if (
          !content ||
          details.definition.state === "archived" ||
          (draft
            ? details.draft?.draftId !== item.draftId ||
              details.definition.updatedAt !== item.updatedAt
            : details.definition.currentVersion !== item.currentVersion)
        ) {
          setOptions(undefined);
          setIndex("");
          setError("Сценарий изменился. Обновите список и выберите версию заново.");
          return;
        }
        pending.current = {
          requestId: crypto.randomUUID(),
          expectedRevision: 0,
          expectedDraftRevision: 0,
          baseVersion: 0,
          title: draft && details.draft ? details.draft.title : details.definition.title,
          content: { ...content, permissions: [] },
        };
      }
      const copy = await client.automations(destination).createDraft(pending.current, signal);
      if (signal.aborted) return;
      setSaved({
        title: copy.title,
        needsRecipient: copy.content.graph.nodes.some(
          (node) => node.type === "notify" && !node.config.recipient,
        ),
      });
      onImported();
    } catch {
      if (!signal.aborted) setError("Не удалось подтвердить импорт. Повторите попытку.");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <>
      {error && (
        <p role="alert" className="planner-error">
          {error}
        </p>
      )}
      {!options ? (
        error ? (
          <button
            className="planner-button"
            type="button"
            onClick={() => {
              setAttempt((n) => n + 1);
            }}
          >
            Обновить список
          </button>
        ) : (
          <p role="status">Загружаю сценарии чата…</p>
        )
      ) : options.length === 0 ? (
        <p role="status">В чате нет доступных сценариев.</p>
      ) : (
        <>
          <label>
            Сценарий и версия
            <select
              className="planner-recipient"
              value={index}
              disabled={busy}
              onChange={(e) => {
                pending.current = null;
                setSaved(null);
                setError("");
                setIndex(e.currentTarget.value);
              }}
            >
              <option value="">Выберите сценарий</option>
              {options.map(({ item, draft }, i) => (
                <option value={i} key={`${item.automationId}:${draft}`}>
                  {item.title} · {draft ? "Черновик" : `Версия ${item.currentVersion}`}
                </option>
              ))}
            </select>
          </label>
          {saved ? (
            <p role="status">
              Черновик «{saved.title}» создан.
              {saved.needsRecipient && " Перед публикацией выберите чат в шагах уведомления."}
            </p>
          ) : (
            <button
              className="planner-button"
              type="button"
              disabled={!selected || busy}
              onClick={importDraft}
            >
              {busy ? "Импортирую…" : "Импортировать как черновик"}
            </button>
          )}
        </>
      )}
    </>
  );
}

const states = {
  active: "Включён",
  draft: "Черновик",
  paused: "На паузе",
  attention: "Требует внимания",
  archived: "В архиве",
};

type Props = {
  choice: WorkspaceChoice;
  workspace: ReturnType<typeof useAutomationWorkspace>;
  restore: string | null | undefined;
  search: RefObject<HTMLInputElement | null>;
  query: string;
  onQuery: (value: string) => void;
  items: readonly AutomationSummary[] | undefined;
  error: string | null;
  onRetry: () => void;
  onBuildWithLuna?: () => void;
  restoreAssistant?: boolean;
  onOpen: (item?: AutomationSummary) => void;
  onClose: () => void;
};

export function AutomationWorkspace({
  choice,
  workspace,
  restore,
  search,
  query,
  onQuery,
  items,
  error,
  onRetry,
  onOpen,
  onBuildWithLuna,
  restoreAssistant,
  onClose,
}: Props) {
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef<HTMLButtonElement>(null);
  const [filter, setFilter] = useState("Все");
  useLayoutEffect(() => {
    (previous.current ?? heading.current)?.focus();
  }, []);
  const term = query.trim().toLowerCase();
  const rows = items?.filter(
    (item) =>
      item.title.toLowerCase().includes(term) &&
      (filter === "Все" || (filter === "Включены" ? item.state === "active" : !!item.draftId)),
  );
  const legacy = workspace.scope?.legacy ?? [];
  const selected = choice.projects.find((p) => p.key === choice.key);
  const issue = workspace.error ?? error;
  return (
    <section className="planner automation-workspace" aria-label="Автоматизации">
      <div className="planner-list">
        <header className="planner-bar">
          <button className="planner-button" type="button" onClick={onClose} aria-label="К чату">
            <Icon name="back" />
            <span>К чату</span>
          </button>
          <select
            className="planner-recipient"
            aria-label="Область автоматизаций"
            value={choice.key}
            title={selected?.workdir ?? "Личные автоматизации"}
            onChange={(e) => choice.select(e.currentTarget.value)}
          >
            {!selected && <option value={choice.key}>Проект недоступен</option>}
            {choice.projects.map((project) => (
              <option key={project.key} value={project.key} disabled={!project.exists}>
                {project.kind === "personal" ? "Личное" : `Проект · ${project.name}`}
              </option>
            ))}
          </select>
          {legacy.length > 0 && (
            <select
              className="planner-recipient"
              aria-label="Сценарии из чатов"
              value=""
              onChange={(e) => {
                onQuery("");
                workspace.chooseChat(e.currentTarget.value);
              }}
            >
              <option value="" disabled>
                Сценарии из чатов
              </option>
              {legacy.map((chat) => (
                <option key={chat.sessionId} value={chat.sessionId}>
                  {chat.title}
                </option>
              ))}
            </select>
          )}
        </header>
        <div className="planner-scroll">
          <div className="planner-desk">
            <div className="planner-head">
              <h1 tabIndex={-1} ref={heading}>
                Автоматизации
              </h1>
              {onBuildWithLuna && (
                <button
                  type="button"
                  className="planner-button ae-build-with-luna"
                  ref={restoreAssistant ? previous : undefined}
                  disabled={!items || !!issue}
                  onClick={onBuildWithLuna}
                >
                  <Glyph name="spark" />
                  Собрать с Луной
                </button>
              )}
              <button
                type="button"
                className="btn btn--primary"
                ref={restore === null && !restoreAssistant ? previous : undefined}
                disabled={!items || !!issue}
                onClick={() => onOpen()}
              >
                <Icon name="plus" size={18} />
                Новый сценарий
              </button>
            </div>
            {workspace.scope && legacy.length > 0 && !issue && items && (
              <ChatImport
                key={workspace.scope.sessionId}
                scope={workspace.scope}
                client={workspace.client}
                onImported={() => {
                  onQuery("");
                  setFilter("Все");
                  onRetry();
                }}
              />
            )}
            {issue ? (
              <p role="alert" className="planner-error">
                {issue}{" "}
                <button type="button" className="planner-button" onClick={onRetry}>
                  Повторить
                </button>
              </p>
            ) : !items ? (
              <p role="status">Загружаю сценарии…</p>
            ) : items.length === 0 ? (
              <p className="planner-empty">
                Здесь пока нет сценариев. Выберите «Новый сценарий», чтобы задать событие и
                действия.
              </p>
            ) : (
              <>
                <div className="planner-actions">
                  <fieldset aria-label="Показать сценарии">
                    {["Все", "Черновики", "Включены"].map((name) => (
                      <button
                        type="button"
                        key={name}
                        className="planner-button"
                        aria-pressed={filter === name}
                        onClick={() => setFilter(name)}
                      >
                        {name}
                      </button>
                    ))}
                  </fieldset>
                  <label className="planner-search">
                    <Icon name="search" size={17} />
                    <input
                      ref={search}
                      type="search"
                      aria-label="Поиск сценариев"
                      placeholder="Найти сценарий"
                      value={query}
                      onChange={(e) => onQuery(e.currentTarget.value)}
                    />
                  </label>
                </div>
                {rows?.length === 0 && <p role="status">Подходящих сценариев нет.</p>}
                {rows?.map((item) => (
                  <div key={item.automationId} className="planner-row">
                    <button
                      type="button"
                      className="planner-open"
                      onClick={() => onOpen(item)}
                      ref={restore === item.automationId ? previous : undefined}
                    >
                      <span className="planner-mark">
                        <Icon name="automation" size={20} />
                      </span>
                      <span className="planner-name">
                        <strong>{item.title}</strong>
                      </span>
                      <small>
                        {states[item.state]}
                        {item.draftId && item.currentVersion > 0 ? " · Есть черновик" : ""}
                      </small>
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
