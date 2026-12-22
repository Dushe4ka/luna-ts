/** @jsxImportSource react */
import type { LunaClient } from "@luna/client";
import type { LeadProfile, PluginCard, PluginPage } from "@luna/protocol";
import {
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon, type IconName } from "../../components/Icon.tsx";
import { ProfileAvatar } from "../../components/ProfileAvatar.tsx";
import { requestExtensionDraft } from "../../state/extension-draft.ts";
import type { OpenTask } from "../../state/projects.ts";
import { AskLuna } from "./AskLuna.tsx";
import { profileKey } from "./PluginAccess.tsx";
import { StoreConnection } from "./StoreConnection.tsx";
import { StoreShelf, sectionFor, storeExample, storeSections } from "./StoreShelf.tsx";
import "./plugin-store.css";

const sections: (readonly [string, string, IconName])[] = [
  ["all", "Все плагины", "memory"],
  ["connected", "Установленные", "check"],
  ["favorites", "Избранное", "pin"],
  ["updates", "Обновления", "download"],
  ...storeSections,
  ["available", "Доступные", "plus"],
  ["skills", "Навыки", "personal"],
  ["mcp", "Серверы MCP", "expand"],
];
const modes = { online: "Онлайн по запросу", local: "Без интернета", intranet: "Внутренняя сеть" };
const savedKey = "luna.store.bookmarks";
function bookmarks() {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(savedKey) ?? "[]");
    if (Array.isArray(ids)) return new Set(ids.filter((k): k is string => typeof k === "string"));
  } catch {}
  return new Set<string>();
}
type Props = {
  client: LunaClient;
  task: OpenTask;
  exit: () => void;
  chat: (() => void) | undefined;
  manual: (item?: PluginCard, action?: "open" | "access" | "add") => void;
  onProfiles: (() => void) | undefined;
  filter: string;
  pick: (value: string) => void;
  query: string;
  find: (value: string) => void;
  standaloneCount: number;
  extras: ReactNode;
  overlay: ReactNode;
  panel: ((page: PluginPage | undefined) => ReactNode) | undefined;
  back: () => void;
  notice: ReactNode;
  revision: number;
};

