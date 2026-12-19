import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import type { Session, WebContents } from "electron";
import { siteAssets } from "../src/main/preview-assets.ts";
import { isolate, PREVIEW_CSP, siteResource } from "../src/main/preview-policy.ts";
import { type ReadPage, siteAddress } from "../src/main/preview-site.ts";

const site = new URL("http://localhost:3200/reports/day/index.html");
const page = siteResource(site, "example");
const script = new URL("./assets/index-a1.js", page).href;

function reply(
  type: string,
  data = Buffer.from("asset"),
  extra: Record<string, string> = {},
  statusCode = 200,
) {
  const requests: RequestOptions[] = [];
  const read: ReadPage = (options, receive) => {
    requests.push(options);
    const response = Object.assign(new EventEmitter(), {
      statusCode,
      headers: { "content-type": type, ...extra },
      destroy() {},
    });
    receive(response as unknown as IncomingMessage);
    response.emit("data", data);
    response.emit("end");
    return new EventEmitter() as ClientRequest;
  };
  return { read, requests };
}

test("разовый app-хост сохраняет путь, включая конечный слеш, корневые и относительные URL Vite", () => {
  expect(page).toBe("app://example.preview/reports/day/index.html");
  expect(script).toBe("app://example.preview/reports/day/assets/index-a1.js");
  expect(new URL("/assets/root.js", page).href).toBe("app://example.preview/assets/root.js");
  const folder = new URL("http://127.0.0.1:3200/app/");
  expect(new URL("./chunks/lazy.mjs", siteResource(folder, "second")).href).toBe(
    "app://second.preview/app/chunks/lazy.mjs",
  );
  expect(() => siteResource(site, "x.preview/other")).toThrow();
  expect(() => siteAssets(page, { site: folder, signal: new AbortController().signal })).toThrow();
});

test("GET ассетов закреплён за тем же портом без cookies, авторизации или заголовков гостя", async () => {
  for (const [file, kind, mime] of [
    ["/assets/root.js", "script", "text/javascript"],
    ["./chunk-12.mjs", "script", "application/javascript"],
    ["../assets/style.css", "stylesheet", "text/css"],
    ["./fonts/regular.woff2", "font", "font/woff2"],
    ["/fonts/old.woff", "font", "font/woff"],
    ["/vite.svg", "image", "image/svg+xml"],
    ["./Кадр%201.webp", "image", "image/webp"],
    ["/assets/bg.png", "image", "image/png"],
  ] as const) {
    const { requests, read } = reply(`${mime}; charset=utf-8`, Buffer.from("asset"), {
      "set-cookie": "secret=1",
      location: "https://example.test",
    });
    const { signal } = new AbortController();
    const assets = siteAssets(page, { site, signal }, read);
    const url = new URL(file, page).href;
    const request = new Request(url, {
      headers: {
        Authorization: "Bearer private",
        Cookie: "private=1",
        Referer: "https://example.test",
      },
    });
    expect((await assets.respond(request)).ok).toBe(false);
    expect(assets.allow(url, kind)).toBe(true);
    const result = await assets.respond(request);
    expect(await result.text()).toBe("asset");
    expect(result.headers.get("content-type")).toBe(kind === "script" ? "text/javascript" : mime);
    expect(result.headers.get("access-control-allow-origin")).toBe("null");
    expect(result.headers.get("x-content-type-options")).toBe("nosniff");
    expect(result.headers.has("set-cookie")).toBe(false);
    expect(result.headers.has("location")).toBe(false);
    expect((await assets.respond(request)).ok).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      hostname: "127.0.0.1",
      port: 3200,
      path: new URL(file, site).pathname,
      agent: false,
    });
    expect(requests[0]?.headers).toEqual({
      Host: "localhost:3200",
      Accept: expect.stringContaining(mime),
      "Accept-Encoding": "identity",
    });
    assets.close();
  }
});

