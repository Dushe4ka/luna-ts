/** @jsxImportSource react */
import type { PluginCard } from "@luna/protocol";
import { useState } from "react";
import { Icon } from "../../components/Icon.tsx";
import { profileKey } from "./PluginAccess.tsx";
import { PluginIcon } from "./PluginCatalog.tsx";
import airtable from "./store-shelf/airtable.webp";
import clickup from "./store-shelf/clickup.webp";
import cloudflare from "./store-shelf/cloudflare.webp";
import github from "./store-shelf/github.webp";
import granola from "./store-shelf/granola.webp";
import linear from "./store-shelf/linear.webp";
import monday from "./store-shelf/monday-com.webp";
import notion from "./store-shelf/notion.webp";
import openai from "./store-shelf/openai-developers.webp";
import posthog from "./store-shelf/posthog.webp";
import stripe from "./store-shelf/stripe.webp";
import supabase from "./store-shelf/supabase.webp";
import "./store-shelf.css";

type ShelfProps = {
  items: PluginCard[];
  activeProfile: string;
  list: boolean;
  setList: (value: boolean) => void;
  manual: (item: PluginCard, action: "open" | "add" | "access") => void;
  hasExtras: boolean;
  open: (card: PluginCard, connect: boolean) => void;
  filter: string;
  query: string;
  favorite: (card: PluginCard) => void;
  isFavorite: (card: PluginCard) => boolean;
};

export const storeSections = [
  ["projects", "Задачи и проекты", "tasks"],
  ["documents", "Тексты и файлы", "journal"],
  ["communication", "Общение и встречи", "chat"],
  ["creative", "Дизайн и медиа", "edit"],
  ["data", "Поиск и данные", "search"],
  ["development", "Разработка", "expand"],
  ["business", "Бизнес и CRM", "personal"],
  ["cloud", "Инфраструктура", "settings"],
  ["other", "Другие источники", "memory"],
] as const;
const categories = new Map(storeSections.map(([key, name]) => [key, name]));
type Section = (typeof storeSections)[number][0];
const hints = new Map<string, [Section, string]>([
  ["linear", ["projects", "Покажи прогресс по текущему спринту."]],
  ["todoist", ["projects", "Какие задачи у меня сегодня?"]],
  ["clickup", ["projects", "Что просрочено на этой неделе?"]],
  ["monday-com", ["projects", "Какие вехи запланированы на май?"]],
  ["planning", ["projects", "Разбей проект на задачи и покажи зависимости."]],
  ["atlassian-rovo", ["projects", "Найди страницу с планом релиза."]],
  ["notion", ["documents", "Собери решения из заметок о запуске в одну страницу."]],
  ["y-disk", ["documents", "Найди отчёты в папке проекта."]],
  ["documents", ["documents", "Сравни две версии документа и покажи изменения условий."]],
  ["writing", ["documents", "Сократи черновик, сохранив смысл и тон."]],
  ["minutes", ["communication", "Выдели решения и поручения из записи встречи."]],
  ["y-mail", ["communication", "Собери важное из непрочитанных писем."]],
  ["y-meet", ["communication", "Покажи запланированные встречи."]],
  ["y-calendar", ["communication", "Когда я свободен завтра?"]],
  ["granola", ["communication", "Что решили на планёрке?"]],
  ["higgsfield", ["creative", "Создай кадр с астронавтом на далёкой планете."]],
  ["runway", ["creative", "Анимируй полёт над далёкой планетой."]],
  ["miro", ["creative", "Сгруппируй стикеры с последней встречи."]],
  ["exa", ["data", "Подбери материалы о планировании недели."]],
  ["firecrawl", ["data", "Собери тарифы с сайта в таблицу."]],
  ["tavily", ["data", "Сравни способы планирования проекта."]],
  ["airtable", ["data", "Какие заказы ещё не распределены?"]],
  ["research", ["data", "Найди противоречия в источниках и приведи цитаты."]],
  ["tables", ["data", "Сравни показатели в таблицах и объясни расхождения."]],

  ["posthog", ["data", "На каком шаге уходят пользователи?"]],
  ["github", ["development", "Покажи открытые задачи, которые блокируют релиз."]],
  ["gitlab", ["development", "Какие запросы на слияние требуют ревью?"]],
  ["review", ["development", "Проверь изменения в коде и предложи тесты."]],
  ["logs", ["development", "Найди первую ошибку в логе и объясни причину сбоя."]],
  ["context7", ["development", "Как хранить состояние в React?"]],
  ["ms", ["development", "Найди материалы по Excel."]],
  ["openai-developers", ["development", "Как описать инструмент для модели?"]],
  ["hugging", ["development", "Какие модели есть в моём проекте?"]],
  ["bitrix", ["business", "Какие сделки ждут моего ответа?"]],
  ["stripe", ["business", "Сравни выручку по месяцам."]],
  ["supabase", ["cloud", "Какие таблицы есть в проекте?"]],
  ["cloudflare", ["cloud", "Покажи статус моих сайтов."]],
]);
export const sectionFor = (card: PluginCard): Section =>
  hints.get(card.curated ?? "")?.[0] ?? "other";
