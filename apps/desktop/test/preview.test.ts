import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import { runInNewContext } from "node:vm";
import type { IpcMainInvokeEvent, Session, WebContents } from "electron";
import { fitBounds, PROJECT_IDLE_MS, pageLink, registerPreview } from "../src/main/preview.ts";
import { indicatorColors, selection } from "../src/main/preview-inspector.ts";
import {
  isolate,
  PREVIEW_CSP,
  PREVIEW_URL,
  preferences,
  prepareGuest,
} from "../src/main/preview-policy.ts";
import { loadSite, siteAddress } from "../src/main/preview-site.ts";
import {
  isPreviewRequest,
  MAX_PREVIEW_HTML,
  PREVIEW_IPC,
  type PreviewEvent,
  type PreviewStatus,
} from "../src/shared/preview.ts";

test("Переход только между страницами разрешённого локального сайта", () => {
  const url = new URL("http://127.0.0.1:4123/post/a.html");
  const blocked = new Set([3000]);
  expect(pageLink(url, "../index.html", blocked)?.href).toBe("http://127.0.0.1:4123/index.html");
  for (const path of [
    "//127.0.0.1:4124/",
    "http://localhost:3000/",
    "https://example.com/",
    "javascript:alert(1)",
    "/.env",
    "/api",
    "/a.html?token=x",
    "/file.js",
  ])
    expect(pageLink(url, path, blocked)).toBeNull();
});
const id = crypto.randomUUID();
const bounds = { x: 20.4, y: 40, width: 600, height: 350 };
const open = { kind: "open", id, bounds, source: { kind: "html", html: "<script>1</script>" } };
const tokens = readFileSync(
  new URL("../src/renderer/src/styles/tokens.css", import.meta.url),
  "utf8",
);

describe("Контракт предпросмотра", () => {
  test("ограниченный набор сообщений без произвольного кода в командах управления", () => {
    for (const request of [
      open,
      { ...open, scrollY: 25 },
      { ...open, source: { kind: "project", sessionId: "a-b_1" } },
      { ...open, source: { kind: "site", url: "http://localhost:3210/", assets: true } },
      { kind: "navigate", id, url: "http://localhost:3210/next.html" },
      { kind: "bounds", id, bounds: null },
      { id, kind: "inspect", enabled: false },
      { id, kind: "reload" },
      { id, kind: "close" },
    ])
      expect(isPreviewRequest(request)).toBe(true);
    for (const request of [
      null,
      "open",
      { ...open, id: "other" },
      { ...open, scrollY: NaN },
      { ...open, bounds: { ...bounds, width: Infinity } },
      { ...open, source: { kind: "html", html: " ".repeat(MAX_PREVIEW_HTML + 1) } },
      { ...open, source: { kind: "site", url: 42 } },
      { ...open, source: { kind: "project", sessionId: "../../foo" } },
      { ...open, source: { kind: "project", sessionId: "a", root: "/tmp" } },
      { ...open, source: { kind: "site", url: "http://localhost:1234", assets: 1 } },
      { kind: "navigate", id, url: "http://localhost:1234", headers: {} },
      { ...open, source: { ...open.source, preload: "file:" } },
      { id, kind: "reload", js: "evil()" },
      { id, kind: "inspect", enabled: 1 },
      { id, kind: "execute" },
    ]) {
      expect(isPreviewRequest(request)).toBe(false);
    }
  });

  test("границы в DIP учитывают zoom и обрезаются по окну", () => {
    expect(fitBounds(bounds, 800, 600, 1.5)).toEqual({ x: 31, y: 60, width: 769, height: 525 });
    expect(fitBounds({ ...bounds, x: -12 }, 900, 500, 1)).toEqual({
      x: 0,
      y: 40,
      width: 588,
      height: 350,
    });
    expect(fitBounds(bounds, 20, 10, 1)).toBeNull();
  });

  test("выбор отдаёт только путь и тип элемента", () => {
    expect(
      selection({ path: [2, 3], tag: "input", id: "secret", label: "secret", value: "secret" }),
    ).toEqual({
      selector: ":root > :nth-child(2) > input:nth-child(3)",
      label: "Поле ввода",
    });
    expect(selection({ path: [2], tag: "api-key" })).toEqual({
      selector: ":root > :nth-child(2)",
      label: "Элемент",
    });
    expect(selection({ path: ["body"], tag: "body" })).toBeNull();
    expect(selection({ path: Array(65).fill(1), tag: "input" })).toBeNull();
    const colors = indicatorColors(tokens);
    expect(colors.dark).not.toBe(colors.light);
  });
});

