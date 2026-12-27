/**
 * Поле ввода чата и список slash-команд над ним (перенос `PY/luna/tui/chat.py`: `ChatInput`,
 * `ChatPane.on_input_changed` / `on_key` / `_accept_highlighted_command` /
 * `_allowed_while_busy` / `on_input_submitted`; вид — `#autocomplete` и `#chat-input` в
 * `PY/luna/tui/luna.tcss`).
 *
 * Поле — `<textarea>` (решение R4): `<input>` OpenTUI склеивает вставленные строки.
 * - Enter отправляет;
 * - Shift+Enter вставляет перевод строки там, где терминал его отличает (протокол клавиатуры
 *   kitty: `ESC [ 13 ; 2 u`). Без kitty терминал шлёт на Shift+Enter тот же `\r`, что и на Enter,
 *   — поэтому перевод строки всегда доступен и по Ctrl+J (`\n`, «linefeed»);
 * - вставленный путь к картинке внутри проекта становится `@путь ` (Python `_on_paste`).
 */
import { realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isFile, isWithinReal } from "@luna/core";
import type { CommandInfo, MessageQueue } from "@luna/protocol";
import { filterCommands } from "@luna/react";
import type { KeyEvent, PasteEvent, TextareaOptions, TextareaRenderable } from "@opentui/core";
import {
  memo,
  type ReactNode,
  type Ref,
  useCallback,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { taskCommand } from "../commands/management.ts";
import { StripeBlock } from "./blocks.tsx";
import { QueueHint } from "./modals/queue.tsx";
import { usePanelProbe } from "./probe.ts";
import { literal } from "./text.ts";
import { useTheme } from "./theme.ts";

/** Расширения файлов, путь к которым при вставке становится `@упоминанием` (картинка). */
const IMAGE_SUFFIXES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

/** Сколько строк списка команд видно сразу (Python: высота `min(n, 10)`). */
const MAX_ROWS = 10;

/** Высота поля ввода без рамки, строк: дальше текст прокручивается внутри поля. */
const MAX_INPUT_LINES = 8;

/**
 * Подсказка пустого поля (решение пользователя B7, отступление от Python, где было `> `):
 * приглушённым цветом, исчезает при вводе.
 */
export const INPUT_PLACEHOLDER = "Напишите задачу или / для команд";

/** Тексты отказов и предупреждений — дословно Python. */
export const BUSY_REFUSAL = "Дождитесь окончания ответа.";
export const CLEAR_REFUSAL = "Очистка недоступна во время ответа.";
export const IMAGE_OUTSIDE = "Картинка вне проекта — скопируйте её в папку проекта.";
export const IMAGE_SPACES = "Путь картинки с пробелами — переименуйте файл.";

/** Что делать со вставкой: обычный текст, `@упоминание` картинки или предупреждение. */
export type PasteAction =
  | { kind: "text" }
  | { kind: "mention"; text: string }
  | { kind: "warn"; text: string };

/**
 * `~` и `~/…` → домашняя папка; `~имя/…` — только для текущего пользователя (Python
 * `expanduser` читает базу пользователей; здесь её нет). Неизвестный пользователь — `null`:
 * вставка остаётся текстом, как при `RuntimeError` в Python.
 */
function expandUser(path: string): string | null {
  if (!path.startsWith("~")) return path;
  const slash = path.search(/[\\/]/);
  const name = slash === -1 ? path.slice(1) : path.slice(1, slash);
  const rest = slash === -1 ? "" : path.slice(slash);
  if (name === "") return homedir() + rest;
  let current: string | null = null;
  try {
    current = userInfo().username;
  } catch {
    current = null;
  }
  return name === current ? homedir() + rest : null;
}

/**
 * Разбор вставки по правилам Python `ChatInput._on_paste`:
 * - пробелы по краям и кавычки `'`/`"` снимаются, `\ ` → пробел (так терминал вставляет
 *   перетащенный файл);
 * - многострочный или пустой текст — обычная вставка;
 * - относительный путь — от папки проекта; файл должен существовать и быть картинкой;
 * - картинка вне проекта или с пробелом в пути — предупреждение, ничего не вставляется.
 */
export function imagePaste(text: string, workdir: string): PasteAction {
  const raw = text
    .trim()
    .replace(/^['"]+|['"]+$/g, "")
    .replaceAll("\\ ", " ");
  if (raw.includes("\n") || raw === "") return { kind: "text" };
  const expanded = expandUser(raw);
  if (expanded === null) return { kind: "text" };
  const path = isAbsolute(expanded) ? expanded : join(workdir, expanded);
  if (!IMAGE_SUFFIXES.has(extname(path).toLowerCase())) return { kind: "text" };
  if (!isFile(path)) return { kind: "text" };
  if (!isWithinReal(path, workdir)) return { kind: "warn", text: IMAGE_OUTSIDE };
  let rel: string;
  try {
    rel = relative(realpathSync(resolve(workdir)), realpathSync(path));
  } catch {
    return { kind: "text" };
  }
  const posix = rel.split(sep).join("/");
  // `@упоминание` заканчивается на пробеле — такой путь не прикрепить
  if (/\s/.test(posix)) return { kind: "warn", text: IMAGE_SPACES };
  return { kind: "mention", text: `@${posix} ` };
}

/** Имя команды строки: всё до первого пробела (Python `line.partition(" ")[0]`). */
function commandName(line: string): string {
  const space = line.indexOf(" ");
  return space === -1 ? line : line.slice(0, space);
}

/**
 * Можно ли отправить строку во время хода (Python `_allowed_while_busy`). `/access <уровень>`
 * уходит на сервер: понизить уровень посреди хода он разрешает, повышение отклонит сам.
 */
export function allowedWhileBusy(line: string, commands: readonly CommandInfo[]): boolean {
  const name = commandName(line);
  if (!line.startsWith("/") || name === "/queue" || taskCommand(name)) return true;
  if (name === "/help" || name === "/clear" || name === "/exit" || name === "/quit") return true;
  if (name === "/access" && line.slice(name.length).trim() !== "") return true;
  return commands.some((c) => c.name === name && c.kind === "read");
}

/** Дополнительные клавиши поля: перевод строки по Shift+Enter (kitty) и Ctrl+J. */
const KEY_BINDINGS: NonNullable<TextareaOptions["keyBindings"]> = [
  { name: "return", shift: true, action: "newline" },
  { name: "kpenter", shift: true, action: "newline" },
  { name: "j", ctrl: true, action: "newline" },
];

/** Управление полем снаружи (например, Ctrl+G приложения забирает текст в фон). */
export interface ChatInputHandle {
  /** Текущий текст поля. */
  text(): string;
  /** Заменить текст поля (пустая строка — очистить). */
  setText(text: string): void;
}

export interface ChatInputProps {
  workdir: string;
  commands: readonly CommandInfo[];
  /** Идёт ход: текст идёт в очередь, команды проверяет allowedWhileBusy. */
  busy: boolean;
  /** Ход может идти из очереди или другого окна без локального потока ответа. */
  running?: boolean;
  /** Ход из другого окна без индикатора в ленте или боковой панели. */
  showWorking?: boolean;
  queue?: MessageQueue | null;
  width?: number;
  focused: boolean;
  /** Режим плана: рамка поля цвета `accent` (Python `ChatPane.-plan #chat-input`). */
  planMode?: boolean;
  onSubmit(text: string, now?: boolean): void;
  onCancel(): void;
  /** Отказ или предупреждение для тоста (warning): текст Python дословно. */
  onRefused?(text: string): void;
  handleRef?: Ref<ChatInputHandle>;
}

/** Состояние списка команд; живёт в ref, потому что клавиши приходят между рендерами. */
interface Dropdown {
  /** Текст поля, по которому построен список. */
  value: string;
  matches: Array<{ name: string; help: string }>;
  open: boolean;
  index: number;
  /** Первая видимая строка окна из {@link MAX_ROWS}. */
  top: number;
}

/**
 * Поле ввода чата со списком slash-команд над ним.
 *
 * Список виден, только пока строка начинается с `/` и есть совпадения; первая строка
 * выделена. Up/Down — по списку, Tab/Enter — подставить выделенную команду (полностью набранная
 * команда по Enter сразу отправляется), Esc — закрыть список. Esc без списка во время хода —
 * `onCancel`.
 */
export const ChatInput = memo(function ChatInput(props: ChatInputProps): ReactNode {
  usePanelProbe("input");
  const { color } = useTheme();
  const area = useRef<TextareaRenderable>(null);
  const dropdown = useRef<Dropdown>({ value: "", matches: [], open: false, index: 0, top: 0 });
  const [, setTick] = useState(0);
  const rerender = useCallback(() => setTick((n) => n + 1), []);
  // свежие пропсы для обработчиков, вызванных между рендерами
  const latest = useRef(props);
  latest.current = props;

  /** Перестроить список, если текст поля изменился (Python `on_input_changed`). */
  const sync = useCallback((): void => {
    const value = area.current?.plainText ?? "";
    const dd = dropdown.current;
    if (value === dd.value) return;
    const matches = value.startsWith("/") ? filterCommands(value, latest.current.commands) : [];
    dropdown.current = { value, matches, open: matches.length > 0, index: 0, top: 0 };
    rerender();
  }, [rerender]);

  const close = useCallback((): void => {
    if (!dropdown.current.open) return;
    dropdown.current = { ...dropdown.current, open: false };
    rerender();
  }, [rerender]);

  const move = useCallback(
    (delta: number): void => {
      const dd = dropdown.current;
      const index = Math.max(0, Math.min(dd.matches.length - 1, dd.index + delta));
      let top = dd.top;
      if (index < top) top = index;
      if (index >= top + MAX_ROWS) top = index - MAX_ROWS + 1;
      dropdown.current = { ...dd, index, top };
      rerender();
    },
    [rerender],
  );

  const setText = useCallback(
    (text: string): void => {
      const el = area.current;
      if (el === null) return;
      el.setText(text);
      el.gotoBufferEnd();
      sync();
    },
    [sync],
  );

  useImperativeHandle(
    props.handleRef,
    () => ({ text: () => area.current?.plainText ?? "", setText }),
    [setText],
  );

  /**
   * Подставить выделенную команду (Python `_accept_highlighted_command`). `true` — подставлена,
   * Enter не отправляет; уже полностью набранная команда не подставляется, а отправляется.
   */
  const accept = (): boolean => {
    const dd = dropdown.current;
    if (!dd.open) return false;
    const name = dd.matches[dd.index]?.name;
    if (name === undefined) return false;
    if (dd.value.trim() === name) {
      close();
      return false;
    }
    setText(`${name} `);
    close();
    return true;
  };

  /** Отправить строку (Python `on_input_submitted`). */
  const submit = (now: boolean): void => {
    if (accept()) return;
    const content = area.current?.plainText ?? "";
    setText("");
    close();
    if (content.trim() === "") return;
    const { busy, commands, onRefused, onSubmit } = latest.current;
    const light = allowedWhileBusy(content, commands);
    if (busy && !light) {
      onRefused?.(BUSY_REFUSAL);
      return;
    }
    if (busy && commandName(content) === "/clear") {
      // очистка удалила бы живой блок ответа
      onRefused?.(CLEAR_REFUSAL);
      return;
    }
    if (now && !content.startsWith("/")) onSubmit(content, true);
    else onSubmit(content);
  };

  const onKeyDown = (key: KeyEvent): void => {
    sync();
    const open = dropdown.current.open;
    const plain = !key.ctrl && !key.meta && !key.shift;
    if (key.name === "escape" && !key.ctrl && !key.meta) {
      if (open) {
        close();
        key.preventDefault();
      } else if (latest.current.busy || latest.current.running) {
        latest.current.onCancel();
        key.preventDefault();
      }
      return;
    }
    if (open && plain && (key.name === "up" || key.name === "down")) {
      move(key.name === "up" ? -1 : 1);
      key.preventDefault();
      return;
    }
    if (open && plain && key.name === "tab") {
      accept();
      key.preventDefault();
      return;
    }
    if ((key.name === "return" || key.name === "kpenter") && !key.shift) {
      key.preventDefault();
      submit(!!key.ctrl);
    }
  };

  const onPaste = (event: PasteEvent): void => {
    const text = new TextDecoder().decode(event.bytes);
    const action = imagePaste(text, latest.current.workdir);
    switch (action.kind) {
      case "text":
        return;
      case "mention":
        event.preventDefault();
        area.current?.insertText(action.text);
        sync();
        return;
      case "warn":
        event.preventDefault();
        latest.current.onRefused?.(action.text);
        return;
    }
  };

  const dd = dropdown.current;
  const visible = dd.open ? dd.matches.slice(dd.top, dd.top + MAX_ROWS) : [];
  const borderColor = props.planMode ? color.accent : props.focused ? color.primary : color.border;

  return (
    <box flexDirection="column" flexShrink={0}>
      {props.queue || props.showWorking ? (
        <QueueHint
          queue={props.queue ?? null}
          busy={props.running ?? props.busy}
          showWorking={!!props.showWorking && !dd.value.trim()}
          width={props.width ?? 0}
          hasDraft={!dd.value.startsWith("/") && !!dd.value.trim()}
        />
      ) : null}
      {visible.length > 0 ? (
        <StripeBlock stripe="border">
          {visible.map((m, i) => {
            const highlighted = dd.top + i === dd.index;
            return (
              <box
                key={m.name}
                height={1}
                overflow="hidden"
                {...(highlighted ? { backgroundColor: color.element } : {})}
              >
                <text fg={color.text} wrapMode="none">
                  {literal(`${m.name}  ${m.help}`)}
                </text>
              </box>
            );
          })}
        </StripeBlock>
      ) : null}
      {/* `padding: 0 2` — как у Textual `Input` */}
      <box
        border
        borderStyle="rounded"
        borderColor={borderColor}
        flexShrink={0}
        paddingLeft={2}
        paddingRight={2}
      >
        <textarea
          ref={area}
          focused={props.focused}
          minHeight={1}
          maxHeight={MAX_INPUT_LINES}
          placeholder={INPUT_PLACEHOLDER}
          placeholderColor={color.muted}
          textColor={color.text}
          focusedTextColor={color.text}
          cursorColor={color.text}
          keyBindings={KEY_BINDINGS}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onContentChange={sync}
        />
      </box>
    </box>
  );
});