export function storeExample(card: PluginCard): string {
  return hints.get(card.curated ?? "")?.[1] ?? `Покажи, чем мне поможет ${card.name}.`;
}

const logos = new Map([
  ["airtable", airtable],
  ["clickup", clickup],
  ["cloudflare", cloudflare],
  ["github", github],
  ["granola", granola],
  ["monday-com", monday],
  ["openai-developers", openai],
  ["posthog", posthog],
  ["stripe", stripe],
  ["supabase", supabase],
  ["notion", notion],
  ["linear", linear],
]);

// Цвета и знаки сервисов без растровой иконки — из store.js.
const marks = new Map([
  ["context7", "var(--store-brand-context7)"],
  ["todoist", "var(--store-brand-todoist)"],
  ["higgsfield", "var(--store-brand-higgsfield)"],
  ["miro", "var(--store-brand-miro)"],
  ["exa", "var(--store-brand-exa)"],
  ["firecrawl", "var(--store-brand-firecrawl)"],
  ["runway", "var(--store-brand-runway)"],
  ["bitrix", "var(--store-brand-bitrix)"],
  ["gitlab", "var(--store-brand-gitlab)"],
  ["ms", "var(--store-brand-ms)"],
]);

function mark(card: PluginCard) {
  switch (card.curated) {
    case "context7":
      return "C7";
    case "bitrix":
      return "24";
    case "todoist":
      return (
        <svg aria-hidden="true" viewBox="0 0 36 36" fill="white">
          <path d="m0 9 9 4 20-10L9 17 0 13m0 3 9 4 20-10L9 24 0 20m0 3 9 4 20-10L9 31 0 27" />
        </svg>
      );
    case "higgsfield":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 40 40"
          stroke="var(--store-mark-ink)"
          strokeWidth="4.5"
          fill="none"
        >
          <path d="m8 32 9-24m4 24 9-24M8 20h23" />
        </svg>
      );
    default:
      return Array.from(card.name)[0];
  }
}

export function StoreLogo({ card }: { card: PluginCard }) {
  const key = card.curated ?? "";
  if (!hints.has(key) || !service(card))
    return <PluginIcon name={card.name} curated={card.curated} />;
  const image = logos.get(key);
  const color =
    marks.get(key) ?? (key.startsWith("y-") ? "var(--store-yandex)" : "var(--store-logo)");
  return (
    <span
      className="store-logo"
      data-brand={key}
      aria-hidden="true"
      style={image ? undefined : { backgroundColor: color }}
    >
      {image ? <img src={image} alt="" draggable={false} /> : mark(card)}
    </span>
  );
}

const paths = {
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  list: "M8 5h13M8 12h13M8 19h13M3 5h.2M3 12h.2M3 19h.2",
  star: "M12 3l2.8 5.8 6.4.9-4.6 4.5 1 6.4-5.6-3-5.6 3 1-6.4-4.6-4.5 6.4-.9z",
  arrow: "M4 12h16m-6-6 6 6-6 6",
};

