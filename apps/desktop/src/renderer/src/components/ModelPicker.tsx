/** @jsxImportSource react */
import type { CommandResultWire } from "@luna/client";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Icon } from "./Icon.tsx";

type ModelChoice = NonNullable<CommandResultWire["choice"]>;

interface ModelPickerProps {
  choice: ModelChoice;
  current: string;
  anchor: RefObject<HTMLButtonElement | null>;
  onPick: (value: string) => void;
  onClose: () => void;
}

export function ModelPicker({ choice, current, anchor, onPick, onClose }: ModelPickerProps) {
  const [query, setQuery] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const id = useId();

  useEffect(() => search.current?.focus(), []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      anchor.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (root.current?.contains(target) || anchor.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [anchor, onClose]);

  const groups = useMemo(() => {
    const all: { name: string; options: [string, string][] }[] = [];
    for (const option of choice.options) {
      if (option[0] === "") all.push({ name: option[1], options: [] });
      else {
        if (all.length === 0) all.push({ name: "", options: [] });
        all.at(-1)?.options.push(option);
      }
    }
    const needle = query.trim().toLowerCase();
    if (needle === "") return all;
    return all
      .map((group) => ({
        ...group,
        options: group.name.toLowerCase().includes(needle)
          ? group.options
          : group.options.filter(([value, label]) =>
              `${value} ${label}`.toLowerCase().includes(needle),
            ),
      }))
      .filter((group) => group.options.length > 0);
  }, [choice.options, query]);

  const moveFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const options = [
      ...(root.current?.querySelectorAll<HTMLButtonElement>(".model-picker__option") ?? []),
    ];
    if (options.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const current = options.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next =
      current < 0
        ? step > 0
          ? 0
          : options.length - 1
        : (current + step + options.length) % options.length;
    options[next]?.focus();
  };

  return (
    <div
      ref={root}
      id={id}
      className="model-picker"
      role="dialog"
      aria-label="Выбор модели"
      onKeyDown={moveFocus}
    >
      {" "}
      <div className="model-picker__head">
        <h2 className="model-picker__title">Выбор модели</h2>
        <button
          type="button"
          className="model-picker__close"
          aria-label="Закрыть выбор модели"
          title="Закрыть"
          onClick={() => {
            onClose();
            anchor.current?.focus();
          }}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
      <p className="model-picker__current">
        Текущая модель: <strong>{current}</strong>
      </p>
      <label className="model-picker__search">
        <Icon name="search" size={16} />
        <input
          ref={search}
          type="search"
          value={query}
          placeholder="Найти модель…"
          aria-label="Поиск модели"
          aria-controls={`${id}-list`}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <div id={`${id}-list`} className="model-picker__list">
        {groups.map((group) => (
          <section key={group.name} className="model-picker__group">
            {group.name !== "" && <h3 className="model-picker__provider">{group.name}</h3>}
            {group.options.map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="model-picker__option"
                onClick={() => {
                  anchor.current?.focus();
                  onPick(value);
                }}
              >
                {label}
              </button>
            ))}
          </section>
        ))}
        {groups.length === 0 && <p className="model-picker__empty">Ничего не найдено</p>}
      </div>
    </div>
  );
}
