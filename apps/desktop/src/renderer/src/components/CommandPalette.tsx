/** @jsxImportSource react */
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import "../styles/command-palette.css";

type Command = { label: string; run: () => void };

export function CommandPalette({ commands, disabled }: { commands: Command[]; disabled: boolean }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (disabled) {
      setOpen(false);
      return;
    }
    if (open) return;

    function shortcut(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        (event.code !== "KeyK" && event.key.toLowerCase() !== "k") ||
        document.querySelector(
          'dialog[open], [role="dialog"], [role="alertdialog"], .settings-layer, [aria-modal="true"]',
        )
      )
        return;
      event.preventDefault();
      setOpen(true);
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [disabled, open]);

  return open && !disabled ? (
    <PaletteDialog commands={commands} dismiss={() => setOpen(false)} />
  ) : null;
}

function PaletteDialog({ commands, dismiss }: { commands: Command[]; dismiss: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useId();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const needle = query.trim().toLowerCase();
  const matches = commands.filter(({ label }) => label.toLowerCase().includes(needle));
  const active = Math.min(index, matches.length - 1);
  const selectedId = active >= 0 ? `${list}-${active}` : undefined;

  useLayoutEffect(() => {
    const previous = document.activeElement;
    const modal = dialog.current;
    modal?.showModal();
    search.current?.focus();
    return () => {
      modal?.close();
      if (
        (document.activeElement === document.body || modal?.contains(document.activeElement)) &&
        previous instanceof HTMLElement &&
        previous.isConnected
      )
        previous.focus();
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: при фильтрации первый результат меняется даже при том же индексе.
  useLayoutEffect(() => {
    if (selectedId) document.getElementById(selectedId)?.scrollIntoView?.({ block: "nearest" });
  }, [selectedId, query]);

  function choose(command: Command) {
    dialog.current?.close();
    dismiss();
    command.run();
  }

  return (
    <dialog
      ref={dialog}
      className="command-palette"
      aria-modal="true"
      aria-label="Палитра команд"
      onCancel={dismiss}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismiss();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        const { key } = event;
        if (key === "Escape") {
          event.preventDefault();
          dismiss();
        } else if (key === "Enter" && event.target === search.current) {
          event.preventDefault();
          const command = matches[active];
          if (command && !event.repeat) choose(command);
        } else if (key === "ArrowDown" || key === "ArrowUp") {
          event.preventDefault();
          const count = matches.length;
          if (count) setIndex((active + (key === "ArrowDown" ? 1 : -1) + count) % count);
        }
      }}
    >
      <div className="command-palette__search">
        <input
          ref={search}
          role="combobox"
          aria-label="Поиск команд"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-controls={list}
          aria-activedescendant={selectedId}
          placeholder="Найти команду…"
          value={query}
          onInput={(event) => {
            setQuery(event.currentTarget.value);
            setIndex(0);
          }}
        />
        <button type="button" aria-label="Закрыть" onClick={dismiss}>
          Esc
        </button>
      </div>
      <div id={list} role="listbox" aria-label="Команды">
        {matches.map((command, i) => (
          <button
            type="button"
            tabIndex={-1}
            key={command.label}
            id={`${list}-${i}`}
            role="option"
            aria-selected={i === active}
            onClick={() => choose(command)}
          >
            {command.label}
          </button>
        ))}
      </div>
      {!matches.length && <p role="status">Команды не найдены</p>}
    </dialog>
  );
}
