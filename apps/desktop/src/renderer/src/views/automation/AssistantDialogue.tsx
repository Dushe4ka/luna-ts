/** @jsxImportSource react */
import { AutomationError } from "@luna/client";
import type {
  AutomationAssistRequest,
  AutomationAssistResult,
  AutomationCard,
  UserQuestion,
} from "@luna/protocol";
import {
  memo,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Markdown } from "../../components/Markdown.tsx";
import { AssistantComposer } from "./AssistantComposer.tsx";
import type { Draft, EditorTools } from "./Editor.tsx";
import { stepsOf } from "./flow.ts";
import { BlockIcon, Glyph } from "./Glyph.tsx";
import { portNames, title } from "./Graph.tsx";
import { differences } from "./Library.tsx";
import { ChatPicker } from "./StepOptions.tsx";
import "./assistant.css";

type Proposal = NonNullable<AutomationAssistResult["proposal"]>;
type Turn = {
  id: number;
  scope: string | null;
  message: string;
  reply: string;
  question?: UserQuestion | undefined;
  changes?: string[] | undefined;
  decision?: string;
};

type Scheme = Pick<Draft, "title" | "content">;

// После сохранения порядок ключей в настройках блока может измениться.
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameValue(Reflect.get(a, k), Reflect.get(b, k)))
  );
}

export function sameScheme(a: Scheme, b: Scheme) {
  return a.title === b.title && sameValue(a.content, b.content);
}

// Снимок хранится только для последнего вопроса или предложения.
export type AssistThread = {
  turns: Turn[];
  pending?: {
    base: Draft;
    selection: string;
    proposal: Proposal | undefined;
    // Исходная версия модели, без правок из локального выбора получателя.
    preview: Scheme | undefined;
  };
  applied?: { before: Scheme; after: Scheme };
};

type Failure = { message: string; error?: string };
// Только в памяти открытого редактора. Повторяем запрос исключительно вручную.
export type AssistInput = {
  text: string;
  selection: string;
  whole: boolean;
  turn: number | undefined;
  choices: string[];
  failure: Failure | null;
};

interface Props {
  tools: EditorTools;
  thread: AssistThread;
  inputCache: RefObject<AssistInput | null>;
  historyToken: object;
  update: (thread: AssistThread) => void;
  accept: (proposal: Proposal, turnId: number) => void;
  undo: (() => void) | undefined;
  check: () => void;
  close: () => void;
  children: ReactNode;
  expanded: boolean;
  setExpanded: (value: boolean) => void;
  localTools: boolean;
  setLocalTools: (value: boolean) => void;
  busy: boolean;
  connectionLost: boolean;
}

const historyLimit = 16 * 1024;
const encoder = new TextEncoder();

function jsonSize(value: unknown) {
  return encoder.encode(JSON.stringify(value)).length;
}

// Считаем байты с учётом экранирования JSON, не разрезая символы UTF-16.
function fitText(text: string, bytes: number) {
  if (jsonSize(text) <= bytes) return text;
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (jsonSize(chars.slice(0, mid).join("")) <= bytes) low = mid;
    else high = mid;
  }
  return chars.slice(0, low).join("").trimEnd();
}

function history(turns: Turn[], scope: string | null) {
  const messages: NonNullable<AutomationAssistRequest["history"]> = [];
  for (const turn of turns.toReversed()) {
    if (turn.scope !== scope || (turn.question && turn.decision)) continue;
    const { message, reply, question, changes, decision } = turn;
    const prompt = [question?.question, question?.options.join(", ")].filter(Boolean).join("\n");
    const user = { role: "user" as const, text: message };
    const assistant = {
      role: "assistant" as const,
      text: [prompt, reply !== question?.question && reply, changes?.join("\n"), decision]
        .filter(Boolean)
        .join("\n")
        .slice(0, 8000)
        .replace(/[\uD800-\uDBFF]$/, ""),
    };
    if (jsonSize([user, assistant, ...messages]) > historyLimit) {
      if (messages.length || !question) break;
      // Делим остаток между репликами, сохраняя вопрос и варианты перед пояснением.
      const budget =
        historyLimit -
        jsonSize([
          { ...user, text: "" },
          { ...assistant, text: "" },
        ]);
      const reserve = Math.min(jsonSize(message), budget / 2);
      assistant.text = fitText(
        assistant.text,
        Math.min(budget - 8, Math.max(jsonSize(prompt), budget - reserve)),
      );
      user.text = fitText(message, budget - jsonSize(assistant.text));
    }
    messages.unshift(user, assistant);
    if (messages.length === 20) break;
  }
  return messages;
}

