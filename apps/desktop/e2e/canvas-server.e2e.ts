// Vite, HTTP и снимки node:v8 проверяем в Node.js, как в основном процессе Electron.

import { EventEmitter } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { type IncomingHttpHeaders, request } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { serialize } from "node:v8";
import { gzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import type { UtilityProcess } from "electron";
import { resumeProject, runProject, serveHtml } from "../src/main/preview-project.ts";
import { loadSite, readSiteFile } from "../src/main/preview-site.ts";

const desktop = resolve(import.meta.dirname, "..");
const worker = join(desktop, "resources", "preview-project.cjs");
const { buildProject } = createRequire(import.meta.url)(worker) as {
  buildProject(root: string): Promise<[string, Uint8Array][]>;
};

function mockWorker(message: unknown) {
  let kills = 0;
  let posted = false;
  const child = Object.assign(new EventEmitter(), {
    postMessage() {
      posted = true;
      if (message !== undefined) queueMicrotask(() => child.emit("message", message));
    },
    kill() {
      kills++;
      queueMicrotask(() => child.emit("exit", 0));
      return true;
    },
  });
  const fork: typeof import("electron").utilityProcess.fork = (file, args, options) => {
    expect(file).toBe(worker);
    expect(args).toEqual([]);
    expect(options).toMatchObject({ env: {}, execArgv: [], stdio: "ignore" });
    queueMicrotask(() => child.emit("spawn"));
    return child as unknown as UtilityProcess;
  };
  return {
    child,
    fork,
    get kills() {
      return kills;
    },
    get posted() {
      return posted;
    },
  };
}

function read(url: URL, path: string, method = "GET", headers: Record<string, string> = {}) {
  return new Promise<{
    status: number | undefined;
    type: string | undefined;
    body: string;
    headers: IncomingHttpHeaders;
  }>((resolve, reject) => {
    const req = request(
      { hostname: "127.0.0.1", port: url.port, path, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            type: res.headers["content-type"],
            body: Buffer.concat(chunks).toString(),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("установленный Vite собирает TSX, локальные ресурсы и public в памяти, не читает env и конфиги", async () => {
  const root = await mkdtemp(join(import.meta.dirname, "vite-preview-"));
  try {
    // На Windows в node_modules уже есть junction-переходы от Bun. Привязываем
    // реальный каталог Vite так же, как при запуске Electron в canvas-project.
    const modules = join(root, "node_modules");
    await mkdir(modules);
    const vite = await realpath(join(desktop, "node_modules", "vite"));
    await symlink(vite, join(modules, "vite"), "junction");
    await mkdir(join(root, "dist"));
    await mkdir(join(root, "public"));
    for (const [file, body] of Object.entries({
      "index.html": '<main></main><script type="module" src="./entry.tsx"></script>',
      "entry.tsx":
        'import {createRoot} from "react-dom/client"; import "./style.css"; createRoot(document.querySelector("main")!).render(<div>Привет {import.meta.env.VITE_TEST_KEY}</div>);',
      "style.css": 'body{background:url("./logo.svg")}',
      "logo.svg": "<svg></svg>",
      "public/шрифт.woff2": "fixture",
      "public/.env": "sensitive",
      "public/key.pem": "private",
      ".env": "VITE_TEST_KEY=PRIVATE_FIXTURE",
      "tsconfig.json": '{"compilerOptions":{"jsx":"react-jsx"}}',
      "vite.config.js": 'throw new Error("config loaded")',
      "postcss.config.js": 'throw new Error("postcss loaded")',
      "dist/existing": "leave alone",
    }))
      await writeFile(join(root, file), body);
    await symlink(join(root, "dist"), join(root, "public", "linked"), "junction");
    const before = await readdir(root);
    const result = await buildProject(root);
    expect(await readdir(root)).toEqual(before);
    expect(await readdir(join(root, "dist"))).toEqual(["existing"]);
    expect(await readFile(join(root, "dist", "existing"), "utf8")).toBe("leave alone");
    const files = new Map(
      result.map(([name, data]) => [name, new TextDecoder().decode(data)] as const),
    );
    expect(files.get("index.html")).toContain("./assets/");
    expect(files.get("шрифт.woff2")).toBe("fixture");
    expect(files.has(".env")).toBe(false);
    expect(files.has("linked/existing")).toBe(false);
    expect(files.has("key.pem")).toBe(false);
    expect([...files.keys()].some((name) => name.endsWith(".svg"))).toBe(true);
    expect([...files.keys()].some((name) => name.endsWith(".css"))).toBe(true);
    const js = [...files]
      .filter(([name]) => name.endsWith(".js"))
      .map(([, body]) => body)
      .join("");
    expect(js.length).toBeGreaterThan(100);
    expect(js.includes("PRIVATE_FIXTURE")).toBe(false);
    const controller = new AbortController();
    try {
      const url = await runProject(root, controller.signal, () => {}, mockWorker(result).fork);
      const html = await loadSite(url, controller.signal);
      expect(html).toBe(files.get("index.html") ?? "");
      const script = html.match(/src="(\.\/assets\/[^"]+\.js)"/)?.[1];
      expect(script).toBeDefined();
      const bytes = await readSiteFile(new URL(script ?? "", url), controller.signal, {
        maxBytes: 8 * 1024 * 1024,
        types: ["text/javascript"],
      });
      expect(bytes.length).toBeGreaterThan(100);
      // Прямой переход без onActivity тоже изолирует HTML и относительные пути Vite.
      const redirect = await read(url, url.pathname, "GET", { "Sec-Fetch-Mode": "navigate" });
      expect(redirect.status).toBe(302);
      const target = new URL(redirect.headers.location ?? "", url);
      expect(target.origin).toBe(url.origin);
      expect(target.pathname).not.toBe(url.pathname);
      const page = await read(url, target.pathname);
      expect(page.headers["content-security-policy"]).toContain("sandbox allow-scripts;");
      expect(page.body).toContain("RTCPeerConnection");
      const module = await read(url, new URL(script ?? "", target).pathname, "GET", opaque);
      expect(module.headers["access-control-allow-origin"]).toBe("null");
      expect(module.body).toBe(new TextDecoder().decode(bytes));
    } finally {
      controller.abort();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("сервер отдаёт только снимок по GET после exit, закрывается по abort", async () => {
  const proc = mockWorker([
    ["index.html", Buffer.from("home")],
    ["secrets.json", Buffer.from("private")],
    ["assets/код.js", Buffer.from("js")],
  ]);
  const controller = new AbortController();
  let exits = 0;
  try {
    const url = await runProject(desktop, controller.signal, () => exits++, proc.fork);
    expect(proc.kills).toBe(1);
    expect(url.hostname).toBe("127.0.0.1");
    expect(Number(url.port)).toBeGreaterThan(1023);
    expect((await read(url, "/")).body).toBe("home");
    expect(await read(url, `/assets/${encodeURIComponent("код.js")}`)).toMatchObject({
      status: 200,
      type: "text/javascript; charset=utf-8",
      body: "js",
    });
    for (const path of [
      "/.env",
      "/secrets.json",
      "/package.json",
      "/%2e%2e/index.html",
      "/assets%2findex.html",
      "/%",
      "/../index.html",
      "//index.html",
    ])
      expect((await read(url, path)).status).toBe(404);
    for (const method of ["POST", "HEAD", "PUT", "OPTIONS"])
      expect((await read(url, "/", method)).status).toBe(405);
    expect((await read(url, "/", "GET", { Origin: "https://other.invalid" })).status).toBe(403);
    expect((await read(url, "/", "GET", { Host: "other.invalid" })).status).toBe(403);
    controller.abort();
    await expect(read(url, "/")).rejects.toThrow();
    expect(exits).toBe(0);
  } finally {
    controller.abort();
  }
});

test("отмена до запуска и при сборке останавливает worker", async () => {
  const proc = mockWorker(undefined);
  const controller = new AbortController();
  const pending = runProject(desktop, controller.signal, () => {}, proc.fork);
  await new Promise((resolve) => setImmediate(resolve));
  expect(proc.posted).toBe(true);
  controller.abort();
  await expect(pending).rejects.toThrow("отменён");
  expect(proc.kills).toBe(1);
  await expect(runProject(desktop, controller.signal, () => {}, proc.fork)).rejects.toThrow(
    "отменён",
  );
  const early = mockWorker(undefined);
  const abort = new AbortController();
  const start = runProject(desktop, abort.signal, () => {}, early.fork);
  abort.abort();
  await expect(start).rejects.toThrow("отменён");
  expect(early.posted).toBe(false);
});

test("сбой worker, некорректный ответ и пути не раскрывают диагностику проекта", async () => {
  for (const data of ["secret", [["../private", Buffer.from("secret")]], []]) {
    const proc = mockWorker(data);
    await expect(
      runProject(desktop, new AbortController().signal, () => {}, proc.fork),
    ).rejects.toThrow(/^Не удалось собрать проект/);
    expect(proc.kills).toBe(1);
  }
  const crashed = mockWorker(undefined);
  const pending = runProject(desktop, new AbortController().signal, () => {}, crashed.fork);
  crashed.child.emit("exit", 1);
  await expect(pending).rejects.toThrow(/^Не удалось собрать проект/);
});

test("ошибка отсутствующего Vite понятна пользователю", async () => {
  const missing = mockWorker("missing");
  await expect(
    runProject(desktop, new AbortController().signal, () => {}, missing.fork),
  ).rejects.toThrow("не найден установленный Vite");
  const large = mockWorker("large");
  await expect(
    runProject(desktop, new AbortController().signal, () => {}, large.fork),
  ).rejects.toThrow("слишком велика");
});

function checkDocument(headers: IncomingHttpHeaders, body: string) {
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["x-dns-prefetch-control"]).toBe("off");
  expect(headers["permissions-policy"]).toContain("camera=()");
  expect(headers["access-control-allow-origin"]).toBeUndefined();
  const policy = headers["content-security-policy"];
  for (const directive of [
    "sandbox allow-scripts;",
    "default-src 'none'",
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
  ])
    expect(policy).toContain(directive);
  expect(policy).not.toContain("allow-same-origin");
  expect(body.startsWith("<!doctype html><script>")).toBe(true);
  expect(body).toContain("RTCPeerConnection");
  expect(body.indexOf("RTCPeerConnection")).toBeLessThan(body.indexOf("app()"));
}

test("автономный HTML изолирован, только успешный GET учитывается до отмены", async () => {
  const controller = new AbortController();
  let activity = 0;
  let exits = 0;
  const open = (html: string) =>
    serveHtml(
      html,
      controller.signal,
      () => exits++,
      () => activity++,
    );
  try {
    await expect(open("x\0")).rejects.toThrow();
    await expect(open("я".repeat(2 * 1024 * 1024 + 1))).rejects.toThrow();
    const url = await open("<!DOCTYPE html><script>app()</script><p>Луна</p>");
    const { pathname } = url;
    expect(url.hostname).toBe("127.0.0.1");
    const response = await read(url, pathname);
    expect(response.status).toBe(200);
    expect(response.type).toBe("text/html; charset=utf-8");
    expect(response.body.endsWith("<script>app()</script><p>Луна</p>")).toBe(true);
    checkDocument(response.headers, response.body);
    expect(response.headers["content-security-policy"]).not.toContain("http:");
    expect(activity).toBe(1);
    expect((await read(url, pathname, "POST")).status).toBe(405);
    expect((await read(url, pathname, "GET", { Origin: "null" })).status).toBe(403);
    expect((await read(url, pathname, "GET", { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await read(url, pathname, "GET", { Host: "other.invalid" })).status).toBe(403);
    expect((await read(url, `${pathname}assets/a.js`)).status).toBe(404);
    expect(activity).toBe(1);
    controller.abort();
    await expect(read(url, pathname)).rejects.toThrow();
    await expect(open("x")).rejects.toThrow("отменён");
    expect(exits).toBe(0);
  } finally {
    controller.abort();
  }
});

const opaque = {
  Origin: "null",
  "Sec-Fetch-Site": "cross-site",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Dest": "script",
};

test("Vite и восстановленный снимок разрешают opaque GET только для своих ресурсов", async () => {
  const proc = mockWorker([
    ["index.html", Buffer.from("<script>app()</script>")],
    ["assets/main.js", Buffer.from("export default 1")],
    ["assets/style.css", Buffer.from("body {}")],
    ["assets/image.svg", Buffer.from("<svg/>")],
    ["assets/private.js", Buffer.from("secret")],
    ["data.json", Buffer.from("{}")],
    ["assets/font.woff2", new Uint8Array(128 * 1024)],
  ]);
  const first = new AbortController();
  const next = new AbortController();
  const cached = Promise.withResolvers<Uint8Array>();
  let saves = 0;
  let activity = 0;
  const active = () => activity++;
  const exit = () => {};
  async function check(url: URL, signal: AbortSignal) {
    activity = 0;
    expect(await loadSite(url, signal)).toBe("<script>app()</script>");
    expect(activity).toBe(1);
    const path = url.pathname;
    const page = await read(url, path);
    expect(page.status).toBe(200);
    checkDocument(page.headers, page.body);
    expect(page.headers["content-security-policy"]).toContain(url.href);
    for (const [file, dest, body] of [
      ["main.js", "script", "export default 1"],
      ["style.css", "style", "body {}"],
    ] as const) {
      const res = await read(url, `${path}assets/${file}`, "GET", {
        ...opaque,
        "Sec-Fetch-Dest": dest,
      });
      expect(res.body).toBe(body);
      expect(res.headers["access-control-allow-origin"]).toBe("null");
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    }
    const image = await read(url, `${path}assets/image.svg`, "GET", {
      "Sec-Fetch-Site": "cross-site",
      "Sec-Fetch-Mode": "no-cors",
      "Sec-Fetch-Dest": "image",
    });
    expect(image.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(image.headers["content-security-policy"]).toContain("sandbox; default-src 'none'");
    const font = await read(url, `${path}assets/font.woff2`, "GET", {
      ...opaque,
      "Sec-Fetch-Dest": "font",
    });
    expect(font.headers["access-control-allow-origin"]).toBe("null");
    expect(font.body.length).toBe(128 * 1024);
    expect(activity).toBe(6);
    for (const file of ["", "index.html", "data.json", "assets/style.css"])
      expect((await read(url, path + file, "GET", opaque)).status).toBe(403);
    for (const headers of [
      { ...opaque, Origin: "https://other.invalid" },
      { ...opaque, Host: "other.invalid" },
      { ...opaque, "Sec-Fetch-Dest": "empty" },
      { Origin: "null" },
    ])
      expect((await read(url, `${path}assets/main.js`, "GET", headers)).status).toBe(403);
    expect((await read(url, "/assets/main.js", "GET", opaque)).status).toBe(403);
    expect((await read(url, `${path}assets/private.js`, "GET", opaque)).status).toBe(404);
    expect(activity).toBe(6);
  }
  try {
    const url = await runProject(desktop, first.signal, exit, proc.fork, active, (data) => {
      saves++;
      cached.resolve(data);
    });
    expect(saves).toBe(0);
    await check(url, first.signal);
    const data = await cached.promise;
    expect(data.byteLength).toBeLessThan(128 * 1024);
    first.abort();
    const resumed = await resumeProject(data, next.signal, exit, active);
    expect(resumed.pathname).not.toBe(url.pathname);
    expect((await read(resumed, `${url.pathname}assets/main.js`, "GET", opaque)).status).toBe(403);
    await check(resumed, next.signal);
    expect(saves).toBe(1);
    expect(proc.kills).toBe(1);
  } finally {
    first.abort();
    next.abort();
  }
});

test("повреждённый, слишком большой или отменённый снимок не запускает сервер", async () => {
  const controller = new AbortController();
  const resume = (data: Uint8Array) =>
    resumeProject(
      data,
      controller.signal,
      () => {},
      () => {},
    );
  try {
    const entry = ["index.html", Buffer.from("app")];
    for (const data of [
      new Uint8Array(),
      new Uint8Array(8 * 1024 * 1024 + 1),
      Buffer.from("not gzip"),
      gzipSync(serialize([entry, entry])),
      gzipSync(serialize([entry, ["../private", Buffer.from("secret")]])),
      gzipSync(serialize([["index.html", "not bytes"]])),
      gzipSync(serialize([])),
    ])
      await expect(resume(data)).rejects.toThrow("восстановить");
    // Общий объём проверяется повторно, даже если записи ссылаются на одни и те же байты.
    const shared = new Uint8Array(1024 * 1024);
    const tooLarge = [entry, ...Array.from({ length: 33 }, (_, i) => [`${i}.js`, shared])];
    await expect(resume(gzipSync(serialize(tooLarge)))).rejects.toThrow("восстановить");
    const valid = gzipSync(serialize([entry]));
    const pending = resume(valid);
    controller.abort();
    await expect(pending).rejects.toThrow("отменён");
    await expect(resume(valid)).rejects.toThrow("отменён");
  } finally {
    controller.abort();
  }
});
