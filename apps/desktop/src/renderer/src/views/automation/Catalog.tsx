/** @jsxImportSource react */
import type { AutomationCard } from "@luna/protocol";
import { useEffect, useRef, useState } from "react";

const hints = new Map(
  Object.entries({
    manual: "Запуск по кнопке",
    interval: "Повторять через интервал • таймер, период",
    delay: "Таймер • один раз после задержки",
    schedule: "Календарь • запуск в заданное время",
    wait: "Таймер • пауза, ожидание между шагами",
    if: "Условие • да или нет",
    switch: "Разветвление по значению",
    collect: "Сводка по группе",
    notify: "Сообщение в чат Luna",
    file: "Новый файл или изменение",
    rss: "Новости, лента",
    web: "Сайт, страница",
    calculate: "Формула, вычисление",
    telegram: "Telegram",
    template: "Подстановка в текст",
    log: "Журнал выполнения",
  }),
);
export function cardKey(c: Pick<AutomationCard, "type" | "version">) {
  return `${c.type}@${c.version}`;
}

export function Catalog({
  cards,
  source,
  pick,
  close,
  scope,
}: {
  cards: AutomationCard[];
  source: boolean;
  pick: (card: AutomationCard) => void;
  close: () => void;
  scope: string;
}) {
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    search.current?.focus();
  }, []);
  const key = `luna.blocks.${scope}`;
  function read(name: string): string[] {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(key + name) ?? "[]");
      return Array.isArray(value) ? value.filter((x) => typeof x === "string") : [];
    } catch {
      return [];
    }
  }
  function save(name: string, ids: string[]) {
    try {
      localStorage.setItem(key + name, JSON.stringify(ids));
    } catch {
      /* Хранилище может быть отключено. */
    }
  }
  const [stars, setStars] = useState(() => read(".stars"));
  const [recent] = useState(() => read(".recent"));
  const options = cards.filter((c) => c.trigger === source);
  const q = query.trim().toLowerCase();
  const categories = [...new Set(options.map((c) => c.category))];
  const visible = options.filter((c) =>
    q
      ? [c.title, c.category, c.type, hints.get(c.type), ...c.requires, c.unavailable]
          .join(" ")
          .toLowerCase()
          .includes(q)
      : group === "stars"
        ? stars.includes(cardKey(c))
        : group === "recent"
          ? recent.includes(cardKey(c))
          : !group || group === c.category,
  );
  if (group === "recent" && !q)
    visible.sort((a, b) => recent.indexOf(cardKey(a)) - recent.indexOf(cardKey(b)));
  return (
    <aside className="ae-pane" aria-label="Каталог блоков">
      <div className="ae-row">
        <strong>{source ? "С чего начать?" : "Каталог блоков"}</strong>
        <button type="button" onClick={close}>
          Закрыть
        </button>
      </div>
      <input
        ref={search}
        type="search"
        aria-label="Поиск блоков"
        placeholder="Найти блок"
        value={query}
        onInput={(e) => setQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            if (query) setQuery("");
            else close();
          }
        }}
      />
      <select
        aria-label="Категория"
        value={group}
        onChange={(e) => {
          setGroup(e.target.value);
          setQuery("");
        }}
      >
        <option value="">Все категории</option>
        <option value="stars">Избранное</option>
        <option value="recent">Недавние</option>
        {categories.map((c) => (
          <option key={c}>{c}</option>
        ))}
      </select>
      {!visible.length && <p role="status">Нет блоков. Измените поиск или категорию.</p>}
      {visible.map((c) => {
        const id = cardKey(c),
          star = stars.includes(id);
        return (
          <div className="ae-option" key={id}>
            <button
              type="button"
              aria-label={`Добавить ${c.title}`}
              disabled={!!c.unavailable}
              onClick={() => {
                save(".recent", [id, ...recent.filter((k) => k !== id)].slice(0, 12));
                pick(c);
              }}
            >
              <strong>{c.title}</strong>
              <small>
                {c.category} · {hints.get(c.type) ?? c.type}
                {c.version > 1 && ` v${c.version}`}
              </small>
              {c.requires.length > 0 && <small>Доступ · {c.requires.join(", ")}</small>}
              {c.unavailable && <small>Недоступно · {c.unavailable}</small>}
            </button>
            <button
              type="button"
              aria-pressed={star}
              aria-label={`Избранное · ${c.title}`}
              onClick={() => {
                const next = star ? stars.filter((x) => x !== id) : [...stars, id];
                setStars(next);
                save(".stars", next);
              }}
            >
              {star ? "★" : "☆"}
            </button>
          </div>
        );
      })}
    </aside>
  );
}
