/** @jsxImportSource react */
import type { TurnAuthor } from "@luna/protocol";
import type { Item } from "@luna/react";
import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { cancellationText } from "../lib/model-error.ts";
import { Icon } from "./Icon.tsx";
import { ProfileAvatar, profileTone } from "./ProfileAvatar.tsx";
import { plural, type ToolItem } from "./ToolSummary.tsx";
import "./feed-turn.css";

export type Row =
  | { kind: "item"; key: string; item: Exclude<Item, { kind: "tool" }> }
  | { kind: "tools"; key: string; items: ToolItem[] };

interface Group {
  author: TurnAuthor | undefined;
  trail?: Extract<Item, { kind: "user" }>;
  rows: [Row, ...Row[]];
}

function sameAuthor(a: TurnAuthor | undefined, b: TurnAuthor | undefined) {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.ref.id === b.ref.id &&
      a.ref.scope === b.ref.scope &&
      a.name === b.name &&
      a.avatar === b.avatar)
  );
}

/** Вызовы в работе не смешиваем с предыдущими завершёнными шагами. */
export function groupItems(items: readonly Item[]): Row[] {
  const rows: Row[] = [];
  for (const item of items) {
    if (item.kind === "assistant" && !item.text.trim()) continue;
    if (item.kind !== "tool") {
      rows.push({ kind: "item", key: item.id, item });
      continue;
    }
    const last = rows.at(-1);
    const first = last?.kind === "tools" ? last.items[0] : undefined;
    if (
      item.name !== "ask_user" &&
      first?.name !== "ask_user" &&
      !item.scheduledStart &&
      last?.kind === "tools" &&
      first &&
      sameAuthor(first.author, item.author) &&
      (first.status === "running") === (item.status === "running")
    ) {
      last.items.push(item);
    } else rows.push({ kind: "tools", key: item.id, items: [item] });
  }
  return rows;
}

export function authorGroups(rows: Row[]): Group[] {
  const groups: Group[] = [];
  let reply: Group | undefined;
  let user: Group["trail"];
  function finish() {
    const last = groups.at(-1);
    if (user && last) last.trail = user;
  }
  for (const row of rows) {
    const item = row.kind === "item" ? row.item : undefined;
    // Поручение по таймеру начинает отдельный ответ, иначе предыдущая
    // реплика скрывается внутри «Хода работы» следующего запуска.
    const scheduled =
      row.kind === "tools"
        ? row.items[0]?.scheduledStart
        : item?.kind === "assistant" && item.scheduledStart;
    if (scheduled) {
      finish();
      user = undefined;
      reply = undefined;
    }
    if (item?.kind === "user") {
      finish();
      user = item;
    }
    if (item?.kind === "user" || item?.kind === "system") {
      groups.push({ author: undefined, rows: [row] });
      reply = undefined;
      continue;
    }
    const author =
      row.kind === "tools"
        ? row.items[0]?.author
        : item?.kind === "assistant"
          ? item.author
          : undefined;
    // В старой истории у первых инструментов и уведомлений может не быть автора.
    if (
      reply &&
      author &&
      !reply.author &&
      !reply.rows.some((r) => r.kind === "item" && r.item.kind === "assistant")
    ) {
      reply.author = author;
    }
    if (reply && (sameAuthor(author, reply.author) || (!author && item?.kind !== "assistant"))) {
      reply.rows.push(row);
    } else {
      reply = { author, rows: [row] };
      groups.push(reply);
    }
  }
  finish();
  return groups;
}

/** Комментарий перед инструментом уходит в шаги. Привязанный источник оставляет
 * текст рядом со ссылкой и в потоке, и при повторном открытии истории. */
