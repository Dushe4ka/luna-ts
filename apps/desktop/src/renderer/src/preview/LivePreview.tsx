/** @jsxImportSource react */
import { assertNever } from "@luna/protocol";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  LunaBridge,
  PreviewBounds,
  PreviewRequest,
  PreviewSource,
} from "../../../shared/bridge.ts";
import type { CanvasSession } from "../canvas/session.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { Icon } from "../components/Icon.tsx";
import { sendReviewComment } from "../state/review-comment.ts";

import "./live-preview.css";
import { selectionMessage } from "./selection.ts";

type Common = { session: CanvasSession; busy: boolean };
export function AskSelection({
  session,
  busy,
  quote,
  close,
  source,
}: Common & { quote: string; close: () => void; source?: string }) {
  const [instruction, edit] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(false);
  const send = async () => {
    const message = selectionMessage(
      instruction,
      source || session.get().preview?.title || session.doc?.title,
      quote,
    );
    setSending(true);
    if (session.doc) {
      await session.ask(message);
      close();
      return;
    }
    if (await sendReviewComment(session.sessionId, message)) {
      session.setFocus(false);
      close();
    } else {
      setError(true);
      setSending(false);
    }
  };
  return (
    <ConfirmDialog
      title="Обсудить с Luna"
      confirmLabel="Отправить в чат"
      focusInput
      confirmDisabled={busy || sending || !instruction.trim()}
      onConfirm={() => void send()}
      onCancel={close}
    >
      <div className="canvas-form">
        <pre>{quote.slice(0, 4000)}</pre>
        <label>
          Вопрос или правка
          <input
            placeholder="Что нужно сделать?"
            value={instruction}
            onChange={(e) => edit(e.target.value)}
          />
        </label>
        {error && <span role="alert">Не удалось отправить. Проверьте соединение с Luna.</span>}
      </div>
    </ConfirmDialog>
  );
}

type History = { urls: string[]; index: number };
const emptyHistory = (): History => ({ urls: [], index: -1 });
const currentUrl = (history: History) => history.urls[history.index] ?? "";

function remember(history: History, url: string, index?: number) {
  if (index !== undefined) {
    history.index = index;
    history.urls[index] = url;
  } else if (currentUrl(history) !== url) {
    history.urls.splice(history.index + 1, Infinity, url);
    if (history.urls.length > 20) history.urls.shift();
    history.index = history.urls.length - 1;
  }
}