test("локальный сайт требует явного порта и известного адреса Luna", () => {
  const reserved = new Set([8090, 5173]);
  expect(siteAddress("http://localhost:8080/report", reserved)?.pathname).toBe("/report");
  expect(siteAddress("http://127.0.0.1:3000", reserved)?.host).toBe("127.0.0.1:3000");
  expect(siteAddress("http://localhost:3000", new Set())).toBeNull();
  for (const url of [
    "https://localhost:8080",
    "http://localhost",
    "http://localhost:80",
    "http://localhost:8090",
    "http://127.0.0.1:8090",
    "http://localhost:5173",
    "http://localhost:65536",
    "http://localhost:8090@localhost:8080",
    "http://127.1:8080",
    "http://[::1]:8080",
    "http://0x7f000001:3000",
    "http://127.0.0.1.invalid:8080",
    "file:///tmp/doc",
    "http://user:password@localhost:3000",
    "http://localhost:3000//evil.example/",
    "http://localhost:3000/?token=secret",
    "http://localhost:3000/#secret",
    "http://localhost:3000/\n",
  ]) {
    expect(siteAddress(url, reserved)).toBeNull();
  }
});

test("GET закреплён за IPv4 без cookie и редиректов, лимит проверяется по телу", async () => {
  const site = new URL("http://localhost:3000/report");
  const controller = new AbortController();
  function read(statusCode: number, contentType: string, data: Buffer) {
    let calls = 0;
    return loadSite(site, controller.signal, (options, receive) => {
      expect(++calls).toBe(1);
      expect(options).toMatchObject({
        hostname: "127.0.0.1",
        port: 3000,
        agent: false,
        path: "/report",
      });
      expect(options.headers).toEqual({
        Host: "localhost:3000",
        Accept: "text/html",
        "Accept-Encoding": "identity",
      });
      const response = Object.assign(new EventEmitter(), {
        statusCode,
        headers: { "content-type": contentType, location: "http://localhost:8090/" },
        destroy(error?: Error) {
          if (error) response.emit("error", error);
        },
      });
      receive(response as unknown as IncomingMessage);
      response.emit("data", data);
      response.emit("end");
      return new EventEmitter() as ClientRequest;
    });
  }
  const page = Buffer.from("<h1>Привет</h1>");
  expect(await read(200, "text/html; charset=utf-8", page)).toBe(page.toString());
  await expect(read(302, "text/html", page)).rejects.toThrow();
  await expect(read(200, "text/plain", page)).rejects.toThrow();
  await expect(read(200, "text/html", Buffer.alloc(MAX_PREVIEW_HTML + 1))).rejects.toThrow();
});

function mockSession() {
  let before: Parameters<Electron.WebRequest["onBeforeRequest"]>[0];
  let handle: Parameters<Electron.Protocol["handle"]>[1] | null = null;
  const instance = Object.assign(new EventEmitter(), {
    setProxy: async () => {},
    enableNetworkEmulation: (opts: unknown) => expect(opts).toEqual({ offline: true }),
    setPermissionCheckHandler: (check: () => boolean) => expect(check()).toBe(false),
    setPermissionRequestHandler: (request: (...args: unknown[]) => void) =>
      request({}, "media", (allow: boolean) => expect(allow).toBe(false)),
    setDevicePermissionHandler: (check: () => boolean) => expect(check()).toBe(false),
    setDisplayMediaRequestHandler: () => {},
    closeAllConnections: async () => {},
    webRequest: {
      onBeforeRequest(cb: typeof before) {
        before = cb;
      },
    },
    protocol: {
      handle(_scheme: string, cb: NonNullable<typeof handle>) {
        handle = cb;
      },
      unhandle() {
        handle = null;
      },
    },
  });
  return {
    session: instance as unknown as Session,
    response: (url: string) => handle?.(new Request(url)),
    blocked(url: string, webContentsId = 7, resourceType = "mainFrame", method = "GET") {
      let result = false;
      before?.(
        { url, webContentsId, resourceType, method } as Electron.OnBeforeRequestListenerDetails,
        ({ cancel }) => {
          result = Boolean(cancel);
        },
      );
      return result;
    },
  };
}