function workSteps(rows: Row[], live: boolean) {
  const last = rows.findLast((row) => row.kind === "tools" || row.item.kind === "assistant");
  if (!last || (!live && last.kind === "tools")) return;
  const steps = new Map<Row, number>();
  let afterAnswer = false;
  let count = 0;
  for (const [index, row] of rows.entries()) {
    if (row.kind === "tools") {
      if (row.items.some((tool) => tool.status === "failed" || tool.name === "ask_user")) continue;
    } else {
      if (row === last) {
        afterAnswer = true;
        continue;
      }
      const { item } = row;
      // Вводная фраза к вопросу нужна рядом с вариантами ответа.
      const next = rows[index + 1];
      if (
        item.kind === "assistant" &&
        (item.citations?.length || (next?.kind === "tools" && next.items[0]?.name === "ask_user"))
      )
        continue;
      if (item.kind === "notice") {
        if (item.level === "error" || cancellationText(item)) return;
        if (item.level === "warn" || afterAnswer) continue;
      }
    }
    steps.set(row, count + 1);
    count += row.kind === "tools" ? row.items.length : 1;
  }
  return count ? { steps, count } : undefined;
}

// Название действия не содержит аргументов команд или внутреннего текста модели.
function activityLabel(rows: Row[], thinking: boolean) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.kind !== "tools") continue;
    const tool = row.items.find((item) => item.status === "running");
    if (!tool) continue;
    switch (tool.name) {
      case "read_file":
      case "read_attachment":
        return "Читаю файл";
      case "search_documents":
        return "Ищу в документах";
      case "ls":
      case "glob":
        return "Ищу файлы";
      case "grep":
        return "Ищу в проекте";
      case "edit_file":
      case "write_file":
        return "Записываю изменения";
      case "delete":
        return "Удаляю файл";
      case "execute":
        return "Выполняю команду";
      case "canvas":
        return "Работаю с холстом";
      case "task":
      case "delegate":
        return "Жду ответ агента";
      case "write_todos":
        return "Обновляю план";
      default:
        return "Выполняю действие";
    }
  }
  if (thinking)
    return rows.some((r) => r.kind === "tools") ? "Сверяю результаты" : "Обдумываю запрос";
  return "Формулирую ответ";
}

/** Во время частых событий держим только текущую и уходящую подпись. */
function WorkLabel({ label }: { label: string }) {
  const [text, setText] = useState<{ current: string; previous?: string }>({ current: label });
  if (text.current !== label) setText({ current: label, previous: text.current });
  return (
    <span className="work-label">
      {text.previous && (
        <span
          aria-hidden="true"
          key={text.previous}
          onAnimationEnd={() => setText({ current: label })}
        >
          {text.previous}
        </span>
      )}
      <span key={label} data-new={text.previous ? "" : undefined}>
        {label}
      </span>
    </span>
  );
}

