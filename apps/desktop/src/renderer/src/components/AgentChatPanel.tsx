/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { AgentChat, AgentRun, ProfileEdit } from "@luna/protocol";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LunaBridge } from "../../../shared/bridge.ts";
import { Agents, agentStatus } from "./Agents.tsx";
import { useAssignmentActions } from "./AssignmentActions.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";
import "../styles/agent-assignment.css";

interface Props {
  id: string;
  sessionId: string;
  client: LunaClient | null;
  run: AgentRun;
  readOnly: boolean;
  drawer: boolean;
  onClose: () => void;
  openExternal: LunaBridge["openExternal"];
  drafts: Map<string, string>;
}

type Assignment = NonNullable<AgentRun["assignment"]>;

const rights = new Map([
  ["read", "чтение файлов"],
  ["write", "изменение файлов"],
  ["shell", "терминал"],
  ["canvas", "холст"],
]);

function AssignmentDetails({ task }: { task: Assignment }) {
  return (
    <dl className="agent-assignment">
      <dt>Цель</dt>
      <dd>{task.goal}</dd>
      <dt>Критерий готовности</dt>
      <dd>{task.done}</dd>
      <dt>{task.temporary ? "Временная роль" : "Профиль"}</dt>
      <dd>
        {task.name}
        {task.temporary && <div>{task.temporary}</div>}
      </dd>
      <dt>Получатель</dt>
      <dd>
        {task.provider} · {task.model}
        <div>{task.address}</div>
      </dd>
      <dt>Права</dt>
      <dd>{task.rights.map((key) => rights.get(key) ?? key).join(", ") || "Нет"}</dd>
      <dt>Материалы</dt>
      <dd>{task.materials.join("\n") || "Нет"}</dd>
    </dl>
  );
}

function SaveRole({
  client,
  sessionId,
  name,
  instructions,
}: {
  client: LunaClient;
  sessionId: string;
  name: string;
  instructions: string;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(name);
  const [scope, setScope] = useState<ProfileEdit["scope"]>("project");
  const [state, setState] = useState<"idle" | "saving" | "error" | "saved">("idle");
  const field = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const saved = useRef<HTMLDivElement>(null);
  const saving = state === "saving";

  useLayoutEffect(() => {
    if (state === "saved") saved.current?.focus();
    else if (editing && state === "idle") field.current?.focus();
  }, [editing, state]);

  async function save() {
    if (saving || !title.trim()) return;
    setState("saving");
    try {
      await client.saveProfile(sessionId, {
        scope,
        spec: {
          name: title.trim(),
          instructions,
          target: "inherit",
          capabilities: ["read"],
          components: [],
          plugins: [],
          delegates: [],
        },
      });
      setState("saved");
    } catch {
      setState("error");
    }
  }

  function cancel() {
    setEditing(false);
    setState("idle");
    trigger.current?.focus();
  }

  if (state === "saved") {
    return (
      <div ref={saved} tabIndex={-1} role="status">
        Роль «{title.trim()}» сохранена {scope === "project" ? "в проекте" : "в личной библиотеке"}.
      </div>
    );
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="btn"
        aria-expanded={editing}
        onClick={() => (editing ? cancel() : setEditing(true))}
        disabled={saving}
      >
        Сохранить роль
      </button>
      {editing && (
        <form
          className="agent-role"
          aria-label="Сохранить роль"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!saving) cancel();
            }
          }}
        >
          <label className="st-field">
            Название роли
            <input
              ref={field}
              className="st-input"
              maxLength={80}
              required
              value={title}
              disabled={saving}
              onChange={(event) => setTitle(event.currentTarget.value)}
            />
          </label>
          <label className="st-field">
            Где сохранить
            <select
              className="st-input"
              value={scope}
              disabled={saving}
              onChange={(event) =>
                setScope(event.currentTarget.value === "user" ? "user" : "project")
              }
            >
              <option value="project">В этом проекте</option>
              <option value="user">В личной библиотеке</option>
            </select>
          </label>
          <div>
            Инструкция роли<div className="agent-role__instruction">{instructions}</div>
          </div>
          <div className="st-hint">
            Модель чата, только чтение файлов. Материалы и переписка не сохранятся.
          </div>
          {state === "error" && (
            <div role="alert">
              Не удалось сохранить роль. Проверьте название и доступ к проекту.
            </div>
          )}
          <div className="st-actions">
            <button
              type="submit"
              className="btn btn--primary"
              disabled={saving || !title.trim()}
              aria-busy={saving}
            >
              {saving ? "Сохраняем…" : "Сохранить"}
            </button>
            <button type="button" className="btn" disabled={saving} onClick={cancel}>
              Отмена
            </button>
          </div>
        </form>
      )}
    </>
  );
}