function mockGuest(session: Session) {
  const commands: string[] = [];
  let destroyed = false;
  const guest = Object.assign(new EventEmitter(), {
    session,
    id: 7,
    debugger: Object.assign(new EventEmitter(), {
      attach() {},
      async sendCommand(
        method: string,
        opts?: { source?: string; worldName?: string; contextId?: number; expression?: string },
      ) {
        commands.push(method);
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (method === "Page.createIsolatedWorld") {
          expect(opts?.worldName).toBe("luna-preview-inspector");
          return { executionContextId: 42 };
        }
        if (method === "Runtime.evaluate") {
          expect(opts?.contextId).toBe(42);
          return opts?.expression === "previewInspector.next()"
            ? new Promise(() => {})
            : { result: { value: undefined } };
        }
        if (opts?.worldName === "luna-preview-inspector" && opts.source) {
          expect(opts.source).toContain('addEventListener("click", choose, true)');
          commands.push("capture");
        }
        if (opts?.source && !opts.worldName) {
          const window = { RTCPeerConnection: class {} };
          runInNewContext(opts.source, { window });
          expect(window.RTCPeerConnection).toBeUndefined();
        }
      },
    }),
    loadURL: async (url: string) => {
      if (url.startsWith(PREVIEW_URL)) expect(commands).toContain("capture");
    },
    setWebRTCIPHandlingPolicy: () => {},
    setWindowOpenHandler: (handler: () => unknown) => expect(handler()).toEqual({ action: "deny" }),
    setAudioMuted: () => {},
    isDestroyed: () => destroyed,
    close() {
      destroyed = true;
      guest.emit("destroyed");
    },
  });
  return { guest: guest as unknown as WebContents, commands };
}

