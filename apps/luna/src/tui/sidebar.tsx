/**
 * Левый сайдбар: сессии текущей папки по дням (перенос `PY/luna/tui/sidebar_sessions.py`; вид —
 * `#sessions-sidebar` и `SessionsSidebar *` в `PY/luna/tui/luna.tcss`).
 *
 * Сверху — `◐ <имя папки>` и короткий путь, затем строка «+ новая сессия», группы («СЕГОДНЯ»,
 * «ВЧЕРА», …) и строки сессий: метка бега, название с многоточием, время справа. Текущая
 * сессия — фон `element` и полоса `primary`. При фокусе Up/Down двигают курсор, Enter выбирает;
 * строка под курсором — фон `primary` и жирный текст (метка курсора не только цветом).
 * Пустой список — тусклая строка {@link NO_SESSIONS} (решение пользователя, в Python её нет).
 */
import { homedir } from "node:os";
import { basename, resolve, sep } from "node:path";
import { type SessionRow, type SessionsStore, useSessions } from "@luna/react";
import {
  type BorderCharacters,
  type BoxRenderable,
  type RGBA,
  type ScrollBoxRenderable,
  TextAttributes,
} from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { STRIPE_CHARS } from "./blocks.tsx";
import { usePanelProbe } from "./probe.ts";
import { QuietScrollbox } from "./scroll.tsx";
import { literal } from "./text.ts";
import { useTheme } from "./theme.ts";

/** Ширина сайдбара вместе с разделителем справа (`#sessions-sidebar { width: 30 }`). */
export const SIDEBAR_WIDTH = 30;

/** Рамка обычной строки: пустая ячейка слева на месте полосы текущей. */
const BLANK_CHARS: BorderCharacters = {
  ...STRIPE_CHARS,
  topLeft: " ",
  bottomLeft: " ",
  vertical: " ",
  leftT: " ",
};

/** Пустой список сессий (решение пользователя 2026-12-07, в Python строки нет). */
export const NO_SESSIONS = "Сессий пока нет";

/** Атрибуты текста строки: под курсором — жирный. */
const cursorAttrs = (cursor: boolean): number =>
  cursor ? TextAttributes.BOLD : TextAttributes.NONE;

/** Ширина строки пути под заголовком (Python `short_path(…, 28)`). */
const PATH_WIDTH = 28;

/** Ключ строки «+ новая сессия» в курсоре (id сессий — строки сервера, не пустые). */
const NEW_ROW = "";

/**
 * Домашняя папка → `~`, длинный путь обрезается слева с `…` до `width` символов (Python
 * `short_path`; длина — в кодовых точках, как `len` в Python).
 */
export function shortPath(path: string, width: number, home: string = homedir()): string {
  let out = path;
  if (out === home || out.startsWith(home + sep)) out = `~${out.slice(home.length)}`;
  const chars = [...out];
  return chars.length <= width ? out : `…${chars.slice(-(width - 1)).join("")}`;
}

/** Графемы строки (эмодзи и составные символы не режутся пополам). */
const graphemes = (text: string): string[] =>
  Array.from(new Intl.Segmenter().segment(text), (s) => s.segment);

/**
 * Обрезать текст до `width` ячеек терминала с `…` в конце (Textual `text-overflow: ellipsis`).
 * Встроенный `truncate` OpenTUI ставит `...` в середину — для названий сессий не годится.
 */
export function ellipsize(text: string, width: number): string {
  if (Bun.stringWidth(text) <= width) return text;
  if (width <= 0) return "";
  let out = "";
  let used = 0;
  for (const g of graphemes(text)) {
    const w = Bun.stringWidth(g);
    if (used + w > width - 1) break;
    out += g;
    used += w;
  }
  return `${out}…`;
}

/** Текст в одну строку на всю оставшуюся ширину, с `…` в конце, если не влез. */
function Ellipsized(props: { text: string; fg: RGBA; attributes: number }): ReactNode {
  const [width, setWidth] = useState<number | null>(null);
  const last = useRef<number | null>(null);
  return (
    <box
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      minWidth={0}
      height={1}
      overflow="hidden"
      onSizeChange={function (this: BoxRenderable) {
        if (last.current === this.width) return;
        last.current = this.width;
        setWidth(this.width);
      }}
    >
      <text fg={props.fg} attributes={props.attributes} wrapMode="none">
        {width === null ? props.text : ellipsize(props.text, width)}
      </text>
    </box>
  );
}