/** Монтируется с отдельным ключом на каждую пару задача/запуск. */
export function AgentChatPanel({
  id,
  sessionId,
  client,
  run,
  readOnly,
  drawer,
  onClose,
  openExternal,
  drafts,
}: Props) {
  const activity = useContext(Agents);
  const actions = useAssignmentActions();
  const key = JSON.stringify([sessionId, run.id]);
  const [data, setData] = useState<AgentChat | null>(null);
  const [draft, setDraft] = useState(() => drafts.get(key) ?? "");
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [sendError, setSendError] = useState(false);
  const request = useRef(0);
  const busy = useRef(false);
  const log = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const { assignment } = run;
  const name = assignment?.name ?? run.name;
  const stick = useRef(!assignment);
  const working = run.status === "running" || run.status === "queued";
  const stopping = activity?.stopping.has(run.id);
  const canSend = working && client && data?.canSend && !readOnly && !stopping;
  const showActions =
    assignment && !working && !readOnly && (actions || (client && assignment.temporary));

  function requestAction(action: "reassign" | "lead") {
    actions?.request(action, run);
    onClose();
  }

  const onLink = useCallback(
    (url: string) => {
      void openExternal(url).then(
        (how) => setNotice(how === "copied" ? "Ссылка скопирована." : null),
        () => setNotice("Не удалось открыть ссылку."),
      );
    },
    [openExternal],
  );

  useEffect(() => {
    close.current?.focus({ preventScroll: true });
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry вручную перезапускает чтение после ошибки
  useEffect(() => {
    if (!client || sending) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      if (busy.current) return;
      const ticket = ++request.current;
      try {
        const next = await client.agentChat(sessionId, run.id);
        if (disposed || ticket !== request.current) return;
        setFailed(false);
        setData((prev) =>
          prev &&
          prev.canSend === next.canSend &&
          prev.messages.length === next.messages.length &&
          prev.messages.every(
            (m, i) => m.role === next.messages[i]?.role && m.text === next.messages[i]?.text,
          )
            ? prev
            : next,
        );
      } catch {
        if (!disposed && ticket === request.current) setFailed(true);
      } finally {
        if (!disposed && working) timer = setTimeout(read, 1000);
      }
    };
    void read();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [client, sessionId, run.id, working, sending, retry]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: новый снимок прокручиваем только у нижнего края
  useLayoutEffect(() => {
    if (log.current && stick.current) log.current.scrollTop = log.current.scrollHeight;
  }, [data]);

  async function send() {
    const text = draft.trim();
    if (!text || !client || !canSend || busy.current) return;
    busy.current = true;
    request.current++;
    setSending(true);
    setSendError(false);
    try {
      const next = await client.sendAgentMessage(sessionId, run.id, text);
      stick.current = true;
      setData(next);
      if (drafts.get(key) === draft) drafts.delete(key);
      setDraft("");
      setFailed(false);
      setNotice("Уточнение передано агенту.");
    } catch {
      setSendError(true);
    } finally {
      busy.current = false;
      setSending(false);
    }
  }

  return (
    <aside
      className={drawer ? "info info--drawer agent-chat" : "info agent-chat"}
      aria-label={`Чат агента ${name}`}
      id={id}
    >
      <header className="agent-chat__head">
        <span className="agent-symbol">
          <Icon name="chat" size={18} />
        </span>
        <div>
          <strong>{name}</strong>
          <small>{agentStatus[run.status]}</small>
        </div>
        {working && activity && (
          <button
            className="agent-action"
            type="button"
            aria-label={`Остановить агента ${name}`}
            title="Остановить агента"
            disabled={readOnly || !client || stopping}
            onClick={() => void activity.stop(run.id)}
          >
            <Icon name="stop" size={18} />
          </button>
        )}
        <button
          type="button"
          ref={close}
          className="agent-action"
          aria-label="Закрыть чат агента"
          title="Закрыть чат агента"
          onClick={onClose}
        >
          <Icon name="close" size={18} />
        </button>
      </header>
      <section
        ref={log}
        className="agent-chat__log"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: прокрутка с клавиатуры через Page Up, Page Down, Home и End
        tabIndex={0}
        aria-label="Диалог исполнителя"
        onScroll={({ currentTarget: t }) => {
          stick.current = t.scrollHeight - t.clientHeight - t.scrollTop < 48;
        }}
      >
        {assignment && <AssignmentDetails task={assignment} />}
        <div role="log" aria-label="Переписка с агентом">
          {data?.messages.map(({ role, text }, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: записи журнала упорядочены, id у сообщений нет
            <div className="agent-chat__message" data-role={role} key={i}>
              {role === "task" && assignment ? (
                <details className="agent-original">
                  <summary>Исходное задание</summary>
                  <span>{text}</span>
                </details>
              ) : role === "assistant" ? (
                <Markdown text={text} onLink={onLink} />
              ) : (
                <>
                  {role === "task" && <strong>Задание от Luna</strong>}
                  {role === "activity" && <Icon name="tasks" size={15} />}
                  <span>{text}</span>
                </>
              )}
            </div>
          ))}
          {!failed && client && !data && <p>Загружаем переписку…</p>}
          {!failed && data?.messages.length === 0 && (
            <p>
              {working ? "Агент готовится к работе…" : "Переписка недоступна для этого запуска."}
            </p>
          )}
        </div>
        {showActions && (
          <div className="agent-assignment-actions">
            {actions && (
              <>
                <button type="button" className="btn" onClick={() => requestAction("reassign")}>
                  Переназначить
                </button>
                <button type="button" className="btn" onClick={() => requestAction("lead")}>
                  Передать ведение
                </button>
              </>
            )}
            {client && assignment.temporary && (
              <SaveRole
                client={client}
                sessionId={sessionId}
                name={name}
                instructions={assignment.temporary}
              />
            )}
          </div>
        )}
      </section>
      {failed && (
        <div role="alert">
          Переписку не удалось обновить.{" "}
          <button className="link" type="button" onClick={() => setRetry((n) => n + 1)}>
            Повторить
          </button>
        </div>
      )}
      {sendError && (
        <div role="alert">Не удалось подтвердить отправку. Проверьте переписку перед повтором.</div>
      )}
      {notice && <small role="status">{notice}</small>}
      {canSend || draft ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <div className="agent-chat__input">
            <textarea
              rows={1}
              aria-label={`Уточнение агенту ${name}`}
              placeholder="Уточнить задачу…"
              readOnly={!canSend || sending}
              value={draft}
              onChange={(e) => {
                const value = e.currentTarget.value;
                setDraft(value);
                if (value) drafts.set(key, value);
                else drafts.delete(key);
                setNotice(null);
                setSendError(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <button
              className="agent-action"
              type="submit"
              disabled={!canSend || !draft.trim() || sending}
              title="Отправить агенту"
              aria-label="Отправить агенту"
            >
              <Icon name="send" size={18} />
            </button>
          </div>
          <small>
            {sending
              ? "Отправляем…"
              : canSend
                ? "Уточнение получит только этот агент."
                : "Отправка недоступна. Текст можно скопировать."}
          </small>
        </form>
      ) : (
        <small>
          {!client
            ? "Нет связи с Luna."
            : !working
              ? run.status === "done"
                ? "Работа завершена. Чат доступен для чтения."
                : "Чат доступен для чтения. Перед повтором проверьте результат работы агента."
              : readOnly
                ? "Только чтение."
                : data
                  ? "Агент пока не принимает уточнения."
                  : null}
        </small>
      )}
    </aside>
  );
}