function SchemeSource({ content }: Pick<Scheme, "content">) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Полная схема</summary>
      {open && <pre>{JSON.stringify(content, null, 2)}</pre>}
    </details>
  );
}

const Preview = memo(function Preview({
  proposal,
  base,
  cards,
}: {
  proposal: Proposal;
  base: Draft;
  cards: AutomationCard[];
}) {
  const { graph } = proposal.content;
  const diff = differences(base.content, proposal.content);
  const inputs = new Map<string, string[]>();
  for (const { from, to } of graph.edges) {
    if (from.port === "out") continue;
    const branches = inputs.get(to.nodeId) ?? [];
    branches.push(portNames.get(from.port) ?? from.port);
    inputs.set(to.nodeId, branches);
  }
  return (
    <>
      <strong>{proposal.title}</strong>
      <ol className="ae-assist-steps" aria-label="Предпросмотр схемы">
        {stepsOf(graph, cards).map(({ node, card }) => {
          const branches = inputs.get(node.nodeId) ?? [];
          return (
            <li key={node.nodeId}>
              <BlockIcon type={node.type} category={card?.category} size={16} />
              <span>
                {branches.length > 0 && `${branches.join(", ")} → `}
                {title(node, cards)}
                {((node.type === "notify" && node.config.target === "telegram") ||
                  (node.type === "approval" && node.config.telegram === true)) &&
                  " · Telegram"}
                {card?.unavailable && <small>{card.unavailable}</small>}
              </span>
            </li>
          );
        })}
      </ol>
      <details>
        <summary>Изменения и разрешения</summary>
        {base.title !== proposal.title && (
          <p>
            {base.title} → {proposal.title}
          </p>
        )}
        <ul>
          {diff.map((change) => (
            <li key={change}>{change}</li>
          ))}
        </ul>
        <SchemeSource content={proposal.content} />
      </details>
      <small>Изменится только черновик. Сценарий не запустится.</small>
    </>
  );
});

function openLink(url: string) {
  void window.luna.openExternal(url).catch(() => {});
}

function LunaLine({ children }: { children: ReactNode }) {
  return (
    <div className="ae-assist-line">
      <div className="ae-assist-track" aria-hidden="true">
        <span className="ae-planet" />
      </div>
      <div className="ae-assist-reply">
        <strong className="ae-assist-name">Луна</strong>
        {children}
      </div>
    </div>
  );
}

const Exchange = memo(function Exchange({
  turn,
  activeQuestion,
  decision,
}: {
  turn: Turn;
  activeQuestion: boolean;
  decision: string | undefined;
}) {
  const question = turn.question?.question;
  // Уточнение остаётся у поля ввода до ответа, затем возвращается в историю.
  const answer =
    question &&
    turn.reply.endsWith(question) &&
    (turn.reply === question || /\s$/.test(turn.reply.slice(0, -question.length)))
      ? turn.reply.slice(0, -question.length).trimEnd()
      : turn.reply;
  return (
    <div>
      <div className="ae-assist-user">{turn.message}</div>
      {(!activeQuestion || answer) && (
        <LunaLine>
          {answer && <Markdown text={answer} onLink={openLink} />}
          {!activeQuestion && question && <p>{question}</p>}
          {turn.changes && (
            <details className="ae-assist-changes" open={!decision && turn.changes.length <= 3}>
              <summary>
                <Glyph name="right" size={14} />
                Изменения · {turn.changes.length}
              </summary>
              {[...new Set(turn.changes)].map((change) => (
                <div className="ae-assist-change" key={change}>
                  <Glyph name="edit" size={15} />
                  {change}
                </div>
              ))}
            </details>
          )}
          {decision &&
            (decision === appliedLabel ? (
              <div className="ae-assist-done">
                <Glyph name="check" size={16} />
                {decision}
              </div>
            ) : (
              <small>{decision}</small>
            ))}
        </LunaLine>
      )}
    </div>
  );
});