/** Метка бегущей сессии: `●` — идёт с клиентом, `◌` — в фоне (Python `_marker`). */
function marker(row: SessionRow): "● " | "◌ " | null {
  if (!row.running) return null;
  return row.raw.background ? "◌ " : "● ";
}

/** id строки в `scrollbox` (для прокрутки к курсору). */
const rowId = (key: string): string => (key === NEW_ROW ? "sidebar-new" : `sidebar-s-${key}`);

/** Одна строка списка: название слева (обрезается), время справа. */
function Row(props: {
  id: string;
  mark?: ReactNode;
  title: string;
  titleColor: RGBA;
  time: string;
  current: boolean;
  cursor: boolean;
  onPick(): void;
}): ReactNode {
  const { color } = useTheme();
  const line = (
    <box flexDirection="row" height={1} width="100%">
      {props.mark}
      <Ellipsized text={props.title} fg={props.titleColor} attributes={cursorAttrs(props.cursor)} />
      <box flexShrink={0} paddingLeft={1} height={1}>
        <text
          fg={props.cursor ? color.on_primary : props.current ? color.text : color.muted}
          attributes={cursorAttrs(props.cursor)}
          wrapMode="none"
        >
          {props.time}
        </text>
      </box>
    </box>
  );
  // одно и то же дерево для текущей и обычной строки: при смене текущей сессии строки не
  // пересоздаются (иначе название заново меряет ширину). Рамка слева есть всегда: у текущей
  // это полоса `▌` (как `StripeBlock`) и отступ 1 после неё, у обычной — пустая ячейка вместо
  // отступа (`padding: 0 1` в Textual). Переключать саму рамку OpenTUI не умеет: `false`
  // после массива оставляет рамку со всех сторон.
  const background = props.cursor ? color.primary : props.current ? color.element : color.panel;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: терминальный `box`, не DOM — a11y-ролей нет
    <box
      id={props.id}
      flexShrink={0}
      height={1}
      border={["left"]}
      customBorderChars={props.current ? STRIPE_CHARS : BLANK_CHARS}
      borderColor={props.current ? color.primary : background}
      paddingLeft={props.current ? 1 : 0}
      paddingRight={1}
      backgroundColor={background}
      onMouseDown={props.onPick}
    >
      {line}
    </box>
  );
}

export interface SessionsSidebarProps {
  store: SessionsStore;
  workdir: string;
  currentId: string;
  /** Клавиши Up/Down/Enter и видимый курсор — только при фокусе. */
  focused: boolean;
  onSelect(id: string): void;
  onNew(): void;
}

/**
 * Сайдбар сессий папки `workdir`. При монтировании перечитывает список (`store.refresh`);
 * дальше обновления — дело приложения (после хода, по опросу `/agents`).
 */
