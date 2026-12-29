/** @jsxImportSource react */
// Лента задачи: реплики, свёрнутые шаги инструментов, карточки подтверждения и «думает».
// Прокрутка вниз за новым текстом — только если пользователь и так был внизу.
import type { ApprovalRequest, TurnAuthor } from "@luna/protocol";
import type { Item } from "@luna/react";
import { Fragment, type ReactNode, useCallback, useContext, useLayoutEffect, useRef } from "react";
import { CanvasLinks, linkedCanvases } from "../canvas/CanvasLinks.tsx";
import { useCanvas } from "../canvas/context.ts";
import type { DecisionKind } from "../state/session.ts";
import { AgentCard, Agents } from "./Agents.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { Bubble, type ErrorHint } from "./Bubble.tsx";
import { type DocumentActions, useDocuments } from "./Documents.tsx";
import { authorGroups, FeedTurn, groupItems, ReplyFrame, type Row, WorkLine } from "./FeedTurn.tsx";
import { prepareReply } from "./Markdown.tsx";
import { QuestionHistory } from "./QuestionCard.tsx";
import type { SourceLinks } from "./SourceLink.tsx";
import { ToolSummary } from "./ToolSummary.tsx";
import { TurnTrail } from "./TurnTrail.tsx";

export { groupItems };

/** Насколько близко к низу (px) считается «внизу». */
const BOTTOM_SLACK = 32;

/** Пользователь у нижнего края прокрутки. */
export function atBottom(el: { scrollHeight: number; scrollTop: number; clientHeight: number }) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK;
}

export interface FeedProps {
  scheduleCards?: ((turnId: string) => ReactNode) | undefined;
  sessionId?: string;
  documents?: DocumentActions | undefined;
  items: readonly Item[];
  approvals: readonly ApprovalRequest[];
  showAllSteps?: boolean | undefined;
  /** Включает очередь и интервалы без событий между шагами. */
  busy?: boolean | undefined;
  thinking: boolean;
  activeAuthor?: TurnAuthor | undefined;
  /** Кнопки решений недоступны (нет связи). */
  offline: boolean;
  /** Действия ещё недоступны (снимок прежнего клиента, история не загружена). */
  locked?: boolean;
  readOnly: boolean;
  /** Решения, уже отправленные и ещё не снятые сервером. */
  pending: ReadonlySet<string>;
  onDecide: (callId: string, kind: DecisionKind) => void;
  onLink: (url: string) => void;
  /** Строка над низом ленты (например, «ссылка скопирована»). */
  status?: string | null;
  /** Подсказка под ошибкой хода. */
  errorHint?: ErrorHint | undefined;
  /** Есть ли файл в папке задачи (карточка записи: «создать» или «перезаписать»). */
  fileExists?: ((path: string) => Promise<boolean | null>) | undefined;
}

