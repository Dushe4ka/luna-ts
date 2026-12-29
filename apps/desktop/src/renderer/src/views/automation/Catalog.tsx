/** @jsxImportSource react */

import type { AutomationCard } from "@luna/protocol";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { BlockIcon, Glyph } from "./Glyph.tsx";
import { presetOf, withPresets } from "./presets.ts";
import "./catalog-style.css";

const groups = new Map(
  Object.entries({
    "Luna и ИИ": "Анализ, извлечение данных и текст",
    Логика: "Условия, циклы и ветвление",
    Файлы: "Чтение, создание и перемещение",
    Данные: "Поля, расчёты и текст",
    Уведомления: "Отправка сообщений",
    Сервисы: "Запросы и подключения",
    "Мои плагины": "Действия установленных плагинов",
    MCP: "Инструменты подключённых серверов",
    "События и время": "Запуск и ожидание",
  }),
);

function category(card: AutomationCard) {
  if (!card.trigger || card.category !== "События и время") return card.category;
  if (["file", "table"].includes(card.type)) return "Файлы и таблицы";
  if (["manual", "interval", "schedule", "delay"].includes(card.type))
    return "Вручную и по времени";
  return "Сигналы и сервисы";
}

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

const shortcuts = new Map([
  ["if", { label: "Условие", aliases: "ветка выбор сравнить больше" }],
  ["wait", { label: "Пауза", aliases: "ждать задержка время" }],
  ["notify", { label: "Уведомить", aliases: "уведомление напомнить" }],
]);

function normalize(value: string) {
  return value.trim().toLowerCase().replaceAll("ё", "е");
}

function indexCard(card: AutomationCard) {
  const title = normalize(card.title);
  const shortcut = shortcuts.get(card.type);
  const text = normalize(
    [
      title,
      shortcut?.label,
      shortcut?.aliases,
      presetOf(card)?.hint,
      card.category,
      category(card),
      card.type,
      hints.get(card.type),
      ...card.requires,
      card.setup,
      card.unavailable,
      card.type === "ai" ? "model" : card.type === "model" ? "ai" : "",
      card.category === "Мои плагины" ? "plugin" : "",
    ].join(" "),
  );
  return { card, title, shortcut: normalize(shortcut?.label ?? ""), text };
}

function searchCards(index: ReturnType<typeof indexCard>[], query: string) {
  const words = query.split(/\s+/);
  function rank({ title, shortcut }: ReturnType<typeof indexCard>) {
    if (title === query || shortcut === query) return 0;
    if (title.startsWith(query)) return 1;
    return title.includes(query) ? 2 : 3;
  }
  return index
    .filter(({ text }) => words.every((word) => text.includes(word)))
    .sort((a, b) => rank(a) - rank(b))
    .map(({ card }) => card);
}

export function cardKey(c: Pick<AutomationCard, "type" | "version">) {
  const preset = presetOf(c);
  return `${c.type === "model" && c.version === 1 ? "ai" : c.type}@${c.version}${preset ? `.${preset.id}` : ""}`;
}