export const SessionsSidebar = memo(function SessionsSidebar(
  props: SessionsSidebarProps,
): ReactNode {
  usePanelProbe("sidebar");
  const { color } = useTheme();
  const view = useSessions(props.store);
  const scroll = useRef<ScrollBoxRenderable>(null);
  // курсор в ref: несколько клавиш могут прийти до следующего рендера. Хранится ключ строки
  // (id сессии), а не номер: после `refresh` курсор остаётся на той же сессии. Номер — запасной,
  // если сессия из списка пропала.
  const cursor = useRef<{ key: string; index: number }>({ key: NEW_ROW, index: 0 });
  const [, setTick] = useState(0);

  const { store } = props;
  useEffect(() => {
    void store.refresh();
  }, [store]);

  // относительный `workdir` (CLI передаёт ".") — показываем настоящую папку
  const resolved = resolve(props.workdir);
  const name = basename(resolved) || resolved;

  /** Ключи строк под курсором: «+ новая сессия», затем сессии по порядку. */
  const keys: string[] = [NEW_ROW];
  for (const group of view.groups) for (const row of group.rows) keys.push(row.id);
  {
    const found = keys.indexOf(cursor.current.key);
    const index = found !== -1 ? found : Math.min(cursor.current.index, keys.length - 1);
    cursor.current = { key: keys[index] ?? NEW_ROW, index };
  }

  const pick = (key: string): void => {
    if (key === NEW_ROW) props.onNew();
    else props.onSelect(key);
  };

  const latest = useRef({ keys, pick, focused: props.focused });
  latest.current = { keys, pick, focused: props.focused };

  useKeyboard((key) => {
    const { keys: all, pick: choose, focused } = latest.current;
    if (!focused || key.ctrl || key.meta) return;
    if (key.name === "up" || key.name === "down") {
      const found = all.indexOf(cursor.current.key);
      const from = found !== -1 ? found : cursor.current.index;
      const index = Math.max(0, Math.min(all.length - 1, from + (key.name === "up" ? -1 : 1)));
      cursor.current = { key: all[index] ?? NEW_ROW, index };
      setTick((n) => n + 1);
    } else if (key.name === "return" || key.name === "kpenter") {
      choose(cursor.current.key);
    }
  });

  // к курсору прокручивается только при его движении или получении фокуса: эффект без
  // зависимостей возвращал бы список к курсору после каждой перерисовки (refresh, опрос) и
  // сбрасывал прокрутку колесом мыши
  const cursorKey = cursor.current.key;
  const focused = props.focused;
  useEffect(() => {
    if (focused) scroll.current?.scrollChildIntoView(rowId(cursorKey));
  }, [cursorKey, focused]);

  const at = (key: string): boolean => props.focused && cursorKey === key;

  return (
    <box
      width={SIDEBAR_WIDTH}
      flexShrink={0}
      flexDirection="column"
      backgroundColor={color.panel}
      border={["right"]}
      borderStyle="single"
      borderColor={color.border}
    >
      <box paddingLeft={1} paddingRight={1} height={1} overflow="hidden">
        <text fg={color.text} wrapMode="none">
          <strong>{literal(`◐ ${name}`)}</strong>
        </text>
      </box>
      {/* путь длиной 28 занимает всю ширину без правого отступа (в Textual он бы перенёсся) */}
      <box paddingLeft={1} paddingBottom={1} overflow="hidden">
        <text fg={color.muted} wrapMode="none">
          {literal(shortPath(resolved, PATH_WIDTH))}
        </text>
      </box>
      {/* тихая полоса, как у ленты (B3): тонкий `▐` цвета muted, без столбца `█` */}
      <QuietScrollbox scrollRef={scroll} frame={{ flexGrow: 1 }} background="panel">
        <Row
          id={rowId(NEW_ROW)}
          title="+ новая сессия"
          titleColor={at(NEW_ROW) ? color.on_primary : color.primary}
          time="^n"
          current={false}
          cursor={at(NEW_ROW)}
          onPick={() => pick(NEW_ROW)}
        />
        {view.groups.length === 0 && view.loaded && !view.loading && view.error === null ? (
          <box marginTop={1} paddingLeft={1} paddingRight={1} height={1} flexShrink={0}>
            <text fg={color.muted} wrapMode="none">
              {NO_SESSIONS}
            </text>
          </box>
        ) : null}
        {view.groups.map((group) => (
          <box key={group.label} flexDirection="column" flexShrink={0}>
            <box marginTop={1} paddingLeft={1} paddingRight={1} height={1}>
              <text fg={color.muted} wrapMode="none">
                {group.label.toUpperCase()}
              </text>
            </box>
            {group.rows.map((row) => {
              const mark = marker(row);
              const isCursor = at(row.id);
              const current = row.id === props.currentId;
              const titleColor = isCursor ? color.on_primary : color.text;
              return (
                <Row
                  key={row.id}
                  id={rowId(row.id)}
                  mark={
                    mark === null ? null : (
                      <text
                        fg={
                          isCursor
                            ? color.on_primary
                            : current
                              ? color.text // `.-current Label { color: $foreground }`
                              : mark === "● "
                                ? color.primary
                                : color.muted
                        }
                        attributes={cursorAttrs(isCursor)}
                        wrapMode="none"
                      >
                        {mark}
                      </text>
                    )
                  }
                  title={literal(row.title)}
                  titleColor={titleColor}
                  time={literal(row.time)}
                  current={current}
                  cursor={isCursor}
                  onPick={() => pick(row.id)}
                />
              );
            })}
          </box>
        ))}
      </QuietScrollbox>
    </box>
  );
});