export function Feed({
  scheduleCards,
  sessionId,
  items,
  documents,
  approvals,
  showAllSteps = false,
  busy = false,
  thinking,
  activeAuthor,
  offline,
  locked = false,
  readOnly,
  pending,
  onDecide,
  onLink,
  status = null,
  errorHint,
  fileExists,
}: FeedProps): ReactNode {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const prepare = useCallback(
    (text: string, links: SourceLinks) => prepareReply(text, onLink, links),
    [onLink],
  );
  const last = items.at(-1);
  const working =
    thinking ||
    (last?.kind === "assistant" && !last.done) ||
    (last?.kind === "tool" && last.status === "running");
  const question = approvals.find((request) => request.name === "ask_user");
  const asking =
    question &&
    items.findLast(
      (item) =>
        item.kind === "tool" &&
        item.name === "ask_user" &&
        item.status === "running" &&
        item.callId === question.call_id,
    );
  const active = busy || working || approvals.length > 0;
  const replies = useDocuments(items, documents, prepare, working);
  const rows = groupItems(items);
  const groups = authorGroups(rows);
  const context = useCanvas();
  const canvas = sessionId === undefined || context?.sessionId === sessionId ? context : null;
  const activity = useContext(Agents);
  const runs = activity?.data?.runs;
  const cards = new Map(runs?.map((run) => [run.id, run]));

  // При переносе строк из-за изменения ширины остаёмся у последней реплики,
  // если пользователь не прокрутил ленту вверх.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);

  // новый текст, шаг или карточка: держимся низа, только если пользователь там и был
  // biome-ignore lint/correctness/useExhaustiveDependencies: зависимости — триггеры прокрутки
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el !== null && stick.current) el.scrollTop = el.scrollHeight;
  }, [items, approvals, thinking, runs]);

  // Раскрытие может отодвинуть низ далеко за экран. Оставляем кнопку под указателем.
  const afterToggle = useCallback((moving: boolean) => {
    if (scroller.current) stick.current = !moving && atBottom(scroller.current);
  }, []);

  const questionCard = question && (
    <ApprovalCard
      key={`${sessionId ?? ""}:${question.call_id}`}
      request={question}
      readOnly={readOnly}
      disabled={offline || locked || pending.has(question.call_id)}
      autoFocus
      hint={
        offline
          ? "Нет связи с Luna. Ответить можно после переподключения."
          : locked
            ? "Восстанавливаю связь…"
            : pending.has(question.call_id)
              ? "Отправляю…"
              : null
      }
      onDecide={onDecide}
    />
  );

  function renderRow(row: Row, step: number | "folded" | undefined, answerId?: string) {
    const tool = row.kind === "tools" ? row.items[0] : undefined;
    if (tool?.name === "ask_user") {
      if (tool === asking) return questionCard;
      if (tool.status === "running" && !tool.answers) return null;
      return <QuestionHistory key={tool.id} item={tool} />;
    }
    const folded = step === "folded";
    if (folded && row.kind === "item" && !replies.has(row.key)) return null;
    return row.kind === "tools" ? (
      <div
        key={row.key}
        className="feed__row feed__row--luna"
        data-work-step={
          typeof step === "number" && row.items.length > 1
            ? `${step}–${step + row.items.length - 1}`
            : step
        }
      >
        {row.items.map((item) => {
          // callId повторяется между ходами, а task может завершиться ещё до запуска.
          if ((item.name !== "task" && item.name !== "delegate") || item.runId === undefined)
            return null;
          const run = cards.get(item.runId);
          return run && <AgentCard key={run.id} run={run} locked={offline || readOnly || locked} />;
        })}
        {!folded && <ToolSummary items={row.items} />}
        {canvas && <CanvasLinks canvas={canvas} docs={linkedCanvases(row.items, canvas.docs)} />}
        {replies.get(row.items.at(-1)?.id ?? "")}
      </div>
    ) : (
      <div
        key={row.key}
        data-answer-id={answerId}
        data-user-id={row.item.kind === "user" ? row.item.id : undefined}
        data-work-step={step}
        className={`feed__row feed__row--${row.item.kind === "user" ? "user" : "luna"}`}
      >
        <Bubble item={row.item} onLink={onLink} errorHint={errorHint} last={row === rows.at(-1)}>
          {replies.get(row.key)}
        </Bubble>
      </div>
    );
  }

  return (
    <div
      ref={scroller}
      className="feed"
      onScroll={(event) => {
        stick.current = atBottom(event.currentTarget);
      }}
    >
      <div
        className="feed__thread"
        role="log"
        aria-label="Лента задачи"
        aria-busy={working && !question}
      >
        {groups.map((group) => {
          const tail = group === groups.at(-1);
          return (
            <Fragment key={`${sessionId ?? ""}:${group.rows[0].key}`}>
              <FeedTurn
                group={group}
                live={tail && active}
                thinking={tail && thinking && last?.kind !== "user"}
                awaitingApproval={tail && (question ? "question" : approvals.length > 0)}
                showAllSteps={showAllSteps}
                renderRow={renderRow}
                onToggle={afterToggle}
              />
              {group.trail?.turnId && (!tail || !active) && scheduleCards?.(group.trail.turnId)}
              {group.trail && (!tail || !active) && <TurnTrail user={group.trail} />}
            </Fragment>
          );
        })}
        {thinking && (!groups.length || last?.kind === "user") && (
          <ReplyFrame author={activeAuthor}>
            <WorkLine activity="Обдумываю запрос" />
          </ReplyFrame>
        )}
        {question && !asking && <ReplyFrame author={activeAuthor}>{questionCard}</ReplyFrame>}
        {approvals.map(
          (request, index) =>
            request.name !== "ask_user" && (
              <div key={request.call_id} className="feed__row feed__row--wide">
                <ApprovalCard
                  request={request}
                  readOnly={readOnly}
                  disabled={offline || locked || pending.has(request.call_id)}
                  autoFocus={!question && index === 0}
                  hint={offline ? "Нет связи с Luna — решить можно после переподключения." : null}
                  fileExists={fileExists}
                  onDecide={onDecide}
                />
              </div>
            ),
        )}
      </div>
      {status !== null && (
        <p className="feed__status" role="status">
          {status}
        </p>
      )}
    </div>
  );
}
