/** @jsxImportSource react */
// Лента задачи: реплики, свёрнутые шаги инструментов, карточки подтверждения и «думает».
// Прокрутка вниз за новым текстом — только если пользователь и так был внизу.
import type { ApprovalRequest, TurnAuthor } from "@luna/protocol";
import type { Item } from "@luna/react";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
} from "react";
import { CanvasLinks, linkedCanvases } from "../canvas/CanvasLinks.tsx";
import { useCanvas } from "../canvas/context.ts";
import type { DecisionKind } from "../state/session.ts";
import { AgentCard, Agents } from "./Agents.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { Bubble, type ErrorHint } from "./Bubble.tsx";
import { type DocumentActions, useDocuments } from "./Documents.tsx";
import { prepareReply } from "./Markdown.tsx";
import { ProfileAvatar, profileTone } from "./ProfileAvatar.tsx";
import { type ToolItem, ToolSummary } from "./ToolSummary.tsx";

/** Насколько близко к низу (px) считается «внизу». */
const BOTTOM_SLACK = 32;

type Row =
  | { kind: "item"; key: string; item: Exclude<Item, { kind: "tool" }> }
  | { kind: "tools"; key: string; items: ToolItem[] };

/** Подряд идущие шаги инструментов — одна строка-сводка. */
export function groupItems(items: readonly Item[]): Row[] {
  const rows: Row[] = [];
  for (const item of items) {
    if (item.kind === "tool") {
      const last = rows.at(-1);
      if (last?.kind === "tools") last.items.push(item);
      else rows.push({ kind: "tools", key: item.id, items: [item] });
    } else {
      rows.push({ kind: "item", key: item.id, item });
    }
  }
  return rows;
}

/** Шаги принадлежат той же реплике. События, смена автора и запрос пользователя прерывают группу. */
function authorGroups(rows: Row[]) {
  const groups: { author: TurnAuthor | undefined; rows: [Row, ...Row[]] }[] = [];
  for (const row of rows) {
    const previous = groups.at(-1);
    const item = row.kind === "item" ? row.item : null;
    if (item?.kind === "assistant" && !item.text.trim()) continue;
    const author = item?.kind === "assistant" ? item.author : undefined;
    const last = previous?.author;
    if (
      previous &&
      last &&
      (!item ||
        (author &&
          author.ref.id === last.ref.id &&
          author.ref.scope === last.ref.scope &&
          author.avatar === last.avatar &&
          author.name === last.name))
    ) {
      previous.rows.push(row);
    } else groups.push({ author, rows: [row] });
  }
  return groups;
}

/** Пользователь у нижнего края прокрутки. */
export function atBottom(el: { scrollHeight: number; scrollTop: number; clientHeight: number }) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK;
}

function Thinking({ thought }: { thought: string }) {
  return (
    <div className="feed__row feed__row--luna">
      <div className="thinking" role="status" aria-label="Luna думает">
        <span className="thinking__dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        {thought !== "" && <span className="thinking__text">{thought}</span>}
      </div>
    </div>
  );
}

export interface FeedProps {
  sessionId?: string;
  documents?: DocumentActions | undefined;
  items: readonly Item[];
  approvals: readonly ApprovalRequest[];
  thinking: boolean;
  thought: string;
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
  sessionId,
  items,
  documents,
  approvals,
  thinking,
  thought,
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
  const prepare = useCallback((text: string) => prepareReply(text, onLink), [onLink]);
  const last = items.at(-1);
  const replies = useDocuments(
    items,
    documents,
    prepare,
    thinking ||
      (last?.kind === "assistant" && !last.done) ||
      (last?.kind === "tool" && last.status === "running"),
  );
  const rows = groupItems(items);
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

  function renderRow(row: Row) {
    return row.kind === "tools" ? (
      <div key={row.key} className="feed__row feed__row--luna">
        {row.items.map((item) => {
          // callId повторяется между ходами, а task может завершиться ещё до запуска.
          if ((item.name !== "task" && item.name !== "delegate") || item.runId === undefined)
            return null;
          const run = cards.get(item.runId);
          return run && <AgentCard key={run.id} run={run} locked={offline || readOnly || locked} />;
        })}
        <ToolSummary items={row.items} />
        {canvas && <CanvasLinks canvas={canvas} docs={linkedCanvases(row.items, canvas.docs)} />}
        {replies.get(row.items.at(-1)?.id ?? "")}
      </div>
    ) : (
      <div
        key={row.key}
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
      <div className="feed__thread" role="log" aria-label="Лента задачи" aria-busy={thinking}>
        {authorGroups(rows).map((group) => {
          if (!group.author) return renderRow(group.rows[0]);
          const { ref, name, avatar } = group.author;
          return (
            <div
              className="feed__reply"
              key={group.rows[0].key}
              style={{ "--author-tone": profileTone(ref, avatar) } as CSSProperties}
            >
              <div className="feed__margin">
                <ProfileAvatar profile={ref} avatar={avatar} size={40} />
              </div>
              <div className="feed__messages">
                <div className="msg__author">
                  <bdi>{name}</bdi>
                </div>
                {group.rows.map(renderRow)}
              </div>
            </div>
          );
        })}
        {approvals.map((request, index) => (
          <div key={request.call_id} className="feed__row feed__row--wide">
            <ApprovalCard
              request={request}
              readOnly={readOnly}
              disabled={offline || locked || pending.has(request.call_id)}
              autoFocus={index === 0}
              hint={offline ? "Нет связи с Luna — решить можно после переподключения." : null}
              fileExists={fileExists}
              onDecide={onDecide}
            />
          </div>
        ))}
        {thinking && <Thinking thought={thought} />}
      </div>
      {status !== null && (
        <p className="feed__status" role="status">
          {status}
        </p>
      )}
    </div>
  );
}