export default function PluginStore({
  client,
  task,
  exit,
  chat,
  manual,
  onProfiles,
  filter,
  pick,
  query,
  find,
  standaloneCount,
  extras,
  overlay,
  panel,
  back,
  notice,
  revision,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const main = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const menuClose = useRef<HTMLButtonElement>(null);
  function closeMenu() {
    collapse(true);
    requestAnimationFrame(() => menuButton.current?.focus());
  }
  const [list, setList] = useState(false);
  const [asking, ask] = useState(false);
  const term = useDeferredValue(query);
  const [narrow, resize] = useState(() => window.innerWidth < 850);
  const [collapsed, collapse] = useState(narrow);
  useEffect(() => {
    const onResize = () => {
      const compact = window.innerWidth < 850;
      if (compact !== narrow) {
        resize(compact);
        collapse(compact);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [narrow]);
  const [page, show] = useState<PluginPage>();
  const [problem, report] = useState("");
  const [loading, load] = useState(false);
  const [stars, save] = useState(bookmarks);
  const [active, select] = useState<{ card: PluginCard; connect: boolean }>();
  const [lead, setLead] = useState<LeadProfile | null>();
  const reading = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const { id, workdir } = task;

  useLayoutEffect(() => {
    const box = dialog.current;
    box?.showModal();
    return () => box?.close();
  }, []);
  const read = useCallback(
    async (cursor = 0) => {
      reading.current?.abort();
      const request = new AbortController();
      reading.current = request;
      load(true);
      report("");
      try {
        const data = await client.listPlugins(id, { limit: 100, cursor }, request.signal);
        if (request.signal.aborted) return;
        show((old) =>
          cursor && old && data.mode === old.mode
            ? {
                ...data,
                items: [...new Map([...old.items, ...data.items].map((p) => [p.id, p])).values()],
              }
            : data,
        );
      } catch {
        if (!request.signal.aborted)
          report("Не удалось загрузить плагины. Проверьте связь с Luna.");
      } finally {
        if (!request.signal.aborted) load(false);
      }
    },
    [client, id],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: перечитать после изменения пакета или источника
  useEffect(() => {
    void read();
    return () => reading.current?.abort();
  }, [read, revision]);
  useEffect(() => {
    let live = true;
    if (typeof client.state !== "function") return;
    void client.state(id, workdir).then(
      (state) => {
        if (live) setLead(state.lead_profile ?? null);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [client, id, workdir]);
  const key = (p: PluginCard) => p.curated ?? p.id;
  const favorite = (p: PluginCard) => (p.installed ? p.favorite : stars.has(key(p)));
  async function toggle(p: PluginCard) {
    if (saving.current) return;
    if (!p.installed) {
      const next = new Set(stars);
      if (!next.delete(key(p))) next.add(key(p));
      save(next);
      try {
        localStorage.setItem(savedKey, JSON.stringify([...next]));
      } catch {
        report("Избранное сохранится до закрытия магазина.");
      }
      return;
    }
    saving.current = true;
    try {
      await client.applyPlugin(id, {
        action: "favorite",
        id: p.id,
        expectedRevision: p.revision,
        value: !p.favorite,
      });
      if (stars.has(key(p))) {
        const next = new Set(stars);
        next.delete(key(p));
        save(next);
        try {
          localStorage.setItem(savedKey, JSON.stringify([...next]));
        } catch {}
      }
      if (dialog.current) await read();
    } catch {
      report("Не удалось обновить избранное. Обновите каталог.");
    } finally {
      saving.current = false;
    }
  }
  const base = page?.items ?? [];
  const [results, setResults] = useState<{ term: string; data: PluginPage }>();
  const supplemental = results?.term === term ? results.data : undefined;
  const more = page?.next !== undefined;
  const searchPage = useCallback(
    async (text: string, cursor: number, signal: AbortSignal) => {
      try {
        const response = await client.listPlugins(
          id,
          { query: text.trim(), limit: 100, cursor },
          signal,
        );
        if (!signal.aborted)
          setResults((old) => ({
            term: text,
            data:
              cursor && old?.term === text
                ? { ...response, items: [...old.data.items, ...response.items] }
                : response,
          }));
      } catch {
        if (!signal.aborted) report("Не удалось проверить остальные страницы каталога.");
      }
    },
    [id, client],
  );
  const moreSearch = useRef<AbortController | null>(null);
  useEffect(() => {
    setResults(undefined);
    if (!more || !term.trim()) return;
    const ctrl = new AbortController();
    moreSearch.current = ctrl;
    const timer = setTimeout(() => void searchPage(term, 0, ctrl.signal), 220);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [term, more, searchPage]);
  const items =
    supplemental && supplemental.mode === page?.mode
      ? [...new Map([...supplemental.items, ...base].map((p) => [p.id, p])).values()]
      : base;
  const leadKey =
    lead === null ? "builtin:main" : lead?.status === "ready" ? profileKey(lead.ref) : "";
  function category(value: string) {
    pick(value);
    find("");
    main.current?.scrollTo?.(0, 0);
    if (window.innerWidth < 850) closeMenu();
  }
  const counts = new Map<string, number>();
  for (const card of items) {
    const key = sectionFor(card);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const first = storeSections.find(([key]) => counts.has(key))?.[0];
  const showExtras =
    ["connected", "skills", "mcp"].includes(filter) || (filter === "all" && !!term.trim());
  const title = filter === "all" ? "Магазин плагинов" : sections.find(([k]) => k === filter)?.[1];
  return (
    <dialog
      className="shop"
      aria-modal="true"
      aria-label="Магазин плагинов"
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (e.target !== e.currentTarget || active || asking) return;
        if (panel) back();
        else if (!collapsed && window.innerWidth < 850) closeMenu();
        else exit();
      }}
      onKeyDown={(e) => {
        if ((e.target as HTMLElement).closest("dialog") !== dialog.current) return;
        e.stopPropagation();
        if (active || asking || e.nativeEvent.isComposing || e.defaultPrevented) return;
        if (panel) {
          if (e.key === "Escape") {
            e.preventDefault();
            back();
          }
          return;
        }
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
          e.preventDefault();
          if (narrow && !collapsed) {
            collapse(true);
            requestAnimationFrame(() => search.current?.focus());
          } else search.current?.focus();
        }
        if (e.key === "Escape") {
          e.preventDefault();
          if (!collapsed && window.innerWidth < 850) closeMenu();
          else if (query) find("");
          else exit();
        }
      }}
    >
      <div className="shop-wrap">
        {!panel && !collapsed && (
          <>
            <button
              className="shop-shade"
              tabIndex={-1}
              type="button"
              aria-label="Скрыть меню"
              onClick={closeMenu}
            />
            <aside className="shop-rail">
              <div className="shop-brand">
                <ProfileAvatar size={34} /> Luna
                <button
                  type="button"
                  ref={menuClose}
                  aria-label="Свернуть меню"
                  title="Свернуть меню"
                  onClick={closeMenu}
                >
                  <Icon name="sidebar" />
                </button>
              </div>
              <button type="button" onClick={exit}>
                <Icon name="back" />К настройкам
              </button>
              <nav aria-label="Разделы магазина">
                {sections
                  .filter(
                    ([k]) =>
                      filter === k ||
                      (k === "updates"
                        ? items.some((p) => p.update)
                        : counts.has(k) || !storeSections.some(([key]) => k === key)),
                  )
                  .map(([k, name, icon]) => (
                    <div key={k}>
                      {k === first && <h3>Категории</h3>}
                      {k === "available" && <h3>По типу</h3>}
                      <button
                        type="button"
                        onClick={() => category(k)}
                        aria-current={filter === k ? "page" : undefined}
                      >
                        <Icon name={icon} size={18} />
                        {name}
                        {k === "connected" && (
                          <small aria-hidden="true">
                            {items.filter((p) => p.installed).length + standaloneCount}
                          </small>
                        )}
                        {counts.has(k) && <small aria-hidden="true">{counts.get(k)}</small>}
                        {k === "favorites" && (
                          <small aria-hidden="true">{items.filter(favorite).length}</small>
                        )}
                      </button>
                    </div>
                  ))}
              </nav>
              <footer>
                <button type="button" onClick={() => ask(true)}>
                  <Icon name="chat" /> Попросить Luna
                </button>
                <button type="button" onClick={() => manual()}>
                  <Icon name="plus" />
                  Добавить вручную
                </button>

                <button
                  className="shop-profile"
                  type="button"
                  onClick={onProfiles}
                  disabled={!onProfiles}
                  aria-label="К профилям"
                  title="К профилям"
                >
                  <ProfileAvatar profile={lead?.ref} avatar={lead?.avatar} />
                  <span>
                    {lead === undefined ? "Luna" : (lead?.name ?? "Основной")}
                    <small>{page && modes[page.mode]}</small>
                  </span>
                </button>
              </footer>
            </aside>
          </>
        )}
        {panel && (
          <main className="shop-main shop-tools">
            <div className="shop-form">
              {panel(page)}
              {overlay}
            </div>
          </main>
        )}
        <main ref={main} className="shop-main" hidden={!!panel} inert={narrow && !collapsed}>
          <header>
            {collapsed && (
              <button
                type="button"
                aria-label="Открыть меню"
                title="Открыть меню"
                ref={menuButton}
                onClick={() => {
                  collapse(false);
                  requestAnimationFrame(() => menuClose.current?.focus());
                }}
              >
                <Icon name="sidebar" />
              </button>
            )}
            <h1>{title}</h1>
            <label className="shop-search">
              <Icon name="search" size={18} />
              <input
                ref={search}
                type="search"
                aria-label="Поиск плагинов"
                placeholder="Поиск плагинов"
                value={query}
                onInput={(e) => {
                  find(e.currentTarget.value);
                  main.current?.scrollTo?.(0, 0);
                }}
              />
              {query ? (
                <button
                  type="button"
                  aria-label="Очистить поиск"
                  onClick={() => {
                    find("");
                    search.current?.focus();
                  }}
                >
                  <Icon name="close" size={16} />
                </button>
              ) : (
                <kbd>{navigator.platform.startsWith("Mac") ? "⌘" : "Ctrl"} K</kbd>
              )}
            </label>
            <button
              type="button"
              onClick={exit}
              aria-label="Закрыть магазин"
              title="Закрыть магазин"
            >
              <Icon name="close" size={18} />
            </button>
          </header>
          {!panel && (
            <>
              {notice}
              {overlay}
            </>
          )}
          {problem && (
            <div role="alert">
              {problem}{" "}
              <button className="btn" type="button" onClick={() => void read()}>
                Повторить
              </button>
            </div>
          )}
          {page && (
            <StoreShelf
              items={items}
              list={list}
              setList={setList}
              manual={manual}
              hasExtras={showExtras && standaloneCount > 0}
              activeProfile={leadKey}
              query={term}
              filter={filter}
              favorite={(p) => void toggle(p)}
              isFavorite={favorite}
              open={(card, connect) => {
                if (!card.curated) manual(card, connect && !card.installed ? "add" : "open");
                else select({ card, connect });
              }}
            />
          )}
          {showExtras && <div className="shop-extra">{extras}</div>}
          {term.trim() && more ? (
            supplemental?.next !== undefined && (
              <button
                className="btn shop-more"
                type="button"
                onClick={() => {
                  if (moreSearch.current && !loading) {
                    load(true);
                    void searchPage(
                      term,
                      supplemental.next ?? 0,
                      moreSearch.current.signal,
                    ).finally(() => load(false));
                  }
                }}
              >
                Ещё результаты · {supplemental.items.length} из {supplemental.total}
              </button>
            )
          ) : loading ? (
            <p role="status">Загружаю каталог…</p>
          ) : (
            page?.next !== undefined && (
              <button className="btn shop-more" type="button" onClick={() => void read(page.next)}>
                Загрузить ещё · {items.length} из {page.total}
              </button>
            )
          )}
        </main>
      </div>
      {asking && (
        <AskLuna
          taskId={id}
          host={dialog.current}
          onCancel={() => ask(false)}
          onClose={chat ?? exit}
        />
      )}
      {active && (
        <StoreConnection
          client={client}
          sessionId={id}
          lead={lead}
          initial={active.card}
          connect={active.connect}
          close={(changed) => {
            select(undefined);
            if (changed) void read();
          }}
          manage={(p) => {
            select(undefined);
            manual(p);
          }}
          tryChat={(card) => {
            if (!chat || !requestExtensionDraft(id, storeExample(card))) return false;
            exit();
            chat();
            return true;
          }}
          starred={favorite(active.card)}
        />
      )}
    </dialog>
  );
}