test("запрещены другие хосты, служебные пути, кодированные разделители, API и нецелевые типы", async () => {
  const { requests, read } = reply("text/javascript");
  const assets = siteAssets(page, { site, signal: new AbortController().signal }, read);
  for (const url of [
    "app://other.preview/code.js",
    "app://example.preview:3200/code.js",
    "app://example.preview.invalid/x.js",
    "app://bundle/code.js",
    "http://localhost:3200/code.js",
    "http://127.0.0.1:3200/code.js",
    "file:///x.js",
    ...[
      "//host/x.js",
      "/code.js?token=1",
      "/code.js#x",
      "/.env.js",
      "/dist/%2eprivate/x.js",
      "/dir%2fsecret/x.js",
      "/%2e%2e/x.js",
      "/%252e%252e/x.js",
      "/x%5cy.js",
      "/x%00.js",
      "/bad%.js",
      "/api/token.js",
      "/%61pi/list.js",
      "/@fs/path/x.js",
      "/node_modules/a.js",
      "/secrets.js",
      "/private/id.js",
      "/config.js",
      "/credentials.js",
      "/admin/invoke.js",
      "/x.js.map",
      "/data.json",
      "/other.html",
      "/report",
      "/run.exe",
    ].map((path) => `app://example.preview${path}`),
  ])
    expect(assets.allow(url, "script")).toBe(false);
  for (const type of [
    "xhr",
    "mainFrame",
    "subFrame",
    "webSocket",
    "font",
    "image",
    "stylesheet",
    "other",
  ]) {
    expect(assets.allow(script, type)).toBe(false);
  }
  for (const url of [
    "http://127.0.0.1:3200/.env",
    "http://localhost:3200/api/index.html",
    "http://localhost:3200/%2econfig/x",
    "http://localhost:8090/",
  ]) {
    expect(siteAddress(url, new Set([8090]))).toBeNull();
  }
  expect(requests).toHaveLength(0);
});

test("подмена MIME, редиректы, вложения, сжатие и неверная длина отклоняются", async () => {
  for (const { read, requests } of [
    reply("text/html"),
    reply("application/octet-stream"),
    reply("text/css"),
    reply("text/javascript", undefined, { location: "http://localhost:8090/" }, 302),
    reply("text/javascript", undefined, { "content-disposition": "attachment" }),
    reply("text/javascript", undefined, { "content-encoding": "gzip" }),
    reply("text/javascript", undefined, { "content-length": "90" }),
    reply("text/javascript", Buffer.alloc(8 * 1024 * 1024 + 1)),
  ]) {
    const assets = siteAssets(page, { site, signal: new AbortController().signal }, read);
    expect(assets.allow(script, "script")).toBe(true);
    expect((await assets.respond(new Request(script))).ok).toBe(false);
    expect(requests).toHaveLength(1);
  }
});

test("лимит запросов и общий бюджет байтов действуют на весь просмотр", async () => {
  const grant = { site, signal: new AbortController().signal };
  const count = siteAssets(page, grant, reply("text/javascript").read);
  for (let i = 0; i < 128; i++) expect(count.allow(script, "script")).toBe(true);
  expect(count.allow(script, "script")).toBe(false);
  const bytes = siteAssets(
    page,
    grant,
    reply("text/javascript", Buffer.alloc(8 * 1024 * 1024)).read,
  );
  for (let i = 0; i < 4; i++) {
    expect(bytes.allow(script, "script")).toBe(true);
    expect((await bytes.respond(new Request(script))).ok).toBe(true);
  }
  expect(bytes.allow(script, "script")).toBe(false);
});

test("отмена и освобождение прерывают начатый GET и отзывают доступ", async () => {
  for (const release of ["abort", "close", "request"]) {
    const owner = new AbortController();
    const fetch = new AbortController();
    let aborted = false;
    const assets = siteAssets(page, { site, signal: owner.signal }, ({ signal }) => {
      const request = new EventEmitter();
      signal?.addEventListener("abort", () => {
        aborted = true;
        request.emit("error", new Error("aborted"));
      });
      return request as ClientRequest;
    });
    expect(assets.allow(script, "script")).toBe(true);
    const result = assets.respond(new Request(script, { signal: fetch.signal }));
    if (release === "abort") owner.abort();
    else if (release === "request") fetch.abort();
    else assets.close();
    expect((await result).ok).toBe(false);
    expect(aborted).toBe(true);
    expect(assets.allow(script, "script")).toBe(release === "request");
    assets.close();
  }
});