// Ввод с клавиатуры допускает адрес без схемы. Решение о доступе к порту принимает main.
function localUrl(input: string, base?: string) {
  const value = input.trim();
  if (!value || value.length > 4096 || /[?#\\\p{Cc}\p{Cf}]/u.test(value)) return null;
  const address = !base && !value.startsWith("http://") ? `http://${value}` : value;
  if (!base && !/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d{0,4}(?:[/?#]|$)/.test(address))
    return null;
  try {
    const url = new URL(address, base);
    if (
      url.protocol !== "http:" ||
      !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.username ||
      url.password ||
      Number(url.port) < 1024 ||
      url.href.length > 4096
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

const addressHint =
  "Укажите localhost или 127.0.0.1 с портом от 1024, без параметров и фрагмента. Порт Luna недоступен.";
const projectHint =
  "Сервер продолжает работать, когда вы меняете вкладку, переходите в другой чат или сворачиваете окно. По умолчанию Luna останавливает незакреплённые серверы через 24 часа бездействия. Срок можно изменить в разделе «Предпросмотр» настроек.";

const paths = {
  back: "M15 5.5 8.5 12l6.5 6.5",
  forward: "M9 5.5 15.5 12 9 18.5",
  reload: "M20 10a8 8 0 1 0-.7 6M20 4v6h-6",
  phone: "M8 2.5h8a2 2 0 0 1 2 2v15a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2ZM11 18h2",
  desktop: "M2 3h20v14H2zM12 17v4m-5 0h10",
  inspect: "M3 8V3h5m8 0h5v5M3 16v5h5M10 10l11 4-5 2-2 5z",
  open: "M4 12h16m-7-7 7 7-7 7",
  play: "M6 4.5v15L19 12z",
  external: "M10 5H4v15h15v-6M13 4h7v7M20 4 10 14",
  pin: "M15 3l6 6-2 2-1-1-5 6v3l-8-8h3l6-5-1-1zM9 15l-6 6",
  dismiss: "M6 6l12 12M18 6 6 18",
  stop: "M5 5h14v14H5z",
};

function Glyph({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path className={name === "pin" ? "live-pin" : undefined} d={paths[name]} />
    </svg>
  );
}

function Tool({
  icon,
  label,
  title,
  pressed,
  disabled,
  onClick,
}: {
  icon: keyof typeof paths;
  label: string;
  title?: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="live-tool"
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <Glyph name={icon} />
    </button>
  );
}

type PreviewBridge = Pick<LunaBridge, "preview" | "onPreview">;
type Props = Common & { bridge: PreviewBridge; html?: string; stop?: () => void };
type Launch = { source: PreviewSource; history: History };
type SavedPreview = { id: string; launch: Launch | null; small: boolean; externalHtml?: string };
const previews = new WeakMap<CanvasSession, Map<string, SavedPreview>>();
const freshPreview = (): SavedPreview => ({ id: crypto.randomUUID(), launch: null, small: false });

function savePreview(
  session: CanvasSession,
  key: string,
  bridge: PreviewBridge,
  next: SavedPreview,
) {
  let tabs = previews.get(session);
  if (!tabs) {
    tabs = new Map();
    previews.set(session, tabs);
  }
  const { id } = next;
  const previous = tabs.get(key);
  tabs.set(key, next);
  if (previous?.id !== id) {
    if (previous) void bridge.preview?.({ kind: "close", id: previous.id }).catch(() => {});
    session.onPreviewClose(key, () => {
      if (tabs.get(key)?.id !== id) return;
      tabs.delete(key);
      void bridge.preview?.({ kind: "close", id }).catch(() => {});
    });
  }
}

export function LivePreview(props: Props) {
  const { session, html } = props;
  const key = session.tabKey ?? "";
  const initial = useMemo(() => {
    const saved = previews.get(session)?.get(key);
    // Внешний сервер привязан к UUID и отдаёт снимок HTML. Сохраняем его для уже
    // открытого браузера, но не используем для другой версии документа.
    if (saved?.externalHtml !== undefined && saved.externalHtml !== html)
      return { ...freshPreview(), small: saved.small };
    return saved ?? freshPreview();
  }, [session, key, html]);
  // При смене вкладки сбрасываем только состояние интерфейса (выбор, диалог, ошибки).
  return <PreviewTab key={initial.id} {...props} tabKey={key} initial={initial} />;
}

function PreviewTab({
  bridge,
  session,
  busy,
  html,
  stop,
  tabKey: key,
  initial,
}: Props & { tabKey: string; initial: SavedPreview }) {
  const box = useRef<HTMLDivElement>(null);
  const active = useRef<symbol | null>(null);
  const [preview, setPreview] = useState(initial);
  const { id, launch, small } = preview;
  const [pinned, setPinned] = useState<boolean | null>(null);
  const [notice, notify] = useState("");
  const [excerpt, setExcerpt] = useState("");
  const [inspect, select] = useState(false);
  const [quote, ask] = useState("");
  const history = useMemo(() => launch?.history ?? emptyHistory(), [launch]);
  const [assets, allowAssets] = useState(false);
  const [address, edit] = useState(() => currentUrl(history));
  const [error, fail] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [ready, loaded] = useState(false);
  const source = useMemo<PreviewSource | null>(
    () => (html === undefined ? (launch?.source ?? null) : { kind: "html", html }),
    [html, launch],
  );
  const project = source?.kind === "project";
  const site = source?.kind === "site";
  // Смена вкладки может размонтировать компонент до следующего рендера.
  function save(next: SavedPreview) {
    savePreview(session, key, bridge, next);
    setPreview(next);
  }
  useLayoutEffect(() => {
    if (html !== undefined) savePreview(session, key, bridge, preview);
  }, [bridge, html, key, preview, session]);
  const command = useCallback(
    (request: PreviewRequest) => {
      const current = active.current;
      if (!current) return;
      notify("");
      const rejected = () => {
        if (active.current !== current) return;
        if (request.kind === "external" || request.kind === "pin") {
          notify(
            (previous) =>
              previous ||
              (request.kind === "external"
                ? "Не удалось открыть страницу в браузере."
                : "Не удалось изменить закрепление сервера."),
          );
        } else fail((previous) => previous || "Просмотр остановлен. Откройте страницу заново.");
      };
      void bridge.preview?.(request).then((ok) => {
        if (!ok) rejected();
      }, rejected);
    },
    [bridge],
  );

  // Только явная отправка адреса или запуск проекта создают новый просмотр.
  // Ссылки гостя и стрелки не меняют владельца сервера и его разрешения.
  const visit = useCallback(
    (value: string, index?: number) => {
      const base = currentUrl(history);
      if (!active.current || !base || source?.kind === "html") return;
      const url = localUrl(value, base);
      if (!url || url.origin !== new URL(base).origin) return;
      remember(history, url.href, index);
      session.setPosition(key, 0);
      setInvalid(false);
      edit(url.href);
      loaded(false);
      select(false);
      fail("");
      command({ kind: "navigate", id, url: url.href });
    },
    [command, history, id, key, session, source],
  );

  function startProject() {
    setInvalid(false);
    edit("");
    session.setPosition(key, 0);
    save({
      ...preview,
      ...(error ? { id: crypto.randomUUID() } : {}),
      launch: {
        source: { kind: "project", sessionId: session.sessionId },
        history: emptyHistory(),
      },
    });
  }
  function openSite(url: URL, resources: boolean) {
    const previous = currentUrl(history);
    const sites = previous && new URL(previous).origin === url.origin ? history : emptyHistory();
    if (previous !== url.href) session.setPosition(key, 0);
    remember(sites, url.href);
    setInvalid(false);
    edit(url.href);
    save({
      ...preview,
      launch: { source: { kind: "site", url: url.href, assets: resources }, history: sites },
    });
  }
  function submit() {
    if (project || html !== undefined || (site && !ready && !error)) return;
    const url = localUrl(address);
    if (!url) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (
      site &&
      !error &&
      currentUrl(history) &&
      url.origin === new URL(currentUrl(history)).origin
    ) {
      if (url.href === currentUrl(history)) reload();
      else visit(url.href);
    } else {
      // Разрешение на ресурсы действует только для выбранного сервера.
      const sameOrigin = source?.kind === "site" && new URL(source.url).origin === url.origin;
      openSite(url, source?.kind === "site" ? sameOrigin && !!source.assets : assets);
    }
  }
  function finish() {
    active.current = null;
    previews.get(session)?.delete(key);
    void bridge.preview?.({ kind: html === undefined ? "stop" : "close", id }).catch(() => {});
    session.setPosition(key, 0);
    if (html !== undefined) {
      stop?.();
      return;
    }
    setPreview(freshPreview());
    fail("");
    setInvalid(false);
    allowAssets(false);
    edit("");
    ask("");
  }
  function reload() {
    setExcerpt("");
    if (error && project) return startProject();
    if (error && source?.kind === "site")
      return openSite(new URL(currentUrl(history)), !!source.assets);
    fail("");
    loaded(false);
    select(false);
    command({ kind: "reload", id });
  }

  useLayoutEffect(() => {
    const node = box.current;
    if (!node || !source) return;
    if (!bridge.preview || !bridge.onPreview) {
      fail("Просмотр недоступен.");
      return;
    }
    // Один UUID переживает несколько эффектов. Поздний ответ старого open уже не актуален.
    const current = Symbol();
    active.current = current;
    const isCurrent = () =>
      active.current === current && previews.get(session)?.get(key)?.id === id;
    setExcerpt("");
    setPinned(null);
    notify("");
    let sent = false,
      last = "",
      frame = 0;
    loaded(false);
    select(false);
    fail("");
    const off = bridge.onPreview((ev) => {
      if (!sent || ev.id !== id || !isCurrent()) return;
      switch (ev.kind) {
        case "server":
          setPinned(ev.owned ? ev.pinned : null);
          break;
        case "notice":
          notify(ev.message);
          break;
        case "ready": {
          if (source.kind !== "html" && ev.url) {
            const url = localUrl(ev.url);
            const previous = currentUrl(history);
            if (url) {
              if (previous && url.origin !== new URL(previous).origin) {
                // После пересборки main может выдать проекту другой порт.
                if (source.kind !== "project") {
                  fail("Адрес сайта изменился. Введите новый адрес вручную.");
                  return;
                }
                history.urls = [];
                history.index = -1;
              }
              remember(history, url.href, history.index < 0 ? undefined : history.index);
              edit(url.href);
            }
          }
          fail("");
          loaded(true);
          break;
        }
        case "navigate":
          visit(ev.url);
          break;
        case "error":
          loaded(false);
          setPinned(null);
          select(false);
          fail(ev.message);
          break;
        case "scroll":
          session.setPosition(key, ev.scrollY);
          break;
        case "quote":
          if (source.kind === "html") setExcerpt(ev.text);
          break;
        case "selected": {
          select(false);
          const url = source.kind === "site" ? currentUrl(history) : "";
          ask(`${ev.label} · ${ev.selector}${url ? `\n${url}` : ""}`);
          break;
        }
        default:
          assertNever(ev);
      }
    });
    const layout = () => {
      frame = 0;
      if (!isCurrent()) return;
      const rect = node.getBoundingClientRect();
      const covered =
        node.querySelector(".live-feedback") ||
        node.closest("[inert]") ||
        document.querySelector(
          '[aria-modal="true"],dialog[open],.settings-layer,.menu,.workshop[data-dragging="true"]',
        );
      const bounds: PreviewBounds | null =
        covered || rect.width < 2 || rect.height < 2
          ? null
          : { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
      const signature = JSON.stringify(bounds);
      if (signature === last) return;
      last = signature;
      let request: PreviewRequest;
      if (!sent) {
        if (!bounds) return;
        sent = true;
        request = {
          kind: "open",
          id,
          bounds,
          scrollY: session.position(key),
          source: source.kind === "site" ? { ...source, url: currentUrl(history) } : source,
        };
      } else request = { kind: "bounds", id, bounds };
      void bridge.preview?.(request).then(
        (ok) => {
          if (!ok && isCurrent() && request.kind === "open")
            fail(
              (previous) =>
                previous ||
                (source.kind === "site"
                  ? addressHint
                  : source.kind === "project"
                    ? "Не удалось запустить проект."
                    : "Не удалось открыть HTML в изолированном окне."),
            );
        },
        () => {
          if (isCurrent()) fail((previous) => previous || "Просмотр недоступен.");
        },
      );
    };
    const queue = () => {
      if (!frame) frame = requestAnimationFrame(layout);
    };
    const resize = new ResizeObserver(queue);
    resize.observe(node);
    resize.observe(node.parentElement ?? node);
    const modals = new MutationObserver(queue);
    modals.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["inert", "open", "aria-modal", "data-dragging"],
    });
    window.addEventListener("resize", queue);
    document.addEventListener("scroll", queue, true);
    document.addEventListener("transitionend", queue);
    queue();
    return () => {
      const park = sent && isCurrent();
      active.current = null;
      window.removeEventListener("resize", queue);
      document.removeEventListener("scroll", queue, true);
      document.removeEventListener("transitionend", queue);
      cancelAnimationFrame(frame);
      modals.disconnect();
      resize.disconnect();
      off();
      if (park) void bridge.preview?.({ kind: "park", id }).catch(() => {});
    };
  }, [bridge, history, id, key, session, source, visit]);

  function addressField(start: boolean) {
    return (
      <div className="live-location">
        <Icon name="shield" size={16} />
        <input
          aria-label="Адрес локальной страницы"
          aria-invalid={invalid}
          placeholder={project ? "Запускаю проект…" : "http://localhost:5173/"}
          autoComplete="off"
          spellCheck={false}
          title={project ? "Адрес запущенного проекта" : "Локальный адрес с портом"}
          readOnly={project}
          value={address}
          maxLength={4096}
          onChange={(e) => {
            edit(e.currentTarget.value);
            setInvalid(false);
          }}
        />
        {!project && (
          <button
            type="submit"
            className="live-go"
            title="Открыть"
            aria-label="Открыть"
            disabled={!address.trim() || (!start && !ready && !error)}
          >
            {start && "Открыть"}
            <Glyph name="open" />
          </button>
        )}
      </div>
    );
  }

  if (!source)
    return (
      <div className="live-start">
        <div className="live-options">
          <h2>Локальный сайт</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <p>Укажите адрес запущенного сервера на localhost или 127.0.0.1 и номер порта.</p>
            {addressField(true)}
            {invalid && <p role="alert">{addressHint}</p>}
            <label className="live-assets">
              <input
                type="checkbox"
                checked={assets}
                onChange={(event) => allowAssets(event.currentTarget.checked)}
              />
              Загрузить ресурсы сайта
            </label>
            <p className="live-note">
              Разрешить CSS, JavaScript и изображения с этого же адреса и порта.
            </p>
          </form>
          <div className="live-project">
            <button
              className="live-launch"
              type="button"
              onClick={startProject}
              disabled={!session.sessionId}
            >
              <Glyph name="play" />
              Запустить проект
            </button>
            <p>
              После подтверждения Luna соберёт Vite-проект в корне папки чата. Зависимости должны
              быть установлены локально.
            </p>
            <p className="live-note">{projectHint}</p>
          </div>
        </div>
      </div>
    );

  return (
    <>
      <div className="live-chrome">
        <form
          className="live-controls"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {html === undefined &&
            ([-1, 1] as const).map((step) => {
              const index = history.index + step;
              const target = history.urls[index];
              return (
                <Tool
                  key={step}
                  icon={step === 1 ? "forward" : "back"}
                  label={step === 1 ? "Вперёд" : "Назад"}
                  disabled={!ready || !!error || !target}
                  onClick={() => {
                    if (target) visit(target, index);
                  }}
                />
              );
            })}
          <Tool
            icon="reload"
            label="Обновить"
            title={
              project ? (error ? "Запустить заново" : "Обновить и пересобрать проект") : "Обновить"
            }
            disabled={!ready && !error}
            onClick={reload}
          />
          {html === undefined ? (
            addressField(false)
          ) : excerpt && ready && !error && !inspect ? (
            <button
              type="button"
              className="live-excerpt live-tool"
              title="Обсудить выделенный текст с Luna"
              onClick={() => ask(excerpt)}
            >
              С Luna
            </button>
          ) : (
            <span className="live-kind">HTML · Без сети</span>
          )}
          <div className="live-actions">
            <Tool
              icon={small ? "desktop" : "phone"}
              label={small ? "Во всю ширину" : "Телефон"}
              pressed={small}
              title={small ? "Во всю ширину" : "Телефон · до 375 пикселей"}
              onClick={() => save({ ...preview, small: !small })}
            />
            <Tool
              icon="inspect"
              label={inspect ? "Отменить выбор" : "Выбрать элемент"}
              pressed={inspect}
              disabled={!ready || !!error}
              onClick={() => {
                setExcerpt("");
                select(!inspect);
                command({ kind: "inspect", id, enabled: !inspect });
              }}
            />
            <Tool
              icon="external"
              label="Открыть в браузере"
              title={
                html === undefined
                  ? "Открыть в браузере"
                  : "Открыть в браузере через локальный сервер Luna"
              }
              disabled={!ready || !!error}
              onClick={() => {
                if (html !== undefined) save({ ...preview, externalHtml: html });
                command({ kind: "external", id });
              }}
            />
            {pinned !== null && (
              <Tool
                icon="pin"
                label={pinned ? "Открепить сервер" : "Закрепить сервер"}
                pressed={pinned}
                onClick={() => command({ kind: "pin", id })}
              />
            )}
            {(stop || html === undefined) && (
              <Tool
                icon="stop"
                label="Остановить"
                title={
                  project
                    ? "Остановить сервер проекта"
                    : site
                      ? "Остановить просмотр, оставив сервер запущенным"
                      : "Остановить интерактивный просмотр"
                }
                onClick={finish}
              />
            )}
          </div>
        </form>
        {invalid && <p role="alert">{addressHint}</p>}
        {notice && (
          <div className="live-notice">
            <span role="status">{notice}</span>
            <Tool icon="dismiss" label="Скрыть сообщение" onClick={() => notify("")} />
          </div>
        )}
      </div>
      <div className="live-surface" data-mobile={small} ref={box}>
        {error ? (
          <div className="live-feedback">
            <p role="alert">{error}</p>
            {project && (
              <button className="live-launch" type="button" onClick={startProject}>
                <Glyph name="play" />
                Запустить заново
              </button>
            )}
          </div>
        ) : (
          !ready && <span role="status">{project ? "Готовлю проект…" : "Открываю страницу…"}</span>
        )}
      </div>
      {quote && (
        <AskSelection
          quote={quote}
          session={session}
          busy={busy}
          close={() => ask("")}
          {...(project ? { source: "Локальная сборка проекта" } : {})}
        />
      )}
    </>
  );
}
