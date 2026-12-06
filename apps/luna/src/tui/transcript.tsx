/**
 * Лента чата по `SessionView.items` (перенос `_LiveReply` и `render_history` из
 * `PY/luna/tui/chat.py`): сообщения, строки инструментов, уведомления и индикатор работы.
 *
 * Прокрутка прилипает к низу (Review Focus 2): пока пользователь не прокрутил вверх, лента
 * следует за новым текстом; прокрутка вверх отлипает, новый ход (новое сообщение пользователя
 * или начало работы) снова опускает ленту вниз и прилипает.
 *
 * Длительность инструмента: в `Item` нет времени, поэтому лента сама запоминает по `callId`,
 * когда впервые увидела вызов бегущим и когда — завершённым. У истории (вызов сразу завершён)
 * длительности нет, как в Python.
 */

import { assertNever } from "@luna/protocol";
import type { Item, SessionView } from "@luna/react";
import type { ScrollBoxRenderable } from "@opentui/core";
import { type ReactNode, useEffect, useRef } from "react";
import { VERSION } from "../version.ts";
import { LunaBanner } from "./banner.tsx";
import {
  LunaMessage,
  NoticeRow,
  SystemMessage,
  ThinkingRow,
  ThoughtLine,
  UserMessage,
} from "./messages.tsx";
import { ToolRow } from "./tool-row.tsx";

/** Моменты, когда лента увидела вызов бегущим и завершённым, мс. */
interface ToolTimes {
  startedAt: number;
  finishedAt?: number;
}

/** Монотонные часы по умолчанию, мс. */
const monotonicMs = () => performance.now();

/**
 * Показывать ли «Luna думает»: ход идёт, а текста ответа после последнего сообщения
 * пользователя ещё нет (Python убирает глиф при первом тексте и до конца хода не возвращает).
 */
export function isThinking(view: SessionView): boolean {
  if (!view.busy) return false;
  let lastUser = -1;
  view.items.forEach((item, i) => {
    if (item.kind === "user") lastUser = i;
  });
  return !view.items
    .slice(lastUser + 1)
    .some((item) => item.kind === "assistant" && item.text !== "");
}

/** Один элемент ленты. */
function ItemView(props: { item: Item; first: boolean; times: ToolTimes | undefined }): ReactNode {
  const { item } = props;
  switch (item.kind) {
    case "user":
      return <UserMessage text={item.text} first={props.first} />;
    case "assistant":
      return item.text === "" ? null : <LunaMessage text={item.text} streaming={!item.done} />;
    case "system":
      return <SystemMessage text={item.text} />;
    case "notice":
      return <NoticeRow level={item.level} text={item.text} />;
    case "tool": {
      const t = props.times;
      return (
        <ToolRow
          item={item}
          {...(t !== undefined ? { startedAt: t.startedAt } : {})}
          {...(t?.finishedAt !== undefined ? { finishedAt: t.finishedAt } : {})}
        />
      );
    }
    default:
      return assertNever(item, "transcript item");
  }
}

/**
 * Лента сессии. `banner` — луна и вордмарк первым элементом (один раз на открытую сессию);
 * `now` — часы для длительности инструментов (мс), подменяются в тестах.
 */
export function Transcript(props: {
  view: SessionView;
  banner?: boolean;
  now?: () => number;
}): ReactNode {
  const { view } = props;
  const now = props.now ?? monotonicMs;
  const scroll = useRef<ScrollBoxRenderable>(null);

  // время живых вызовов: запоминается при первом взгляде на бегущий и на завершённый вызов
  const times = useRef(new Map<string, ToolTimes>());
  for (const item of view.items) {
    if (item.kind !== "tool") continue;
    const known = times.current.get(item.callId);
    if (item.status === "running") {
      if (known === undefined) times.current.set(item.callId, { startedAt: now() });
    } else if (known !== undefined && known.finishedAt === undefined) {
      known.finishedAt = now();
    }
  }

  // новый ход — снова вниз и прилипнуть
  const userCount = view.items.reduce((n, item) => n + (item.kind === "user" ? 1 : 0), 0);
  const turn = useRef({ userCount, busy: view.busy });
  useEffect(() => {
    const prev = turn.current;
    turn.current = { userCount, busy: view.busy };
    if (userCount > prev.userCount || (view.busy && !prev.busy)) {
      const box = scroll.current;
      if (box !== null) box.scrollTo(Number.POSITIVE_INFINITY);
    }
  }, [userCount, view.busy]);

  const thinking = isThinking(view);
  const thought = view.thought.trim();
  return (
    <scrollbox ref={scroll} flexGrow={1} stickyScroll stickyStart="bottom">
      {props.banner ? <LunaBanner version={VERSION} /> : null}
      {view.items.map((item, i) => (
        <ItemView
          key={item.id}
          item={item}
          first={i === 0}
          times={item.kind === "tool" ? times.current.get(item.callId) : undefined}
        />
      ))}
      {thinking ? <ThinkingRow withThought={thought !== ""} /> : null}
      {thought !== "" ? <ThoughtLine text={thought} /> : null}
    </scrollbox>
  );
}