test("гость без preload, сети и разрешений, протокол одноразовый", async () => {
  const { session, blocked, response } = mockSession();
  const { guest, commands } = mockGuest(session);
  const prefs = preferences(session);
  expect(prefs).toMatchObject({
    sandbox: true,
    contextIsolation: true,
    webSecurity: true,
    nodeIntegration: false,
    disableDialogs: true,
    devTools: false,
    webviewTag: false,
  });
  expect(prefs.preload).toBeUndefined();
  const release = isolate(session, guest, "<p>тест</p>");
  await prepareGuest(guest);
  expect(commands.slice(0, 3)).toEqual([
    "Page.enable",
    "Page.setInterceptFileChooserDialog",
    "Page.addScriptToEvaluateOnNewDocument",
  ]);
  for (const [emitter, events] of [
    [guest, ["will-navigate", "will-frame-navigate", "will-redirect", "will-attach-webview"]],
    [session, ["preconnect", "will-download"]],
  ] as const) {
    for (const event of events) {
      let prevented = false;
      (emitter as EventEmitter).emit(event, {
        preventDefault() {
          prevented = true;
        },
      });
      expect(prevented).toBe(true);
    }
  }
  for (const url of [
    "app://bundle/index.html",
    "file:///private",
    "http://localhost:3000",
    "https://example.org",
    "ws://127.0.0.1:8090",
  ])
    expect(blocked(url)).toBe(true);
  expect(blocked(PREVIEW_URL, 8)).toBe(true);
  expect(blocked(PREVIEW_URL, 7, "subFrame")).toBe(true);
  expect(blocked(PREVIEW_URL, 7, "mainFrame", "POST")).toBe(true);
  expect(blocked(PREVIEW_URL)).toBe(false);
  expect(blocked("data:image/png;base64,a", 7, "image")).toBe(false);
  expect(blocked("data:text/html,x")).toBe(true);
  const document = await response(PREVIEW_URL);
  expect(document?.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
  expect(PREVIEW_CSP).toContain("sandbox allow-scripts;");
  expect(PREVIEW_CSP).toContain("connect-src 'none'");
  expect(await document?.text()).toBe("<p>тест</p>");
  expect(blocked(PREVIEW_URL)).toBe(true);
  expect((await response(PREVIEW_URL))?.ok).toBe(false);
  release();
  expect(response(PREVIEW_URL)).toBeUndefined();
  const newUrl = `${PREVIEW_URL}?document=${crypto.randomUUID()}`;
  const next = isolate(session, mockGuest(session).guest, "<p>другой</p>", newUrl);
  expect(blocked(PREVIEW_URL)).toBe(true);
  expect((await response(PREVIEW_URL))?.ok).toBe(false);
  expect(blocked(newUrl)).toBe(false);
  expect(await (await response(newUrl))?.text()).toBe("<p>другой</p>");
  next();
});

test("IPC привязан к главному кадру и UUID, reload заменяет гостя в выделенной сессии, уход владельца освобождает view", async () => {
  const events: PreviewEvent[] = [];
  const frame = {
    send: (channel: string, event: PreviewEvent) => {
      expect(channel).toBe(PREVIEW_IPC.event);
      if (event.kind !== "server") events.push(event);
    },
  };
  const owner = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    getZoomFactor: () => 1,
  });
  const event = { senderFrame: frame, sender: owner } as unknown as IpcMainInvokeEvent;
  const views = new Set<unknown>();
  const partitions = new Set<string>();
  let hidden = false;
  const window = Object.assign(new EventEmitter(), {
    webContents: owner,
    isMinimized: () => false,
    isVisible: () => !hidden,
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1000, height: 800 }),
    contentView: {
      addChildView: (v: unknown) => views.add(v),
      removeChildView: (v: unknown) => views.delete(v),
    },
  });
  let invoke: (e: IpcMainInvokeEvent, req: unknown) => boolean = () => false;
  let admin!: (e: IpcMainInvokeEvent, action?: unknown) => Promise<PreviewStatus>;
  let confirmed = 0;
  let visible = false;
  const guests: WebContents[] = [];
  const signals: AbortSignal[] = [];
  const controller = registerPreview({
    hourMs: 4,
    sleepMs: 5,
    projectRoot: async () => "/demo",
    resumeProject: async (_data: Uint8Array, signal: AbortSignal) => {
      signals.push(signal);
      return new URL("http://127.0.0.1:49152/");
    },
    loadPage: async () => "<p>Local</p>",
    async confirmProject() {
      confirmed++;
    },
    async startProject(
      _root: string,
      signal: AbortSignal,
      _exit: unknown,
      _touch: unknown,
      save: (data: Uint8Array) => void,
    ) {
      save(new Uint8Array([1]));
      signals.push(signal);
      return new URL("http://127.0.0.1:49152/");
    },
    colors: indicatorColors(tokens),
    devOrigin: "http://localhost:5173",
    window: () => window,
    trusted: (e: IpcMainInvokeEvent) => e.sender === event.sender,
    ipcMain: {
      handle(channel: string, cb: typeof invoke) {
        if (channel === PREVIEW_IPC.admin) {
          admin = cb as unknown as typeof admin;
          return;
        }
        expect(channel).toBe(PREVIEW_IPC.request);
        invoke = cb;
      },
    },
    session: {
      fromPartition(name: string) {
        expect(name.startsWith("persist:")).toBe(false);
        partitions.add(name);
        return mockSession().session;
      },
    },
    WebContentsView: class {
      webContents: WebContents;
      constructor({ webPreferences }: { webPreferences: { session: Session } }) {
        this.webContents = mockGuest(webPreferences.session).guest;
        guests.push(this.webContents);
      }
      setBounds() {}
      setVisible(show: boolean) {
        visible = show;
      }
    },
  } as unknown as Parameters<typeof registerPreview>[0]);
  expect(invoke({ ...event, senderFrame: null }, open)).toBe(false);
  expect(invoke({ ...event, sender: {} as WebContents }, open)).toBe(false);
  const site = { ...open, source: { kind: "site", url: "http://localhost:3000" } };
  expect(invoke(event, site)).toBe(false);
  controller.serverChanged("http://127.0.0.1:3000");
  expect(invoke(event, site)).toBe(false);
  controller.serverChanged("http://127.0.0.1:3001");
  expect(invoke(event, site)).toBe(false);
  expect(invoke(event, open)).toBe(true);
  await Bun.sleep(0);
  expect(events).toEqual([{ kind: "ready", id }]);
  expect(visible).toBe(true);
  expect(invoke(event, { kind: "bounds", id, bounds: null })).toBe(true);
  expect(visible).toBe(false);
  expect(invoke(event, { kind: "close", id: crypto.randomUUID() })).toBe(false);
  expect(invoke(event, { kind: "reload", id })).toBe(true);
  expect(guests[0]?.isDestroyed()).toBe(true);
  expect(partitions.size).toBe(1);
  expect(views.size).toBe(1);
  owner.emit("did-start-loading");
  expect(views.size).toBe(0);
  expect(guests[1]?.isDestroyed()).toBe(true);
  await Bun.sleep(0);
  expect(events).toHaveLength(1);
  expect(invoke(event, open)).toBe(true);
  await Bun.sleep(0);
  guests.at(-1)?.emit("unresponsive");
  expect(views.size).toBe(0);
  expect(guests.at(-1)?.isDestroyed()).toBe(true);
  expect(events.at(-1)?.kind).toBe("error");
  expect(invoke(event, { kind: "reload", id })).toBe(true);
  await Bun.sleep(0);
  expect(events.at(-1)?.kind).toBe("ready");
  const count = guests.length;
  for (const reason of ["hide", "minimize"]) {
    hidden = true;
    window.emit(reason);
    await Bun.sleep(10);
    expect(visible).toBe(false);
    expect(views.size).toBe(1);
    expect(guests.at(-1)?.isDestroyed()).toBe(false);
    hidden = false;
    window.emit("restore");
    window.emit("show");
    expect(visible).toBe(true);
  }
  expect(invoke(event, { kind: "park", id })).toBe(true);
  expect(visible).toBe(false);
  expect(invoke(event, open)).toBe(true);
  expect(visible).toBe(true);
  expect(guests.length).toBe(count);
  for (let i = 0; i < 3; i++) {
    expect(invoke(event, { ...open, id: crypto.randomUUID() })).toBe(true);
    await Bun.sleep(0);
  }
  expect(views.size).toBe(3);
  expect(partitions.size).toBe(3);
  expect(guests[count - 1]?.isDestroyed()).toBe(true);
  controller.close();
  const project = { ...open, source: { kind: "project", sessionId: "example" } };
  expect(PROJECT_IDLE_MS).toBe(86400000);
  expect(invoke(event, project)).toBe(true);
  await Bun.sleep(0);
  expect(events.at(-1)?.kind).toBe("ready");
  expect(invoke(event, { kind: "navigate", id, url: "http://127.0.0.1:49153/" })).toBe(false);
  expect(invoke(event, { kind: "navigate", id, url: "http://127.0.0.1:49152/two.html" })).toBe(
    true,
  );
  await Bun.sleep(0);
  expect(signals).toHaveLength(1);
  expect(signals[0]?.aborted).toBe(false);
  guests.at(-1)?.emit("before-input-event");
  await new Promise<void>((resolve) =>
    signals[0]?.addEventListener("abort", () => resolve(), { once: true }),
  );
  expect(events.at(-1)).toMatchObject({
    kind: "error",
    message: expect.stringContaining("Срок бездействия"),
  });
  expect(views.size).toBe(0);
  controller.close();
  expect(invoke(event, project)).toBe(true);
  await Bun.sleep(0);
  hidden = true;
  window.emit("hide");
  expect(signals[1]?.aborted).toBe(false);
  await new Promise<void>((resolve) =>
    signals[1]?.addEventListener("abort", () => resolve(), { once: true }),
  );
  expect(views.size).toBe(0);
  hidden = false;
  window.emit("show");
  await Bun.sleep(0);
  expect(views.size).toBe(1);
  expect(signals[2]?.aborted).toBe(false);
  expect(confirmed).toBe(2); // Восстановление снимка без третьего запуска сборщика.
  const server = (await admin(event)).servers[0];
  if (!server) throw Error("Нет сервера");
  expect(invoke(event, { kind: "park", id })).toBe(true);
  expect((await admin(event, { kind: "stop", id: server.id })).servers).toHaveLength(0);
  expect(signals[2]?.aborted).toBe(true);
  expect(invoke(event, project)).toBe(false);
  expect(events.at(-1)).toMatchObject({
    kind: "error",
    message: expect.stringContaining("остановлен"),
  });
  expect(confirmed).toBe(2);
  controller.close();
  expect(window.listenerCount("hide")).toBe(0);
  expect(window.listenerCount("minimize")).toBe(0);
  expect(views.size).toBe(0);
  expect(owner.listenerCount("did-start-loading")).toBe(0);
});
