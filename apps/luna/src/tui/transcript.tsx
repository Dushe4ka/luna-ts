/**
 * Лента чата по `SessionView.items` (перенос `_LiveReply` и `render_history` из
 * `PY/luna/tui/chat.py`): сообщения, строки инструментов, уведомления и индикатор работы.
 *
 * Прокрутка прилипает к низу (Review Focus 2): пока пользователь не прокрутил вверх, лента
 * следует за новым текстом; прокрутка вверх отлипает, новый ход (новое сообщение пользователя
 * или начало работы) снова опускает ленту вниз и прилипает.
 *
 * Длительность инструмента берётся из `startedAt`/`finishedAt` элемента (их ставит
 * `SessionStore`); у истории их нет, как в Python.
 *
 * Пустая лента после `/clear` — тусклая строка {@link CLEARED_EMPTY} (решение пользователя
 * 2026-12-07, в Python лента просто пустая); баннер после `/clear` не возвращается.
 */

import { assertNever } from "@luna/protocol";
import { type Item, type SessionStore, type SessionView, useLunaSession } from "@luna/react";
import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { createContext, memo, type ReactNode, useContext, useEffect, useRef } from "react";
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
import { QuietScrollbox } from "./scroll.tsx";
import { useTheme } from "./theme.ts";
import { ToolRow } from "./tool-row.tsx";

/** Пустая лента после `/clear`. */
export const CLEARED_EMPTY = "Лента очищена — напишите задачу";

/**
 * Пробник отрисовки элементов ленты (только для тестов): вызывается с `id` элемента при каждом
 * рендере `ItemView`. Так тест проверяет, что дельта стриминга не перерисовывает готовые блоки.
 */
export const ItemRenderProbe = createContext<((id: string) => void) | null>(null);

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

/**
 * Один элемент ленты под `memo`: элементы снимка неизменяемы (хранилище заменяет только
 * изменившийся), поэтому дельта стриминга перерисовывает лишь растущий блок ответа.
 */
const ItemView = memo(function ItemView(props: { item: Item; first: boolean }): ReactNode {
  const { item } = props;
  useContext(ItemRenderProbe)?.(item.id);
  switch (item.kind) {
    case "user":
      return <UserMessage text={item.text} first={props.first} />;
    case "assistant":
      return item.text === "" ? null : <LunaMessage text={item.text} streaming={!item.done} />;
    case "system":
      return <SystemMessage text={item.text} />;
    case "notice":
      return <NoticeRow level={item.level} text={item.text} />;
    case "tool":
      return <ToolRow item={item} />;
    default:
      return assertNever(item, "transcript item");
  }
});

/**
 * Лента сессии, подписанная на снимок хранилища: только она перерисовывается на каждую дельту
 * стриминга, а не всё приложение.
 */
export function SessionTranscript(props: {
  store: SessionStore;
  banner?: boolean;
  cleared?: boolean;
}): ReactNode {
  const view = useLunaSession(props.store);
  return <Transcript view={view} banner={props.banner ?? false} cleared={props.cleared ?? false} />;
}

/**
 * Лента сессии. `banner` — луна и вордмарк первым элементом (один раз на открытую сессию);
 * `cleared` — лента очищена `/clear`: пока она пуста, видна подсказка {@link CLEARED_EMPTY}.
 */
export function Transcript(props: {
  view: SessionView;
  banner?: boolean;
  cleared?: boolean;
}): ReactNode {
  const { view } = props;
  const { color } = useTheme();
  const scroll = useRef<ScrollBoxRenderable>(null);
  useKeyboard((key) => {
    const box = scroll.current;
    if (!box || key.ctrl || key.meta || (key.name !== "pageup" && key.name !== "pagedown")) return;
    key.preventDefault();
    const page = Math.max(1, box.viewport.height - 1);
    box.scrollBy(key.name === "pageup" ? -page : page);
  });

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
    <QuietScrollbox
      scrollRef={scroll}
      frame={{ flexGrow: 1 }}
      background="bg"
      stickyScroll
      stickyStart="bottom"
    >
      {props.banner ? <LunaBanner version={VERSION} /> : null}
      {props.cleared && view.items.length === 0 && !view.busy ? (
        <box marginLeft={3} marginRight={1} marginTop={1} flexShrink={0}>
          <text fg={color.muted}>{CLEARED_EMPTY}</text>
        </box>
      ) : null}
      {view.items.map((item, i) => (
        <ItemView key={item.id} item={item} first={i === 0} />
      ))}
      {thinking ? <ThinkingRow withThought={thought !== ""} /> : null}
      {thought !== "" ? <ThoughtLine text={thought} /> : null}
    </QuietScrollbox>
  );
}
