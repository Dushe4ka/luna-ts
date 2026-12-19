import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { isPreviewAdmin, type PreviewHours } from "../shared/preview.ts";
import { PreviewServers } from "./preview-servers.ts";

export { PROJECT_IDLE_MS } from "./preview-servers.ts";

import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, WebContentsView } from "electron";
import {
  isPreviewRequest,
  PREVIEW_IPC,
  type PreviewBounds,
  type PreviewEvent,
  type PreviewSource,
} from "../shared/preview.ts";
import { type Indicator, inspector } from "./preview-inspector.ts";
import { isolate, PREVIEW_URL, preferences, prepareGuest, siteResource } from "./preview-policy.ts";
import { loadSite, siteAddress } from "./preview-site.ts";

type Desktop = {
  WebContentsView: typeof WebContentsView;
  session: Pick<typeof import("electron").session, "fromPartition">;
  ipcMain: Pick<IpcMain, "handle">;
  window(): BrowserWindow | null;
  trusted(event: IpcMainInvokeEvent): boolean;
  colors: Indicator;
  devOrigin: string | null;
  confirmProject(
    window: BrowserWindow,
    sessionId: string,
    signal: AbortSignal,
    root: string,
  ): Promise<void>;
  startProject(
    root: string,
    signal: AbortSignal,
    onExit: () => void,
    onActivity: () => void,
    save: (data: Uint8Array) => void,
  ): Promise<URL>;
  hourMs?: number;
  sleepMs?: number;
  hours?: unknown;
  projectRoot(window: BrowserWindow, sessionId: string, signal: AbortSignal): Promise<string>;
  saveHours(hours: PreviewHours): void;
  openExternal(url: string): Promise<void>;
  serveHtml(
    html: string,
    signal: AbortSignal,
    onExit: () => void,
    onActivity: () => void,
  ): Promise<URL>;
  resumeProject(
    data: Uint8Array,
    signal: AbortSignal,
    onExit: () => void,
    onActivity: () => void,
  ): Promise<URL>;
  loadPage?: typeof loadSite;
};

type Preview = {
  event: IpcMainInvokeEvent;
  window: BrowserWindow;
  id: string;
  source: PreviewSource;
  bounds: PreviewBounds | null;
  top: number;
  inspecting: boolean;
  abort: AbortController;
  partition: string;
  sleep?: ReturnType<typeof setTimeout>;
  frozen?: boolean;
  expired?: boolean;
  suspended?: boolean;
  site?: URL;
  view?: WebContentsView;
  inspect?: ReturnType<typeof inspector>;
  release?: () => void;
  unwatch?: () => void;
};