export function Catalog({
  cards,
  source,
  pick,
  close,
  scope,
  context,
  refresh,
}: {
  refresh?: (type: string) => Promise<void>;
  context?: string | undefined;
  cards: AutomationCard[];
  source: boolean;
  pick: (card: AutomationCard) => void;
  close: () => void;
  scope: string;
}) {
  const [approval, setApproval] = useState<AutomationCard>();
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState("");
  async function reload(card: AutomationCard) {
    if (!refresh || loading) return;
    setApproval(undefined);
    setLoading(true);
    setFeedback("Получаю список действий…");
    try {
      await refresh(card.type);
      setQuery("");
      setGroup(card.category);
      setFeedback("Список действий обновлён.");
    } catch {
      setFeedback(
        "Не удалось получить действия. Проверьте подключение и права в разделе «Плагины».",
      );
    } finally {
      setLoading(false);
    }
  }
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const previousGroup = useRef("");
  useLayoutEffect(() => {
    const last = previousGroup.current;
    previousGroup.current = group;
    if (group) {
      const first = results.current?.querySelector<HTMLButtonElement>(
        ".ae-option button:first-child:not([disabled]), .ae-discover:not([disabled])",
      );
      (first ?? search.current)?.focus();
    } else {
      const buttons = results.current?.querySelectorAll<HTMLButtonElement>("[data-group]");
      const back = last && Array.from(buttons ?? []).find((b) => b.dataset.group === last);
      (back || search.current)?.focus();
    }
  }, [group]);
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
  const [recent, setRecent] = useState(() => read(".recent"));
  const options = useMemo(() => {
    const entries = withPresets(cards.filter((c) => c.trigger === source));
    const ai = entries.find((c) => c.type === "ai");
    // Старый сервер может прислать оба имени одного действия. Оставляем
    // доступное, сохраняя поиск по псевдониму и чтение старых схем.
    const alias =
      ai &&
      entries.find((c) => c.type === "model" && c.version === ai.version && c.title === ai.title);
    const duplicate = alias && ai?.unavailable && !alias.unavailable ? ai : alias;
    return entries.filter((c) => c !== duplicate);
  }, [cards, source]);
  const index = useMemo(() => options.map(indexCard), [options]);
  const q = normalize(query);
  const categories = useMemo(() => {
    const counts = new Map([...groups.keys()].map((name) => [name, 0]));
    for (const c of options) counts.set(category(c), (counts.get(category(c)) ?? 0) + 1);
    return [...counts].filter(([, count]) => count > 0);
  }, [options]);
  const visible = q
    ? searchCards(index, q)
    : options.filter((c) => {
        if (group === "stars") return stars.includes(cardKey(c));
        if (group === "recent") return recent.includes(cardKey(c));
        return !group || group === category(c);
      });
  if (group === "recent" && !q)
    visible.sort((a, b) => recent.indexOf(cardKey(a)) - recent.indexOf(cardKey(b)));
  const grouped = !group && !q;
  const first = q ? visible.find((c) => !c.unavailable) : undefined;
  const heading = group === "stars" ? "Избранное" : group === "recent" ? "Недавние" : group;
  function choose(card: AutomationCard) {
    if (card.unavailable) return;
    const id = cardKey(card);
    const next = [id, ...recent.filter((k) => k !== id)].slice(0, 12);
    setRecent(next);
    save(".recent", next);
    pick(card);
  }
  function chooseGroup(value: string) {
    setGroup(value);
    setQuery("");
    if (value === group) search.current?.focus();
  }
  function option(c: AutomationCard) {
    const id = cardKey(c),
      star = stars.includes(id);
    const detail = presetOf(c)?.hint ?? hints.get(c.type) ?? (!grouped ? category(c) : undefined);
    return (
      <div className="ae-option" key={id}>
        <button
          type="button"
          aria-label={`Добавить ${c.title}`}
          aria-description={c.unavailable ?? c.setup}
          disabled={!!c.unavailable}
          onClick={() => choose(c)}
        >
          <BlockIcon type={c.type} category={c.category} />
          <span>
            <strong>
              {c.title}
              {c.version > 1 && ` · v${c.version}`}
            </strong>
            {detail && <small>{detail}</small>}
            {c.unavailable ? (
              <small className="ae-unavailable">Недоступно · {c.unavailable}</small>
            ) : (
              <small>
                {c.setup ??
                  (c.requires.includes("write")
                    ? "Доступно · запись в проект"
                    : c.requires.includes("read")
                      ? "Доступно · чтение из проекта"
                      : "Доступно")}
              </small>
            )}
          </span>
          {first === c && <kbd>Enter</kbd>}
        </button>
        <button
          type="button"
          className="ae-icon"
          aria-pressed={star}
          aria-label={`Избранное · ${c.title}`}
          title={star ? "Убрать из избранного" : "В избранное"}
          onClick={() => {
            const next = star ? stars.filter((x) => x !== id) : [...stars, id];
            setStars(next);
            save(".stars", next);
          }}
        >
          <Glyph name="star" size={16} />
        </button>
        {refresh && c.type.startsWith("action.") && c.unavailable === "Получить действия" && (
          <button
            type="button"
            className="ae-discover"
            disabled={loading}
            onClick={() => setApproval(c)}
          >
            Получить действия
          </button>
        )}
      </div>
    );
  }
  const sections = new Map<string, AutomationCard[]>();
  for (const c of visible) {
    const name = grouped ? category(c) : "";
    const items = sections.get(name) ?? [];
    items.push(c);
    sections.set(name, items);
  }
  const quick =
    grouped && !source
      ? [...shortcuts].map(([type, { label }]) => {
          const card = options.find((c) => c.type === type && !presetOf(c));
          if (!card) return null;
          return (
            <button
              key={type}
              type="button"
              disabled={!!card.unavailable}
              title={card.unavailable ?? card.setup ?? card.title}
              aria-description={card.unavailable ?? card.setup}
              onClick={() => choose(card)}
            >
              <BlockIcon type={type} category={card.category} size={19} />
              {label}
            </button>
          );
        })
      : [];
  return (
    <aside className="ae-pane ae-catalog" aria-label="Каталог блоков">
      <div className="ae-pane-head">
        {!grouped && (
          <button
            type="button"
            className="ae-icon"
            aria-label="Назад"
            onClick={() => chooseGroup("")}
          >
            <Glyph name="back" />
          </button>
        )}
        <h2>{q ? "Поиск блоков" : heading || (source ? "С чего начать?" : "Добавить шаг")}</h2>
        <span className="ae-category-filter">
          <Glyph name="list" />
          <select
            aria-label="Категория"
            title="Категории, избранное и недавние"
            value={q ? "" : group}
            onChange={(e) => chooseGroup(e.currentTarget.value)}
          >
            <option value="">Все категории</option>
            <option value="stars">Избранное</option>
            <option value="recent">Недавние</option>
            {categories.map(([name]) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </span>
        <button type="button" className="ae-icon" aria-label="Закрыть" onClick={close}>
          <Glyph name="close" size={20} />
        </button>
      </div>
      <p className="ae-catalog-context">
        {context ??
          (source ? "Выберите событие, которое запустит сценарий." : "Выберите действие.")}
      </p>
      <div className="ae-find">
        <Glyph name="search" />
        <input
          ref={search}
          type="search"
          aria-label="Поиск блоков"
          placeholder={`Найти ${source ? "событие" : "блок"} · ${options.length}`}
          value={query}
          onInput={(e) => {
            if (results.current) results.current.scrollTop = 0;
            setQuery(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" && q && !e.ctrlKey && !e.metaKey && !e.altKey) {
              e.stopPropagation();
              e.preventDefault();
              if (first && !e.repeat) choose(first);
              return;
            }
            if (e.key !== "Escape") return;
            e.stopPropagation();
            e.preventDefault();
            if (query) setQuery("");
            else if (group) chooseGroup("");
            else close();
          }}
        />
        {query && (
          <button
            className="ae-icon"
            type="button"
            aria-label="Очистить"
            onClick={() => chooseGroup(group)}
          >
            <Glyph name="close" size={16} />
          </button>
        )}
      </div>
      <span className="ae-description" role="status">
        {q && visible.length > 0 && `Блоков найдено — ${visible.length}.`}
        {first && ` Enter — добавить «${first.title}».`}
      </span>
      {feedback && <small role="status">{feedback}</small>}
      {approval && (
        <ConfirmDialog
          title={`Получить действия «${approval.title}»?`}
          message="Luna подключится к источнику и запросит список доступных инструментов. Подключение может запустить локальный процесс."
          confirmLabel="Получить действия"
          onConfirm={() => void reload(approval)}
          onCancel={() => setApproval(undefined)}
        />
      )}
      <div ref={results} className="ae-results" key={q ? "search" : group}>
        {quick.some(Boolean) && (
          <fieldset className="ae-shortcuts" aria-label="Быстрый выбор">
            {quick}
          </fieldset>
        )}
        {grouped &&
          !source &&
          categories.length > 1 &&
          categories.map(([name, count]) => (
            <button
              type="button"
              className="ae-group"
              key={name}
              data-group={name}
              onClick={() => chooseGroup(name)}
            >
              <BlockIcon type="" category={name} />
              <span>
                <strong>{name}</strong>
                {groups.has(name) && <small>{groups.get(name)}</small>}
              </span>
              <small>{count}</small>
              <Glyph name="right" size={16} />
            </button>
          ))}
        {!visible.length && (
          <p role="status">
            {q
              ? "Ничего не нашлось. Попробуйте другое название."
              : "Нет блоков. Измените категорию."}
          </p>
        )}
        {[...sections].map(([name, items]) => (
          <div key={name}>
            {name && <h3>{name}</h3>}
            {items.map(option)}
          </div>
        ))}
      </div>
    </aside>
  );
}
