/** @jsxImportSource react */
import {
  type ComponentPropsWithoutRef,
  type KeyboardEvent,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Glyph } from "./Glyph.tsx";

type Anchor = { trigger: HTMLButtonElement; x: number; y: number };
type NodeAction = (id: string) => void;
type Actions = {
  select: (id: string, focus?: "node" | "rename") => void;
  remove: NodeAction;
  checkUntil?: NodeAction | undefined;
  replace?: NodeAction | undefined;
  isTrigger?: ((id: string) => boolean) | undefined;
  saveBlock?: NodeAction | undefined;
  vacant?: ((id: string) => boolean) | undefined;
};

function NodeMenu({
  name,
  nodeId,
  actions,
  anchor,
  close,
}: {
  name: string;
  nodeId: string;
  actions: Actions;
  anchor: Anchor;
  close: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const pad = 8;
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(pad, Math.min(anchor.x, window.innerWidth - width - pad))}px`;
    menu.style.top = `${Math.max(pad, Math.min(anchor.y, window.innerHeight - height - pad))}px`;
    menu.querySelector("button")?.focus({ preventScroll: true });
    function outside(event: Event) {
      if (event.target instanceof Node && menu?.contains(event.target)) return;
      if (
        event.type === "pointerdown" &&
        event.target instanceof Node &&
        anchor.trigger.contains(event.target)
      )
        return;
      close();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("scroll", outside, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("scroll", outside, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [anchor, close]);

  function command(action: NodeAction, restoreFocus = true) {
    return () => {
      close();
      if (anchor.trigger.matches(":disabled")) return;
      if (restoreFocus) anchor.trigger.focus({ preventScroll: true });
      action(nodeId);
    };
  }
  const rename = command((id) => actions.select(id, "rename"));
  const remove = command(actions.remove, false);
  const isTrigger = actions.isTrigger?.(nodeId);

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    e.stopPropagation();
    if (e.nativeEvent.isComposing || e.metaKey || e.altKey || e.ctrlKey) return;
    if (e.key === "Delete" || e.key === "Backspace" || e.key === "F2") {
      e.preventDefault();
      if (!e.repeat) (e.key === "F2" ? rename : remove)();
      return;
    }
    if (e.key === "Escape" || e.key === "Tab") {
      if (e.key === "Escape") e.preventDefault();
      anchor.trigger.focus({ preventScroll: true });
      close();
      return;
    }
    const items = Array.from(e.currentTarget.querySelectorAll("button"));
    const i =
      document.activeElement instanceof HTMLButtonElement
        ? items.indexOf(document.activeElement)
        : -1;
    const keys = new Map([
      ["ArrowDown", i + 1],
      ["ArrowUp", i - 1],
      ["Home", 0],
      ["End", items.length - 1],
    ]);
    const pos = keys.get(e.key);
    if (pos === undefined) return;
    e.preventDefault();
    items[(pos + items.length) % items.length]?.focus();
  }

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={`Действия с блоком «${name}»`}
      className="menu ae-node-menu"
      onKeyDown={onKey}
      onContextMenu={(e) => e.preventDefault()}
    >
      <strong title={name}>{name}</strong>
      <button
        className="menu__item"
        role="menuitem"
        tabIndex={-1}
        type="button"
        onClick={command(actions.select)}
      >
        <Glyph name="settings" />
        Настроить
      </button>
      <button
        className="menu__item"
        role="menuitem"
        tabIndex={-1}
        type="button"
        aria-label="Переименовать"
        onClick={rename}
      >
        <Glyph name="edit" />
        Переименовать<kbd>F2</kbd>
      </button>
      {actions.checkUntil && (
        <button
          className="menu__item"
          role="menuitem"
          tabIndex={-1}
          type="button"
          onClick={command(actions.checkUntil)}
        >
          <Glyph name="play" />
          Проверить до шага
        </button>
      )}
      {actions.replace && isTrigger && (
        <button
          className="menu__item"
          role="menuitem"
          tabIndex={-1}
          type="button"
          onClick={command(actions.replace)}
        >
          <Glyph name="repeat" />
          Сменить событие
        </button>
      )}
      {actions.saveBlock && !isTrigger && (
        <button
          className="menu__item"
          role="menuitem"
          tabIndex={-1}
          type="button"
          onClick={command(actions.saveBlock)}
        >
          <Glyph name="star" />В мои блоки
        </button>
      )}
      <button
        className="menu__item ae-remove"
        role="menuitem"
        tabIndex={-1}
        type="button"
        aria-label="Удалить шаг"
        onClick={remove}
      >
        <Glyph name="trash" />
        Удалить шаг<kbd>Del</kbd>
      </button>
    </div>,
    document.body,
  );
}

type NodeButtonProps = ComponentPropsWithoutRef<"button"> & {
  actions: Actions;
  nodeId: string;
  name: string;
};

export function NodeButton(props: NodeButtonProps) {
  const { actions, nodeId } = props;
  if (!actions.vacant?.(nodeId)) return <ConfiguredNode {...props} />;

  // У заглушки нет описания, горячих клавиш и обработчиков прежнего шага.
  return (
    <button
      type="button"
      className="ae-node"
      data-node-id={nodeId}
      data-vacant="true"
      aria-label="Выбрать событие"
      disabled={props.disabled || !actions.replace}
      onClick={() => actions.replace?.(nodeId)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onKeyDown={(e) => {
        if (
          ["Delete", "Backspace", "F2", "ContextMenu"].includes(e.key) ||
          (e.shiftKey && e.key === "F10")
        ) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      <span className="ae-tile">
        <Glyph name="plus" size={34} />
      </span>
      <span className="ae-label">
        <strong>Выбрать событие</strong>
      </span>
    </button>
  );
}

function ConfiguredNode({ actions, nodeId, name, onKeyDown, ...button }: NodeButtonProps) {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const closeMenu = useCallback(() => setAnchor(null), []);
  function show(trigger: HTMLButtonElement) {
    const rect = trigger.getBoundingClientRect();
    setAnchor({ trigger, x: rect.left, y: rect.bottom + 4 });
  }
  return (
    <>
      <button
        {...button}
        type="button"
        className="ae-node"
        data-node-id={nodeId}
        aria-label={`Настроить ${name}`}
        aria-keyshortcuts="Delete Backspace Shift+F10 F2"
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (e.currentTarget.matches(":disabled")) return;
          if (!e.clientX && !e.clientY) show(e.currentTarget);
          else setAnchor({ trigger: e.currentTarget, x: e.clientX, y: e.clientY });
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
          const key = e.key;
          if (key === "ContextMenu" || (e.shiftKey && key === "F10")) show(e.currentTarget);
          else if (key === "Delete" || key === "Backspace") {
            if (!e.repeat) actions.remove(nodeId);
          } else if (key === "F2") actions.select(nodeId, "rename");
          else return onKeyDown?.(e);
          e.preventDefault();
          e.stopPropagation();
        }}
      />
      <div className="ae-node-tools">
        {actions.checkUntil && (
          <button
            type="button"
            className="ae-icon ae-check-until"
            title="Проверить до шага"
            aria-label={`Проверить до шага «${name}»`}
            onClick={() => actions.checkUntil?.(nodeId)}
          >
            <Glyph name="play" />
          </button>
        )}
        <button
          type="button"
          className="ae-icon"
          title="Действия с шагом"
          aria-label={`Действия с шагом «${name}»`}
          aria-haspopup="menu"
          aria-expanded={!!anchor}
          onMouseDown={(e) => {
            if (anchor) e.preventDefault();
          }}
          onClick={(e) => (anchor ? setAnchor(null) : show(e.currentTarget))}
        >
          <Glyph name="dot" />
        </button>
        <button
          type="button"
          className="ae-icon ae-remove"
          title="Удалить шаг"
          aria-label={`Удалить шаг «${name}»`}
          onClick={() => actions.remove(nodeId)}
        >
          <Glyph name="trash" />
        </button>
      </div>
      {anchor && (
        <NodeMenu name={name} nodeId={nodeId} actions={actions} anchor={anchor} close={closeMenu} />
      )}
    </>
  );
}