export function WorkLine({
  activity,
  count = 0,
  expanded = false,
  onToggle,
}: {
  activity?: string | undefined;
  count?: number;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  if (!activity && !count) return null;
  const label = activity ?? `Ход работы · ${count} ${plural(count, ["шаг", "шага", "шагов"])}`;
  const line = (
    <>
      <span className="work-mark" aria-hidden="true">
        {activity ? (
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          >
            <path d="M5.6 5.6A9 9 0 0 1 21 12M18.4 18.4A9 9 0 0 1 3 12M12 9l.8 2.2 2.2.8-2.2.8L12 15l-.8-2.2L9 12l2.2-.8Z" />
          </svg>
        ) : (
          <Icon name="check" size={16} />
        )}
      </span>
      <WorkLabel label={label} />
    </>
  );
  return count ? (
    <button
      type="button"
      className="disclosure work-steps"
      data-live={activity ? "" : undefined}
      title={expanded ? "Свернуть ход работы" : "Показать ход работы"}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      {line}
    </button>
  ) : (
    <div
      className="disclosure work-steps"
      data-live=""
      role="status"
      aria-label={activity === "Обдумываю запрос" ? "Luna думает" : activity}
    >
      {line}
    </div>
  );
}

/** Когда следующий вызов уточнил назначение текста, мягко сворачиваем
 * только видимый комментарий. Не монтируем скрытую историю ради анимации. */
function AnswerPart({
  live,
  folded,
  children,
}: {
  live: boolean;
  folded: boolean;
  children: ReactNode;
}) {
  const [phase, setPhase] = useState<"entering" | "shown" | "hidden">(
    folded ? "hidden" : live ? "entering" : "shown",
  );
  if (folded && phase === "hidden") return null;
  return (
    <div
      className="answer-part"
      data-enter={phase === "entering" && !folded ? "" : undefined}
      data-leave={folded ? "" : undefined}
      inert={folded}
      onAnimationEnd={(event) => {
        if (event.target !== event.currentTarget) return;
        if (!folded && event.animationName === "answer-reveal") setPhase("shown");
        if (folded && event.animationName === "answer-fold") setPhase("hidden");
      }}
    >
      <div>{children}</div>
    </div>
  );
}

export function FeedTurn({
  group,
  live,
  thinking,
  awaitingApproval,
  showAllSteps,
  renderRow,
  onToggle,
}: {
  group: Group;
  live: boolean;
  thinking: boolean;
  awaitingApproval: boolean | "question";
  showAllSteps: boolean;
  renderRow: (row: Row, step: number | "folded" | undefined, answerId?: string) => ReactNode;
  onToggle: (moving: boolean) => void;
}) {
  const { author, rows } = group;
  const work = workSteps(rows, live);
  // Короткий последний ответ и turn_done могут прийти в одном кадре.
  const [startedLive] = useState(live);
  const detailsRef = useRef<HTMLDivElement>(null);
  const [manual, setManual] = useState<{ mode: boolean; phase: "open" | "closing" | "closed" }>();
  if (manual && manual.mode !== showAllSteps) setManual(undefined);
  const expanded = manual ? manual.phase === "open" : showAllSteps;
  const showDetails = expanded || manual?.phase === "closing";
  useLayoutEffect(() => {
    if (!manual) return;
    // При повторном клике CSS разворачивает текущий переход. Завершение
    // предыдущего перехода уже не должно убирать открытый список.
    const motion = detailsRef.current?.getAnimations?.()[0];
    let active = true;
    const finish = () => {
      if (!active) return;
      active = false;
      if (manual.phase === "closing") setManual({ mode: manual.mode, phase: "closed" });
      else onToggle(false);
    };
    if (!motion) {
      finish();
      return;
    }
    onToggle(true);
    void motion.finished.then(finish, finish);
    return () => {
      if (active) onToggle(false);
      active = false;
    };
  }, [manual, onToggle]);

  const answer =
    group.trail && rows.findLast((row) => row.kind === "item" && row.item.kind === "assistant");
  const activity =
    live && awaitingApproval !== "question" && (thinking || work || answer)
      ? awaitingApproval
        ? "Жду подтверждения"
        : activityLabel(rows, thinking)
      : undefined;
  const content: ReactNode[] = [];
  const details: ReactNode[] = [];
  for (const row of rows) {
    const step = work?.steps.get(row);
    if (row.kind === "item" && row.item.kind === "assistant") {
      const folded = step !== undefined;
      content.push(
        <AnswerPart key={`part-${row.key}`} live={live || startedLive} folded={folded}>
          {renderRow(row, undefined, !folded && row === answer ? group.trail?.id : undefined)}
        </AnswerPart>,
      );
      if (!folded) continue;
    }
    const target = step && showDetails ? details : content;
    target.push(renderRow(row, step && !showDetails ? "folded" : step));
  }
  // Шаги живут в отдельном списке. Иначе при сворачивании React переставляет
  // узлы ответа вместе с ними, и браузер запускает появление текста заново.
  return (
    <ReplyFrame author={author}>
      {content}
      <WorkLine
        activity={activity}
        count={work?.count ?? 0}
        expanded={expanded}
        onToggle={() => setManual({ mode: showAllSteps, phase: expanded ? "closing" : "open" })}
      />
      {details.length > 0 && (
        <div ref={detailsRef} className="work-details" data-phase={manual?.phase} inert={!expanded}>
          <div className="work-details__clip">
            <div className="work-details__list">{details}</div>
          </div>
        </div>
      )}
    </ReplyFrame>
  );
}

export function ReplyFrame({
  author,
  children,
}: {
  author: TurnAuthor | undefined;
  children: ReactNode;
}) {
  if (!author) return <>{children}</>;
  const { ref, name, avatar } = author;
  return (
    <div
      className="feed__reply"
      style={{ "--author-tone": profileTone(ref, avatar) } as CSSProperties}
    >
      <div className="feed__margin">
        <ProfileAvatar profile={ref} avatar={avatar} size={40} />
      </div>
      <div className="feed__messages">
        <div className="msg__author">
          <bdi>{name}</bdi>
        </div>
        {children}
      </div>
    </div>
  );
}