const appliedLabel = "Применено к черновику";

function differentDraft(a: Draft, b: Draft) {
  return (
    a.automationId !== b.automationId ||
    a.sessionId !== b.sessionId ||
    a.draftId !== b.draftId ||
    a.revision !== b.revision ||
    a.definitionRevision !== b.definitionRevision ||
    !sameScheme(a, b)
  );
}

export function AssistantDialogue({
  tools,
  thread,
  inputCache,
  historyToken,
  update,
  accept,
  undo,
  check,
  close,
  children,
  expanded,
  setExpanded,
  localTools,
  setLocalTools,
  busy: editing,
  connectionLost,
}: Props) {
  const busy = editing || connectionLost;
  const { store, draft, cards = [], path, conflict } = tools;
  const selection = JSON.stringify([path, tools.selectedId]);
  const selectedId = path.length ? null : tools.selectedId;
  const node = draft.content.graph.nodes.find((n) => n.nodeId === selectedId);
  const empty = !draft.content.graph.nodes.length;
  const { turns, pending, applied } = thread;
  const last = turns.at(-1);
  const [initial] = useState(() => inputCache.current);
  const restored = initial?.selection === selection && initial.turn === last?.id ? initial : null;
  const [whole, setWhole] = useState(
    () => restored?.whole ?? (pending?.selection === selection && last?.scope === null),
  );
  const scope = whole ? null : selectedId;
  const review = pending?.proposal;
  const awaitingRecipients = useMemo(() => {
    const scheme = review ?? applied?.after;
    if (!scheme || !store.getSnapshot().sessionId.startsWith("auto_")) return [];
    // В предпросмотре показываем выбор и после указания получателя.
    const configured = new Set(
      (pending?.base ?? scheme).content.graph.nodes
        .filter((n) => n.config.recipient)
        .map((n) => n.nodeId),
    );
    return scheme.content.graph.nodes.filter(
      (n) =>
        !configured.has(n.nodeId) &&
        (n.type === "notify" ||
          (n.type === "signal" && n.config.name === "telegram") ||
          (n.type === "approval" && n.config.telegram === true)),
    );
  }, [pending, review, applied, store]);
  const question = pending && last?.question;
  const [text, setText] = useState(initial?.text ?? "");
  const [choices, setChoices] = useState<string[]>(restored?.choices ?? []);
  const [sending, setSending] = useState("");
  const [info, setInfo] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const stale =
    conflict ||
    (pending &&
      (pending.selection !== selection ||
        last?.scope !== scope ||
        differentDraft(pending.base, draft)));
  const staleQuestion = !!question && !!stale;
  const { content, title: draftTitle } = draft;
  const state = useMemo(() => {
    if (!applied) return;
    const scheme = { content, title: draftTitle };
    if (undo && sameScheme(scheme, applied.after)) return "current";
    return sameScheme(scheme, applied.before) ? "undone" : "changed";
  }, [applied, content, draftTitle, undo]);
  const current = state === "current";
  const outcome =
    state === "undone"
      ? "Изменения отменены"
      : state === "changed"
        ? "Черновик изменён"
        : last?.decision;
  const [failure, setFailure] = useState<Failure | null>(restored?.failure ?? null);
  useLayoutEffect(() => {
    inputCache.current = {
      text,
      whole,
      selection,
      turn: last?.id,
      choices,
      failure: sending ? { message: sending } : failure,
    };
  }, [inputCache, text, whole, selection, last?.id, choices, sending, failure]);
  const latest = useRef({ draft, selection, scope, conflict, busy, accept, historyToken });
  useLayoutEffect(() => {
    latest.current = { draft, selection, scope, conflict, busy, accept, historyToken };
  });
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    (localTools ? back : input).current?.focus({ preventScroll: true });
  }, [localTools]);
  useLayoutEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    if (!connectionLost || !request.current) return;
    // Поле остаётся на месте. Прерванный запрос нельзя отправлять повторно без решения человека.
    request.current.abort();
    request.current = null;
    setFailure({ message: sending, error: "Связь прервалась. Запрос можно повторить." });
    setSending("");
  }, [connectionLost, sending]);
  useLayoutEffect(() => {
    const el = log.current;
    if (!el || localTools) return;
    const latest = last && el.querySelector<HTMLElement>('[role="log"] > div:last-child');
    el.scrollTop = sending || failure || !latest ? el.scrollHeight : latest.offsetTop - 16;
  }, [last, sending, failure, localTools]);

  function stop() {
    if (!request.current) return;
    request.current.abort();
    request.current = null;
    setFailure({ message: sending });
    setSending("");
    input.current?.focus();
  }

  async function send(message: string, keepText = false) {
    if (!message || message.length > 8000 || request.current || busy || conflict || staleQuestion)
      return;
    const controller = new AbortController();
    request.current = controller;
    setSending(message);
    setFailure(null);
    if (!keepText) setText("");
    setChoices([]);
    input.current?.focus();
    try {
      const previous = turns.map((turn) =>
        turn === last && outcome ? { ...turn, decision: outcome } : turn,
      );
      // При редактировании ещё не принятого варианта отправляем один снимок.
      // В режиме отдельного шага сохраняем исходные границы графа.
      const preview = !scope && !stale ? pending?.preview : undefined;
      const source = preview ?? draft;
      const result = await store.inspect(
        draft.automationId || null,
        (api, signal) =>
          api.assist(
            {
              message,
              title: source.title,
              content: source.content,
              ...(scope ? { selectedNodeId: scope } : {}),
              history: history(
                stale && review && message === last?.message
                  ? previous.filter(
                      (t) =>
                        t !== last &&
                        !(t.message === message && t.decision === "Предложение снято"),
                    )
                  : previous,
                scope,
              ),
            },
            signal,
          ),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const { proposal } = result;
      const live = latest.current;
      // Автоприменение работает только для исходной схемы и контекста.
      // Берём обработчик последнего рендера, чтобы не потерять раскладку и стек отмены.
      const auto =
        proposal &&
        result.autoApply === true &&
        !live.busy &&
        !live.conflict &&
        live.selection === selection &&
        live.scope === scope &&
        // Undo может вернуть тот же снимок, но повтор ручной правки нельзя терять.
        live.historyToken === historyToken &&
        !differentDraft(draft, live.draft);
      const turn: Turn = {
        id: (last?.id ?? 0) + 1,
        scope,
        message,
        reply: result.reply,
        question: result.question,
        changes: proposal?.changes,
      };
      const next: AssistThread = {
        turns: [
          ...previous
            .slice(-19)
            .map((t) => (review && t === last ? { ...t, decision: "Предложение снято" } : t)),
          turn,
        ],
      };
      if (auto && proposal) {
        live.accept(proposal, turn.id);
        turn.decision = appliedLabel;
        next.applied = { before: draft, after: proposal };
      } else if (proposal || result.question) {
        next.pending = { base: draft, selection, proposal, preview: proposal ?? preview };
      }
      update(next);
    } catch (err) {
      if (controller.signal.aborted) return;
      setFailure({
        message,
        error:
          err instanceof AutomationError
            ? err.message
            : "Луна не ответила. Проверьте соединение и повторите запрос.",
      });
    } finally {
      if (request.current === controller) {
        request.current = null;
        setSending("");
        if (document.activeElement?.classList.contains("ae-assist-send")) input.current?.focus();
      }
    }
  }
  function skip() {
    if (request.current) return;
    update({ turns: turns.map((t) => (t === last ? { ...t, decision: "Вопрос снят" } : t)) });
    setChoices([]);
    setFailure(null);
    input.current?.focus();
  }

  function decide(apply: boolean) {
    if (!review || !last || sending || (apply && (busy || stale))) return;
    setFailure(null);
    if (apply) accept(review, last.id);
    update({
      turns: turns.map((t) =>
        t === last ? { ...t, decision: apply ? appliedLabel : "Отклонено" } : t,
      ),
      ...(apply ? { applied: { before: draft, after: review } } : {}),
    });
    input.current?.focus();
  }

  return (
    <aside
      className={expanded ? "ae-pane ae-assist is-expanded" : "ae-pane ae-assist"}
      aria-label="С Луной"
    >
      <div className="ae-pane-head">
        <Glyph name="spark" size={19} />
        <h2>С Луной</h2>
        <button
          type="button"
          className="ae-icon"
          aria-expanded={info}
          title="Как Луна собирает схему"
          aria-label="Как Луна собирает схему"
          onClick={() => setInfo(!info)}
        >
          <Glyph name="info" />
        </button>
        <button
          type="button"
          className={expanded ? "ae-assist-fold" : "ae-icon"}
          aria-label={expanded ? "К схеме" : "Развернуть диалог"}
          title={expanded ? "К схеме" : "Развернуть диалог"}
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(!expanded);
            (localTools ? back : input).current?.focus({ preventScroll: true });
          }}
        >
          <Glyph name={expanded ? "dock" : "fit"} />
          {expanded && <span>К схеме</span>}
        </button>
        <button
          type="button"
          className="ae-icon"
          aria-label="Закрыть панель"
          title="Закрыть панель"
          onClick={close}
        >
          <Glyph name="close" />
        </button>
      </div>
      {info && (
        <small className="ae-assist-info">
          Луна получит ваш запрос, историю в этом контексте и{" "}
          {scope ? "выбранный шаг с его связями" : "всю схему с настройками"}. Не вводите ключи и
          пароли. При полном доступе Луна сразу меняет черновик. Правки можно отменить. Сохранение и
          запуск выполняются отдельно.
        </small>
      )}
      {localTools && (
        <div className="ae-assist-tools">
          <button ref={back} type="button" onClick={() => setLocalTools(false)}>
            <Glyph name="back" />К диалогу
          </button>
          {children}
        </div>
      )}
      <div className="ae-assist-body" hidden={localTools}>
        <div className="ae-assist-log" ref={log}>
          <div className="ae-assist-history" role="log" aria-label="Диалог с Луной">
            {!turns.length && !sending && !failure && (
              <LunaLine>
                <p>
                  {empty
                    ? "Что автоматизировать? Расскажите, с чего начать и какой результат нужен."
                    : `Что изменить в схеме «${draft.title}»?`}
                </p>
                <small>В меню «+» есть примеры и доступные блоки.</small>
              </LunaLine>
            )}
            {turns.map((turn) => (
              <Exchange
                key={turn.id}
                turn={turn}
                activeQuestion={turn === last && !!question && !staleQuestion && !sending}
                decision={turn === last ? outcome : turn.decision}
              />
            ))}
            {sending && (
              <div>
                <div className="ae-assist-user">{sending}</div>
                <div className="ae-assist-working" role="status">
                  <span className="ae-planet" aria-hidden="true" />
                  {empty ? "Подбираю блоки…" : "Сверяю шаги схемы…"}
                </div>
              </div>
            )}
            {failure && (
              <div>
                <div className="ae-assist-user">{failure.message}</div>
                <LunaLine>
                  {failure.error ? (
                    <p role="alert">{failure.error}</p>
                  ) : (
                    <p role="status">Остановлено.</p>
                  )}
                  <div className="ae-assist-actions">
                    <button
                      type="button"
                      disabled={busy || conflict || staleQuestion}
                      aria-label="Повторить запрос"
                      onClick={() => void send(failure.message, true)}
                    >
                      <Glyph name="repeat" size={16} />
                      Повторить
                    </button>
                    <button
                      type="button"
                      disabled={text.length + 1 + failure.message.length > 8000 && !!text}
                      onClick={() => {
                        setText(text ? [text, failure.message].join("\n") : failure.message);
                        setFailure(null);
                        setChoices([]);
                        input.current?.focus();
                      }}
                    >
                      {text ? "Дополнить текст" : "Вернуть текст"}
                    </button>
                  </div>
                </LunaLine>
              </div>
            )}
            {!sending && pending && review && last && (
              <div className="ae-assist-review">
                {stale ? (
                  <p role="status">Схема или контекст изменились. Предложение устарело.</p>
                ) : (
                  <>
                    <Preview proposal={review} base={pending.base} cards={cards} />
                    {awaitingRecipients.length > 0 && (
                      <div className="ae-assist-recipient">
                        <small>
                          {awaitingRecipients.length > 1
                            ? "Перед включением выберите получателей в настройках блоков."
                            : "Получателя можно выбрать сейчас или в настройках блока."}
                        </small>
                        {awaitingRecipients.length === 1 && awaitingRecipients[0] && (
                          <ChatPicker
                            node={awaitingRecipients[0]}
                            store={store}
                            change={(next) => {
                              const proposal = structuredClone(review);
                              proposal.content.graph.nodes = proposal.content.graph.nodes.map(
                                (n) => (n.nodeId === next.nodeId ? next : n),
                              );
                              update({ ...thread, pending: { ...pending, proposal } });
                            }}
                          />
                        )}
                      </div>
                    )}
                  </>
                )}
                <div className="ae-assist-actions">
                  {stale ? (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy || conflict || last.scope !== scope}
                      onClick={() => void send(last.message, true)}
                    >
                      Пересобрать
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={busy}
                      onClick={() => decide(true)}
                    >
                      {empty ? "Добавить на холст" : "Применить"}
                    </button>
                  )}
                  <button type="button" onClick={() => decide(false)}>
                    Отклонить
                  </button>
                </div>
              </div>
            )}
            {!sending && current && (
              <div className="ae-assist-actions">
                {awaitingRecipients.length > 0 && (
                  <small>
                    {awaitingRecipients.length === 1
                      ? "Перед включением выберите получателя в настройках блока."
                      : "Перед включением выберите получателей в настройках блоков."}
                  </small>
                )}
                <button
                  type="button"
                  className="btn"
                  aria-label="Проверить черновик"
                  disabled={busy || conflict}
                  onClick={check}
                >
                  <Glyph name="play" size={16} />
                  Проверить
                </button>
                {undo && (
                  <button
                    type="button"
                    aria-label="Отменить изменения Луны"
                    onClick={() => {
                      undo();
                      input.current?.focus();
                    }}
                  >
                    Отменить
                  </button>
                )}
              </div>
            )}
            {!sending && staleQuestion && (
              <div className="ae-assist-actions">
                <small role="status">Вопрос устарел. Схема или контекст изменились.</small>
                <button type="button" className="btn" onClick={skip}>
                  Новый запрос
                </button>
              </div>
            )}
            {conflict && <small role="status">Загрузите версию сервера, чтобы продолжить.</small>}
          </div>
        </div>
        {node && (
          <label className="ae-assist-context">
            <span title={title(node, cards)}>{title(node, cards)}</span>
            <select
              aria-label="Контекст"
              value={whole ? "all" : "step"}
              disabled={!!sending}
              onChange={(e) => {
                setWhole(e.currentTarget.value === "all");
                setFailure(null);
                setChoices([]);
              }}
            >
              <option value="step">Выбранный шаг</option>
              <option value="all">Вся схема</option>
            </select>
          </label>
        )}
        {path.length > 0 && (
          <small className="ae-assist-context">
            Луна видит всю схему без выделения вложенного шага.
          </small>
        )}
        <AssistantComposer
          draft={draft}
          input={input}
          cards={cards}
          scope={scope}
          text={text}
          setText={setText}
          choices={choices}
          setChoices={setChoices}
          question={sending || staleQuestion ? undefined : question}
          sending={!!sending}
          conflict={editing || !!conflict}
          connectionLost={connectionLost}
          staleQuestion={staleQuestion}
          send={send}
          stop={stop}
          skip={skip}
          openTools={() => setLocalTools(true)}
        />
      </div>
    </aside>
  );
}
