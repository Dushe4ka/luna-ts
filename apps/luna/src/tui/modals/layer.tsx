/**
 * Слой модалок TUI (аналог Textual `ModalScreen` в `PY/luna/tui`): модалки рисуются поверх
 * всего экрана по центру, клавиши получает только верхняя модалка.
 *
 * Фон под модалками (решение пользователя 2026-12-07): сплошной цвет `bg` во весь экран, глифы
 * под ним не видны. Textual `ModalScreen { background: $background 60% }` просвечивал экран;
 * здесь подложка непрозрачная — в любой теме, в том числе ANSI и `default`.
 *
 * Маршрутизация клавиш (Review Focus 3). OpenTUI сначала вызывает глобальные обработчики
 * (`useKeyboard`) в порядке подписки, затем — фокусный элемент. Слой подписывается первым
 * (`prependListener`) и, пока открыта хотя бы одна модалка:
 * 1. отдаёт клавишу обработчику верхней модалки ({@link useModalKeys});
 * 2. останавливает событие (`stopPropagation`): ни глобальные обработчики приложения (Esc,
 *    сайдбар), ни поле ввода чата его не получают;
 * 3. если модалка клавишу не забрала (`preventDefault`), а фокус — на поле внутри слоя
 *    (поле правки команды, фильтр списка), передаёт клавишу этому полю.
 *
 * Передача вручную вызывает только `handleKeyPress`/`handlePaste` поля и **не** вызывает его
 * слушатели `onKeyDown`/`onPaste`: поля внутри модалок не должны на них полагаться — клавиши
 * модалка разбирает в {@link useModalKeys}.
 *
 * Исключение — Ctrl+C и Ctrl+Q: слой их не трогает (ни модалке, ни `stopPropagation`), событие
 * идёт дальше к обработчикам приложения и запуска (двойной Ctrl+C и Ctrl+Q — выход).
 *
 * Фокус: при открытии первой модалки фокус уходит с элемента под слоем (поле ввода чата), при
 * закрытии последней — возвращается на него.
 */
import type { BoxRenderable, KeyEvent, PasteEvent, Renderable } from "@opentui/core";
import { useKeyboard, usePaste, useRenderer } from "@opentui/react";
import {
  Children,
  createContext,
  isValidElement,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTheme } from "../theme.ts";

/** Обработчики клавиш одной модалки. */
export interface ModalKeys {
  /** Клавиша; забранную модалка помечает `key.preventDefault()`. */
  onKey(key: KeyEvent): void;
  /** Вставка (bracketed paste); забранную — `event.preventDefault()`. */
  onPaste?(event: PasteEvent): void;
}

/** Регистрация модалки в слое; возвращает отписку. */
type Register = (keys: { current: ModalKeys }) => () => void;

const LayerContext = createContext<Register | null>(null);

/** Лежит ли `node` внутри `root` (по цепочке родителей). */
function inside(node: Renderable | null, root: Renderable | null): boolean {
  for (let at: Renderable | null = node; at !== null; at = at.parent) {
    if (at === root) return true;
  }
  return false;
}

/**
 * Клавиши для модалки. Внутри {@link ModalLayer} их получает только верхняя (последняя
 * открытая) модалка; без слоя — обычная глобальная подписка (`useKeyboard`/`usePaste`).
 */
export function useModalKeys(onKey: ModalKeys["onKey"], onPaste?: ModalKeys["onPaste"]): void {
  const register = useContext(LayerContext);
  const latest = useRef<ModalKeys>({ onKey });
  latest.current = onPaste ? { onKey, onPaste } : { onKey };
  useEffect(() => {
    if (register === null) return;
    return register(latest);
  }, [register]);
  useKeyboard((key) => {
    if (register === null) latest.current.onKey(key);
  });
  usePaste((event) => {
    if (register === null) latest.current.onPaste?.(event);
  });
}

/**
 * Слой модалок: дети — открытые модалки (последний — верхний). Пустой слой ничего не рисует и
 * клавиши не перехватывает.
 */
export function ModalLayer(props: { children?: ReactNode }): ReactNode {
  const renderer = useRenderer();
  const theme = useTheme();
  const root = useRef<BoxRenderable>(null);
  const stack = useRef<Array<{ current: ModalKeys }>>([]);
  const [count, setCount] = useState(0);
  const modals = Children.toArray(props.children);
  const open = modals.length > 0;

  // Фокус до открытия запоминается при отрисовке: поле внутри модалки (`focused`) забирает
  // фокус уже при коммите, раньше эффектов.
  const saved = useRef<Renderable | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current && saved.current === null) {
    const focused = renderer.currentFocusedRenderable;
    if (focused !== null && !inside(focused, root.current)) saved.current = focused;
  }

  const [register] = useState<Register>(() => (keys: { current: ModalKeys }) => {
    stack.current.push(keys);
    setCount(stack.current.length);
    return () => {
      stack.current = stack.current.filter((k) => k !== keys);
      setCount(stack.current.length);
    };
  });

  useLayoutEffect(() => {
    if (open) {
      wasOpen.current = true;
      // модалка без своего поля: фокус под слоем снимается, чтобы его не было видно
      const focused = renderer.currentFocusedRenderable;
      if (focused !== null && !inside(focused, root.current)) focused.blur();
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    const back = saved.current;
    saved.current = null;
    if (back !== null && !back.isDestroyed && renderer.currentFocusedRenderable === null) {
      back.focus();
    }
  }, [open, renderer]);

  useEffect(() => {
    const input = renderer.keyInput;
    const onKey = (key: KeyEvent): void => {
      const top = stack.current.at(-1);
      if (top === undefined) return;
      // Ctrl+C и Ctrl+Q не перехватываются: выход работает и при открытой модалке
      if (key.ctrl && (key.name === "c" || key.name === "q")) return;
      top.current.onKey(key);
      key.stopPropagation();
      const focused = renderer.currentFocusedRenderable;
      if (!key.defaultPrevented && focused !== null && inside(focused, root.current)) {
        focused.handleKeyPress?.(key);
      }
    };
    const onPaste = (event: PasteEvent): void => {
      const top = stack.current.at(-1);
      if (top === undefined) return;
      top.current.onPaste?.(event);
      event.stopPropagation();
      const focused = renderer.currentFocusedRenderable;
      if (!event.defaultPrevented && focused !== null && inside(focused, root.current)) {
        focused.handlePaste?.(event);
      }
    };
    input.prependListener("keypress", onKey);
    input.prependListener("paste", onPaste);
    return () => {
      input.off("keypress", onKey);
      input.off("paste", onPaste);
    };
  }, [renderer]);

  return (
    <LayerContext.Provider value={register}>
      <box
        ref={root}
        position="absolute"
        left={0}
        top={0}
        width="100%"
        height="100%"
        zIndex={100}
        visible={open || count > 0}
      >
        {modals.map((modal, i) => (
          <box
            key={isValidElement(modal) && modal.key !== null ? modal.key : i}
            position="absolute"
            left={0}
            top={0}
            width="100%"
            height="100%"
            zIndex={i}
            alignItems="center"
            justifyContent="center"
            {...(i === 0 ? { backgroundColor: theme.color.bg } : {})}
          >
            {modal}
          </box>
        ))}
      </box>
    </LayerContext.Provider>
  );
}