export function pageLink(site: URL, href: string, reserved: ReadonlySet<number>): URL | null {
  if (!href || href.length > 4096 || /[\\?#\p{Cc}]/u.test(href)) return null;
  try {
    const url = siteAddress(new URL(href, site).href, reserved);
    return url &&
      url.origin === site.origin &&
      (url.pathname.endsWith("/") || /\.html?$/i.test(url.pathname))
      ? url
      : null;
  } catch {
    return null;
  }
}

export function fitBounds(bounds: PreviewBounds, width: number, height: number, zoom: number) {
  const x = Math.max(0, Math.round(bounds.x * zoom));
  const y = Math.max(0, Math.round(bounds.y * zoom));
  const right = Math.min(width, Math.round((bounds.x + bounds.width) * zoom));
  const bottom = Math.min(height, Math.round((bounds.y + bounds.height) * zoom));
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

function position(p: Preview) {
  const { view, window, bounds } = p;
  if (!view || view.webContents.isDestroyed()) return;
  const { width, height } = window.getContentBounds();
  const rect = bounds && fitBounds(bounds, width, height, window.webContents.getZoomFactor());
  if (rect) view.setBounds(rect);
  view.setVisible(Boolean(rect && p.inspect));
}

/** По одному гостю на сохранённую вкладку, без разделения их протокольных сессий. */
export function registerPreview(desktop: Desktop) {
  const partitions = Array.from({ length: 3 }, () => `preview-${randomUUID()}`);
  const tabs = new Map<string, Preview>();
  const stoppedTabs = new Set<string>();
  let active: Preview | undefined;
  let serverKnown = false;
  const reserved = new Set<number>();
  if (desktop.devOrigin) reserved.add(Number(new URL(desktop.devOrigin).port));
  const servers = new PreviewServers({
    hours: desktop.hours,
    ...(desktop.hourMs !== undefined ? { hourMs: desktop.hourMs } : {}),
    stopped(key, users, reason) {
      for (const id of users) {
        if (reason === "stop" && key.startsWith("project:")) stoppedTabs.add(id);
        const p = tabs.get(id);
        if (!p) continue;
        if (p.source.kind === "html") {
          serverState(p);
          continue;
        }
        if (reason === "idle" && p !== active) {
          dispose(p);
          continue;
        }
        if (reason === "idle" && (p.suspended || hidden(p))) {
          p.expired = true;
          dropView(p);
          continue;
        }
        fail(
          p,
          reason === "idle"
            ? "Срок бездействия истёк. Обновите просмотр."
            : reason === "replace"
              ? "Сборка обновлена. Откройте просмотр заново."
              : "Сервер предпросмотра остановлен.",
        );
      }
    },
  });

  function owns(p: Preview) {
    return (
      tabs.get(p.id) === p &&
      desktop.window() === p.window &&
      !p.window.isDestroyed() &&
      !p.event.sender.isDestroyed() &&
      desktop.trusted(p.event) &&
      p.event.senderFrame === p.window.webContents.mainFrame
    );
  }
  function hidden(p: Preview) {
    return active !== p || !p.window.isVisible() || p.window.isMinimized();
  }
  function send(p: Preview, event: PreviewEvent) {
    if (active === p && owns(p)) p.event.senderFrame?.send(PREVIEW_IPC.event, event);
  }
  function serverState(p: Preview) {
    const e = servers.byUser(p.id);
    send(p, { kind: "server", id: p.id, pinned: e?.pinned ?? false, owned: !!e?.url });
  }
  function ready(p: Preview) {
    send(p, { kind: "ready", id: p.id, ...(p.site ? { url: p.site.href } : {}) });
    serverState(p);
  }
  function dropView(p: Preview) {
    clearTimeout(p.sleep);
    p.abort.abort();
    const { view, window } = p;
    if (view) {
      if (!window.isDestroyed()) window.contentView.removeChildView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    }
    p.release?.();
    delete p.view;
    delete p.release;
    delete p.inspect;
  }
  function dispose(p: Preview) {
    if (tabs.get(p.id) !== p) return;
    if (active === p) active = undefined;
    tabs.delete(p.id);
    p.unwatch?.();
    dropView(p);
  }
  function close() {
    for (const p of tabs.values()) dispose(p);
    servers.close();
    stoppedTabs.clear();
  }
  function fail(p: Preview, reason?: string) {
    if (tabs.get(p.id) !== p || p.abort.signal.aborted) return;
    dropView(p);
    servers.release(p.id);
    send(p, {
      kind: "error",
      id: p.id,
      message:
        reason ??
        (p.source.kind === "site"
          ? "Не удалось открыть локальную HTML-страницу. Проверьте адрес, порт и доступность сайта."
          : "Не удалось запустить страницу или она перестала отвечать."),
    });
  }
  function lifecycle(p: Preview, state: "frozen" | "active") {
    const guest = p.view?.webContents;
    if (!guest || guest.isDestroyed()) return;
    void guest.debugger.sendCommand("Page.setWebLifecycleState", { state }).catch(() => {
      if (p.frozen && state === "frozen" && p !== active) dispose(p);
      if (state === "active" && active === p) fail(p);
    });
  }
  function visibility(p: Preview, hide = hidden(p)) {
    if (hide) {
      p.view?.setVisible(false);
      if (!p.sleep && !p.frozen && p.inspect) {
        p.sleep = setTimeout(
          () => {
            delete p.sleep;
            if (hidden(p) && p.inspect) {
              p.frozen = true;
              lifecycle(p, "frozen");
            }
          },
          desktop.sleepMs ?? 30 * 60000,
        );
      }
      return;
    }
    clearTimeout(p.sleep);
    delete p.sleep;
    if (p.frozen) {
      p.frozen = false;
      lifecycle(p, "active");
    }
    position(p);
  }
  function park(p: Preview) {
    if (active !== p) return;
    active = undefined;
    p.bounds = null;
    if (p.inspecting) void p.inspect?.enable(false).catch(() => fail(p));
    p.inspecting = false;
    visibility(p, true);
  }

  async function launch(p: Preview, site: URL | null, rebuild: boolean) {
    const { signal } = p.abort;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const owner = p.window.webContents;
    const resize = () => visibility(p);
    const suspend = () => {
      p.suspended = true;
      visibility(p, true);
    };
    const restore = () => {
      if (active !== p || hidden(p)) return;
      servers.sweep();
      p.suspended = false;
      if (p.expired) {
        open(p.event, p.window, p.id, p.source, p.bounds, p.top);
        return;
      }
      servers.touch(p.id);
      resize();
    };
    owner.on("did-start-loading", close);
    owner.on("render-process-gone", close);
    owner.on("destroyed", close);
    p.window.on("resize", resize);
    p.window.on("hide", suspend);
    p.window.on("minimize", suspend);
    p.window.on("show", restore);
    p.window.on("restore", restore);
    p.window.on("closed", close);
    signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
    p.unwatch = () => {
      owner.off("did-start-loading", close);
      owner.off("render-process-gone", close);
      owner.off("destroyed", close);
      p.window.off("resize", resize);
      p.window.off("hide", suspend);
      p.window.off("minimize", suspend);
      p.window.off("show", restore);
      p.window.off("restore", restore);
      p.window.off("closed", close);
    };
    const running = () => {
      if (!owns(p)) dispose(p);
      return !signal.aborted;
    };
    if (p.source.kind === "project" && !site) {
      const sessionId = p.source.sessionId;
      try {
        const root = await desktop.projectRoot(p.window, sessionId, signal);
        if (!running()) return;
        const key = `project:${root}`;
        const cache = !rebuild && servers.cached(key, p.id);
        // Отказ от пересборки не должен закрывать работающий URL в другом окне.
        if (rebuild) {
          try {
            await desktop.confirmProject(p.window, sessionId, signal, root);
          } catch (err) {
            const previous = servers.byUser(p.id);
            if (!running() || previous?.key !== key || !previous.url) throw err;
            send(p, {
              id: p.id,
              kind: "notice",
              message: "Пересборка отменена. Открыта предыдущая версия.",
            });
            site = previous.url;
          }
          if (!running()) return;
        }
        site ??= await servers.use(
          p.id,
          key,
          basename(root) || "Проект",
          async (stop, exit, touch, save) => {
            if (cache) return desktop.resumeProject(cache, stop, exit, touch);
            if (!rebuild) await desktop.confirmProject(p.window, sessionId, stop, root);
            if (stop.aborted) throw new Error("Запуск отменён.");
            return desktop.startProject(root, stop, exit, touch, save);
          },
          rebuild,
        );
      } catch (err) {
        return fail(p, err instanceof Error ? err.message : "Не удалось запустить проект.");
      }
      if (!running()) return;
      if (!serverKnown || !siteAddress(site.href, reserved)) return fail(p);
    }
    timeout = setTimeout(() => fail(p), 15_000);
    if (site) p.site = site;
    const html =
      p.source.kind === "html"
        ? p.source.html
        : site && (await (desktop.loadPage ?? loadSite)(site, signal));
    if (html === null || !running()) return;
    const session = desktop.session.fromPartition(p.partition, { cache: false });
    const view = new desktop.WebContentsView({ webPreferences: preferences(session) });
    p.view = view;
    const guest = view.webContents;
    const failed = () => fail(p);
    guest.once("unresponsive", failed);
    guest.once("render-process-gone", failed);
    guest.once("destroyed", failed);
    guest.debugger.once("detach", failed);
    // Идентификатор гостя и одноразовый адрес меняются даже при перезагрузке.
    const assets =
      site && (p.source.kind === "project" || (p.source.kind === "site" && p.source.assets))
        ? { site, signal }
        : undefined;
    const resource = assets
      ? siteResource(assets.site, randomUUID())
      : `${PREVIEW_URL}?document=${randomUUID()}`;
    p.release = isolate(session, guest, html, resource, assets);
    position(p);
    p.window.contentView.addChildView(view);
    await prepareGuest(guest);
    if (!running()) return;
    const tools = inspector(guest);
    await tools.install(desktop.colors, p.source.kind === "html");
    if (!running()) return;
    await guest.loadURL(resource);
    if (!running()) return;
    await tools.connect(p.top);
    if (!running()) return;
    clearTimeout(timeout);
    const activity = () => {
      if (active === p) servers.touch(p.id);
    };
    guest.on("before-input-event", activity);
    guest.on("before-mouse-event", activity);
    signal.addEventListener(
      "abort",
      () => {
        guest.off("before-input-event", activity);
        guest.off("before-mouse-event", activity);
      },
      { once: true },
    );
    p.inspect = tools;
    if (p.inspecting) await tools.enable(true);
    if (!running()) return;
    visibility(p);
    ready(p);
    while (running()) {
      const { scrollY, selected, link, quote } = await tools.next();
      if (!running()) return;
      if (scrollY !== undefined && p.top !== scrollY) {
        p.top = scrollY;
        send(p, { id: p.id, kind: "scroll", scrollY });
      }
      if (quote !== undefined && p.source.kind === "html" && p.bounds && !p.inspecting)
        send(p, { id: p.id, kind: "quote", text: quote });
      if (link && p.bounds && site && !p.inspecting && assets) {
        const target = pageLink(site, link, reserved);
        if (target) send(p, { id: p.id, kind: "navigate", url: target.href });
      }
      if (p.inspecting && selected && p.bounds) {
        p.inspecting = false;
        send(p, { id: p.id, kind: "selected", ...selected });
      }
    }
  }

  function matches(p: Preview, source: PreviewSource) {
    if (source.kind === "html") return p.source.kind === "html" && p.source.html === source.html;
    if (source.kind === "project")
      return p.source.kind === "project" && p.source.sessionId === source.sessionId;
    return (
      p.source.kind === "site" &&
      p.source.assets === source.assets &&
      (p.source.url === source.url || p.site?.href === source.url)
    );
  }
  function open(
    event: IpcMainInvokeEvent,
    window: BrowserWindow,
    id: string,
    source: PreviewSource,
    bounds: PreviewBounds | null,
    top: number,
    destination?: URL,
    reload = false,
    gesture = true,
  ) {
    servers.sweep();
    const old = tabs.get(id);
    const site =
      destination ??
      (source.kind === "site" && serverKnown ? siteAddress(source.url, reserved) : null);
    if ((source.kind === "site" && !site) || (source.kind === "project" && !serverKnown))
      return false;
    const same = old && matches(old, source);
    if (!gesture && source.kind !== "html" && !same && !servers.byUser(id)) return false;
    if (source.kind === "project" && stoppedTabs.has(id) && !reload) {
      event.senderFrame?.send(PREVIEW_IPC.event, {
        kind: "error",
        id,
        message: "Сервер остановлен. Обновите просмотр для запуска.",
      });
      return false;
    }
    stoppedTabs.delete(id);
    if (active && active !== old) park(active);
    if (old) {
      if (!reload && !destination && same && !old.abort.signal.aborted && owns(old)) {
        active = old;
        tabs.delete(id);
        tabs.set(id, old);
        old.event = event;
        old.bounds = bounds;
        old.suspended = hidden(old);
        servers.touch(id);
        visibility(old);
        if (old.inspect) ready(old);
        return true;
      }
      dispose(old);
      if (!same && !destination) servers.release(id);
    }
    if (tabs.size >= partitions.length) {
      const victim = tabs.values().next().value;
      if (victim) dispose(victim);
    }
    const partition = partitions.find(
      (key) => ![...tabs.values()].some((t) => t.partition === key),
    );
    if (!partition) return false;
    const p: Preview = {
      event,
      window,
      id,
      source,
      bounds,
      top,
      partition,
      inspecting: false,
      abort: new AbortController(),
    };
    tabs.set(id, p);
    active = p;
    void launch(p, site, reload).catch(() => fail(p));
    return true;
  }

  function authorize(event: IpcMainInvokeEvent) {
    const w = desktop.window();
    return w &&
      !w.isDestroyed() &&
      desktop.trusted(event) &&
      event.senderFrame === w.webContents.mainFrame
      ? w
      : null;
  }

  async function external(url: URL, id?: string) {
    if (!serverKnown || !siteAddress(url.href, reserved)) throw new Error("Недоступный адрес");
    await desktop.openExternal(url.href);
    if (id) servers.markExternal(id);
  }

  function toggle(id: string) {
    servers.pin(id);
    if (active) serverState(active);
  }

  desktop.ipcMain.handle(PREVIEW_IPC.admin, async (event, action: unknown) => {
    if (!authorize(event)) throw new Error("Нет доступа");
    servers.sweep();
    if (action !== undefined) {
      if (!isPreviewAdmin(action)) throw new Error("Неизвестная команда");
      if (action.kind === "timeout") {
        desktop.saveHours(action.hours);
        servers.setHours(action.hours);
      } else if (action.kind === "stop") servers.stop(action.id);
      else if (action.kind === "pin") toggle(action.id);
      else {
        const e = servers.byId(action.id);
        if (!e?.url) throw new Error("Сервер остановлен");
        await external(e.url, e.id);
      }
    }
    return servers.status();
  });

  async function browse(p: Preview) {
    try {
      let url = p.site;
      if (p.source.kind === "html") {
        const html = p.source.html;
        url = await servers.use(p.id, `html:${p.id}`, "HTML на холсте", (signal, exit, touch) =>
          desktop.serveHtml(html, signal, exit, touch),
        );
        if (!owns(p)) return;
        serverState(p);
      }
      if (!url) throw new Error();
      await external(url, servers.byUser(p.id)?.id);
    } catch {
      send(p, {
        id: p.id,
        kind: "notice",
        message: "Не удалось открыть страницу в браузере. Проверьте список серверов в настройках.",
      });
    }
  }

  desktop.ipcMain.handle(PREVIEW_IPC.request, (event, request: unknown, gesture = true) => {
    const window = authorize(event);
    if (!window || !isPreviewRequest(request)) return false;
    const { id } = request;
    if (request.kind === "open")
      return open(
        event,
        window,
        id,
        request.source,
        request.bounds,
        request.scrollY ?? 0,
        undefined,
        false,
        gesture,
      );
    const p = tabs.get(id);
    if (p && !owns(p)) return false;
    if (request.kind === "close" || request.kind === "stop") {
      const e = servers.byUser(id);
      servers.forget(id);
      const stopped = stoppedTabs.delete(id);
      if (!p && !e) return stopped;
      if (p) dispose(p);
      if (request.kind === "stop" && e) servers.stop(e.id);
      else servers.release(id);
      stoppedTabs.delete(id);
      return true;
    }
    if (!p || p !== active) return false;
    if (request.kind === "park") park(p);
    else if (request.kind === "external") {
      if (!p.inspect || hidden(p)) return false;
      void browse(p);
    } else if (request.kind === "pin") {
      const e = servers.byUser(id);
      if (e) toggle(e.id);
    } else if (request.kind === "navigate") {
      if (!p.site || !p.inspect || !serverKnown || p.abort.signal.aborted) return false;
      const target = siteAddress(request.url, reserved);
      if (!target || target.origin !== p.site.origin) return false;
      const source = p.source.kind === "site" ? { ...p.source, url: target.href } : p.source;
      return open(event, window, id, source, p.bounds, 0, target);
    } else if (request.kind === "reload")
      return open(event, window, id, p.source, p.bounds, p.top, undefined, true);
    else if (request.kind === "bounds") {
      p.bounds = request.bounds;
      visibility(p);
    } else if (request.kind === "inspect") {
      if (p.abort.signal.aborted) return false;
      p.inspecting = request.enabled;
      void p.inspect?.enable(request.enabled).catch(() => fail(p));
    }
    return true;
  });

  return {
    close,
    serverChanged(origin: string | null) {
      serverKnown = origin !== null;
      if (origin) reserved.add(Number(new URL(origin).port || 80));
      for (const p of tabs.values()) {
        if (p.source.kind === "html") continue;
        if (!serverKnown || (p.site && !siteAddress(p.site.href, reserved))) fail(p);
      }
    },
  };
}