function mockPreview() {
  let before: Parameters<Electron.WebRequest["onBeforeRequest"]>[0];
  let handle: Parameters<Electron.Protocol["handle"]>[1] | undefined;
  const session = Object.assign(new EventEmitter(), {
    enableNetworkEmulation: (options: unknown) => expect(options).toEqual({ offline: true }),
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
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
        handle = undefined;
      },
    },
  }) as unknown as Session;
  const guest = Object.assign(new EventEmitter(), {
    id: 7,
    setWindowOpenHandler() {},
    setWebRTCIPHandlingPolicy() {},
    setAudioMuted() {},
  }) as unknown as WebContents;
  return {
    guest,
    session,
    allowed(url: string, resourceType: string, webContentsId = 7, method = "GET") {
      let allowed = false;
      before?.(
        { url, resourceType, webContentsId, method } as Electron.OnBeforeRequestListenerDetails,
        ({ cancel }) => {
          allowed = cancel === false;
        },
      );
      return allowed;
    },
    response: (url: string) => handle?.(new Request(url)),
  };
}

test("только явно подключённая страница открывает ассеты своего гостя, sandbox и запрет сети сохранены", async () => {
  for (const enabled of [true, false]) {
    const { session, guest, allowed, response } = mockPreview();
    const owner = new AbortController();
    const close = isolate(
      session,
      guest,
      "<html>",
      page,
      enabled ? { site, signal: owner.signal } : undefined,
    );
    expect(allowed(script, "script")).toBe(false);
    expect(allowed(page, "mainFrame")).toBe(true);
    const document = await response(page);
    const policy = document?.headers.get("content-security-policy");
    expect(policy).toContain("sandbox allow-scripts;");
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain("worker-src 'none'");
    expect(policy).not.toContain("allow-same-origin");
    expect(policy).not.toContain("http:");
    if (enabled) {
      for (const directive of ["script-src", "style-src", "img-src", "font-src"]) {
        expect(policy?.split("; ").find((value) => value.startsWith(directive))).toContain(
          "app://example.preview",
        );
      }
    } else expect(policy).toBe(PREVIEW_CSP);
    expect(allowed(page, "mainFrame")).toBe(false);
    expect(allowed(new URL("/app.js", site).href, "script")).toBe(false);
    expect(allowed(script, "script", 8)).toBe(false);
    expect(allowed(script, "script", 7, "POST")).toBe(false);
    expect(allowed(script, "xhr")).toBe(false);
    expect(allowed(script, "subFrame")).toBe(false);
    expect(allowed(script, "script")).toBe(enabled);
    owner.abort();
    expect(allowed(script, "script")).toBe(false);
    expect((await response(script))?.ok).toBe(false);
    close();
    expect(response(page)).toBeUndefined();
  }
});

test("isolate выдаёт модуль с локального сервера один раз на разрешённый запрос", async () => {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push(new URL(request.url).pathname);
      return new Response("export const value = 42", {
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Set-Cookie": "session=no",
        },
      });
    },
  });
  const address = new URL("/site/index.html", server.url);
  const resource = siteResource(address, crypto.randomUUID());
  const url = new URL("./assets/app.mjs", resource).href;
  const { session, guest, allowed, response } = mockPreview();
  const close = isolate(
    session,
    guest,
    '<script type="module" src="./assets/app.mjs"></script>',
    resource,
    {
      site: address,
      signal: new AbortController().signal,
    },
  );
  try {
    expect(allowed(resource, "mainFrame")).toBe(true);
    expect((await response(resource))?.ok).toBe(true);
    expect(allowed(url, "xhr")).toBe(false);
    expect((await response(url))?.ok).toBe(false);
    expect(allowed(url, "script")).toBe(true);
    const module = await response(url);
    expect(module?.headers.has("set-cookie")).toBe(false);
    expect(await module?.text()).toBe("export const value = 42");
    expect((await response(url))?.ok).toBe(false);
    expect(seen).toEqual(["/site/assets/app.mjs"]);
  } finally {
    close();
    await server.stop(true);
  }
});