function Glyph({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

function hasPart(card: PluginCard, kind: "skill" | "mcp") {
  return card.parts.some((part) => part.kind === kind);
}

function service(card: PluginCard) {
  return !!card.curated && hasPart(card, "mcp");
}

const featured = [
  ["higgsfield", "Создавайте видео и изображения по описанию прямо в чате Luna."],
  ["notion", "Превращайте заметки со встреч в понятный план действий."],
  ["linear", "Проверяйте статус задач и планируйте следующую итерацию с командой."],
] as const;

function Banner({ items, open }: Pick<ShelfProps, "items" | "open">) {
  const [selected, select] = useState<string>();
  const slides = featured.flatMap(([key, text]) => {
    const card = items.find((item) => item.curated === key && service(item));
    return card ? [{ card, key, text }] : [];
  });
  const index = Math.max(
    0,
    slides.findIndex((slide) => slide.key === selected),
  );
  const current = slides[index];
  if (!current) return null;
  const { card, key, text } = current;
  const step = (delta: number) =>
    select(slides[(index + delta + slides.length) % slides.length]?.key);

  return (
    <section className="shelf-banner" aria-label="Выбор Luna" data-slide={key}>
      <div className="shelf-art" key={key} aria-hidden="true">
        {key !== "higgsfield" && <StoreLogo card={card} />}
      </div>
      <div className="shelf-hero" aria-live="polite" aria-atomic="true">
        <h2>
          <button
            type="button"
            aria-label={`О плагине ${card.name}`}
            onClick={() => open(card, false)}
          >
            <StoreLogo card={card} />
            <bdi>{card.name}</bdi>
          </button>
        </h2>
        <p>{text}</p>
        <button type="button" className="shelf-cta" onClick={() => open(card, true)}>
          {card.installed ? "Управлять" : "Подключить"} <Glyph name="arrow" />
        </button>
      </div>
      {slides.length > 1 && (
        <div className="shelf-arrows">
          {slides.map((slide) => (
            <button
              type="button"
              key={slide.key}
              className="shelf-dot"
              aria-label={`Показать ${slide.card.name}`}
              aria-pressed={slide.key === key}
              onClick={() => select(slide.key)}
            />
          ))}
          <button type="button" className="shelf-step" aria-label="Назад" onClick={() => step(-1)}>
            <Icon name="back" size={19} />
          </button>
          <button type="button" className="shelf-step" aria-label="Дальше" onClick={() => step(1)}>
            <Icon name="back" size={19} />
          </button>
        </div>
      )}
    </section>
  );
}

function category(card: PluginCard) {
  return categories.get(sectionFor(card));
}

const publicServices = new Set(["exa", "ms", "openai-developers", "hugging"]);
function accessLabel(card: PluginCard) {
  if (!card.curated || !service(card)) return "";
  if (publicServices.has(card.curated) && !card.parts.some((part) => part.server?.oauth))
    return "Без входа";
  return card.curated.startsWith("y-") || card.curated === "github" ? "Токен" : "OAuth";
}

function normalize(value: string) {
  return value.trim().toLowerCase().replaceAll("ё", "е");
}

function matches(
  card: PluginCard,
  filter: string,
  term: string,
  isFavorite: ShelfProps["isFavorite"],
) {
  switch (filter) {
    case "all":
      break;
    case "connected":
      if (!card.installed) return false;
      break;
    case "updates":
      if (!card.update) return false;
      break;
    case "available":
      if (card.installed) return false;
      break;
    case "favorites":
      if (!isFavorite(card)) return false;
      break;
    case "skills":
      if (!hasPart(card, "skill")) return false;
      break;
    case "mcp":
      if (!hasPart(card, "mcp")) return false;
      break;
    default:
      if (filter !== sectionFor(card)) return false;
  }
  if (!term) return true;
  return (
    [
      card.name,
      card.id,
      card.curated,
      card.description,
      card.origin,
      category(card),
      accessLabel(card),
      hasPart(card, "mcp") ? "MCP" : "",
      hasPart(card, "skill") ? "Навыки" : "",
      storeExample(card),
    ].some((value) => value && normalize(value).includes(term)) ||
    card.parts.some((part) => normalize(`${part.name} ${part.description ?? ""}`).includes(term))
  );
}

function ShelfCard({
  card,
  open,
  favorite,
  starred,
  activeProfile,
  list,
  manual,
}: Pick<ShelfProps, "open" | "favorite" | "activeProfile" | "list" | "manual"> & {
  card: PluginCard;
  starred: boolean;
}) {
  const connected =
    card.installed && card.profiles.some((profile) => profileKey(profile) === activeProfile);
  const enabled = card.enabled || card.profiles.length > 0;
  const connect = card.installed || service(card);
  const action = card.installed ? "Управлять доступом" : connect ? "Подключить" : "Добавить";
  const star = starred ? "Убрать из избранного" : "В избранное";
  const description =
    card.description ||
    card.parts.find((part) => part.description)?.description ||
    card.parts.map((part) => part.name).join(", ") ||
    card.origin;
  return (
    <article className="shelf-card">
      <button
        type="button"
        className="shelf-open"
        data-plugin={card.id}
        aria-label={`Открыть ${card.name}`}
        aria-description={description}
        onClick={() => (list ? manual(card, "open") : open(card, false))}
      >
        <StoreLogo card={card} />
        <span className="shelf-name">
          <strong>
            <bdi>{card.name}</bdi>
          </strong>
          <small>{category(card)}</small>
        </span>
        <span className="shelf-description">{description}</span>
        {card.hasOtherGrants && (
          <span className="shelf-grants">
            {enabled && `Профилей с доступом — ${card.profiles.length} · `}Есть доступ в других
            проектах
          </span>
        )}
      </button>
      <button
        type="button"
        className="shelf-star"
        aria-pressed={starred}
        aria-label={`${star} · ${card.name}`}
        title={star}
        onClick={() => favorite(card)}
      >
        <Glyph name="star" />
      </button>
      <div className="shelf-bottom">
        {list && card.installed ? (
          <label
            className="st-switch"
            title={enabled ? "Отключить у профиля" : "Включить для профиля"}
          >
            <input
              type="checkbox"
              role="switch"
              data-plugin={`switch:${card.id}`}
              aria-label={card.name}
              aria-checked={enabled}
              checked={enabled}
              onChange={() => manual(card, "access")}
            />
            <span className="st-switch__track" aria-hidden="true" />
          </label>
        ) : (
          <button
            type="button"
            className="shelf-action"
            data-connected={connected}
            data-plugin={`${card.installed ? "switch" : "add"}:${card.id}`}
            title={`${action} ${card.name}`}
            aria-label={`${action} ${card.name}`}
            aria-description={connected ? "Разрешено в этом чате" : undefined}
            onClick={() => (list && !connect ? manual(card, "add") : open(card, connect))}
          >
            <Icon name={connected ? "check" : card.installed ? "settings" : "plus"} size={16} />
            <span>{connected ? "Есть доступ" : card.installed ? "Управлять" : action}</span>
          </button>
        )}
        {card.update ? (
          <small>
            Доступна версия <bdi>{card.update}</bdi>
          </small>
        ) : card.installed ? (
          !connected && <small>{card.profiles.length ? "Другой профиль" : "Нет доступа"}</small>
        ) : (
          accessLabel(card) && <small>{accessLabel(card)}</small>
        )}
      </div>
    </article>
  );
}

function Empty({ filter, searching }: { filter: string; searching: boolean }) {
  const [title, hint] = searching
    ? ["Ничего не нашли", "Попробуйте другое название или опишите задачу короче."]
    : filter === "favorites"
      ? ["Здесь будет избранное", "Нажмите на звезду рядом с названием плагина."]
      : filter === "connected"
        ? ["Пока нет подключений", "Выберите плагин в магазине, чтобы настроить доступ."]
        : filter === "all"
          ? ["Каталог пуст", "Здесь появятся доступные плагины."]
          : [
              "В этом разделе пока нет плагинов",
              "Выберите другой раздел или откройте все плагины.",
            ];
  return (
    <div className="shelf-empty" role="status">
      {!searching && filter === "favorites" ? (
        <Glyph name="star" size={32} />
      ) : (
        <Icon name={searching ? "search" : "memory"} size={32} />
      )}
      <h3>{title}</h3>
      <p>{hint}</p>
    </div>
  );
}

const titles = new Map([
  ["connected", "Мои подключения"],
  ["favorites", "Сохранённые плагины"],
]);

export function StoreShelf({
  items,
  open,
  filter,
  query,
  favorite,
  isFavorite,
  activeProfile,
  list,
  setList,
  manual,
  hasExtras,
}: ShelfProps) {
  const term = normalize(query);
  const home = filter === "all" && !term;
  const hits = items.filter((card) => matches(card, filter, term, isFavorite));
  const groups = home
    ? storeSections
        .map(([id, title]) => ({
          id,
          title,
          rows: hits
            .filter((card) => sectionFor(card) === id)
            .sort((a, b) => Number(service(b)) - Number(service(a))),
        }))
        .filter((g) => g.rows.length > 0)
    : [{ id: filter, title: titles.get(filter) ?? "Плагины", rows: hits }];
  return (
    <div className="store-shelf">
      {home && <Banner items={items} open={open} />}
      {(hits.length > 0 || !hasExtras) && (
        <div className="shelf-sub">
          <h2 aria-live="polite" aria-atomic="true">
            {term ? "Результаты поиска" : (groups[0]?.title ?? "Плагины")}
            <small> {groups[0]?.rows.length ?? 0}</small>
          </h2>
          <div className="shelf-views">
            <button
              type="button"
              aria-label="Плитка"
              title="Плитка"
              aria-pressed={!list}
              onClick={() => setList(false)}
            >
              <Glyph name="grid" />
            </button>
            <button
              type="button"
              aria-label="Список"
              title="Список"
              aria-pressed={list}
              onClick={() => setList(true)}
            >
              <Glyph name="list" />
            </button>
          </div>
        </div>
      )}
      {hits.length
        ? groups.map(({ id, title, rows }, i) => (
            <section className="shelf-group" key={id} aria-label={title}>
              {i > 0 && (
                <div className="shelf-sub">
                  <h2>
                    {title} <small>{rows.length}</small>
                  </h2>
                </div>
              )}
              <div className="shelf-items" data-list={list}>
                {rows.map((card) => (
                  <ShelfCard
                    key={card.id}
                    list={list}
                    manual={manual}
                    card={card}
                    open={open}
                    favorite={favorite}
                    activeProfile={activeProfile}
                    starred={isFavorite(card)}
                  />
                ))}
              </div>
            </section>
          ))
        : !hasExtras && <Empty filter={filter} searching={!!term} />}
    </div>
  );
}
