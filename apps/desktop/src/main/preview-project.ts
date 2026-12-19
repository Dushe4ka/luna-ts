import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { basename, extname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { deserialize, serialize } from "node:v8";
import { gunzip, gzip } from "node:zlib";
import type { UtilityProcess } from "electron";
import { MAX_PREVIEW_HTML } from "../shared/preview.ts";
import { safeSitePath } from "./preview-site.ts";

const HOST = "127.0.0.1";
const BUILD_ERROR =
  "Не удалось собрать проект. Проверьте index.html, зависимости и поддержку сборки без плагинов.";
const SERVER_ERROR = "Не удалось запустить локальный просмотр проекта.";
const CANCELLED = "Просмотр проекта отменён.";
const MAX_PROJECT = 32 * 1024 * 1024;
const MAX_CACHE = 8 * 1024 * 1024;
// Запас на имена и служебные данные сериализации. Лимит самих файлов проверяет snapshot.
const MAX_SERIALIZED = MAX_PROJECT + 1024 * 1024;
const compress = promisify(gzip);
const decompress = promisify(gunzip);
const TYPES = new Map(
  Object.entries({
    html: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    mjs: "text/javascript; charset=utf-8",
    json: "application/json",
    webmanifest: "application/manifest+json",
    wasm: "application/wasm",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    avif: "image/avif",
    gif: "image/gif",
    ico: "image/x-icon",
    webp: "image/webp",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf",
    otf: "font/otf",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    mp4: "video/mp4",
    webm: "video/webm",
    txt: "text/plain; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    pdf: "application/pdf",
  }),
);
type Snapshot = Map<string, Uint8Array>;
type Fork = typeof import("electron").utilityProcess.fork;

function safePath(name: string) {
  return (
    !/[\\:?#\p{Cc}]/u.test(name) &&
    name.split("/").every((part) => part && !part.startsWith(".") && part !== "node_modules")
  );
}

function snapshot(message: unknown): Snapshot {
  if (message === "missing") throw new Error("В проекте не найден установленный Vite.");
  if (message === "large")
    throw new Error("Сборка слишком велика для просмотра (до 32 МиБ и 2048 файлов).");
  if (!Array.isArray(message) || message.length > 2048) throw new Error(BUILD_ERROR);
  const files: Snapshot = new Map();
  let bytes = 0;
  for (const entry of message) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error(BUILD_ERROR);
    const [name, data] = entry;
    if (
      typeof name !== "string" ||
      !safePath(name) ||
      files.has(name) ||
      !(data instanceof Uint8Array)
    )
      throw new Error(BUILD_ERROR);
    bytes += data.byteLength;
    if (bytes > MAX_PROJECT) throw new Error(BUILD_ERROR);
    files.set(name, data);
  }
  if (!files.has("index.html")) throw new Error(BUILD_ERROR);
  return files;
}

function build(root: string, signal: AbortSignal, fork: Fork): Promise<Snapshot> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error(CANCELLED));
    if (!isAbsolute(root) || /^[\\/]{2}/.test(root)) return reject(new Error(BUILD_ERROR));
    const appDir = join(import.meta.dirname, "../..");
    const script = join(
      basename(appDir) === "app.asar" ? `${appDir}.unpacked` : appDir,
      "resources",
      "preview-project.cjs",
    );
    let child: UtilityProcess;
    try {
      child = fork(script, [], {
        cwd: root,
        env: {},
        execArgv: [],
        stdio: "ignore",
        serviceName: "Luna Vite Preview",
      });
    } catch {
      reject(new Error(BUILD_ERROR));
      return;
    }
    let result: Snapshot | undefined;
    let failure: Error | undefined;
    let spawned = false;
    function stop(error: Error) {
      failure = error;
      result = undefined;
      if (spawned) child.kill();
      reject(error);
    }
    const cancel = () => stop(new Error(CANCELLED));
    signal.addEventListener("abort", cancel, { once: true });
    child.once("exit", () => {
      signal.removeEventListener("abort", cancel);
      if (result && !signal.aborted) resolve(result);
      else reject(failure ?? new Error(BUILD_ERROR));
    });
    child.once("error", () => stop(new Error(BUILD_ERROR)));
    child.once("message", (message: unknown) => {
      if (failure) return;
      try {
        result = snapshot(message);
      } catch (error) {
        stop(error instanceof Error ? error : new Error(BUILD_ERROR));
        return;
      }
      // Данные уже скопированы. Дожидаемся exit, не оставляем сборщик при просмотре.
      child.kill();
    });
    child.once("spawn", () => {
      spawned = true;
      // До spawn kill() может вернуть false.
      if (signal.aborted || failure) {
        child.kill();
        return;
      }
      try {
        child.postMessage({ root, parent: process.pid });
      } catch {
        stop(new Error(BUILD_ERROR));
      }
    });
    if (signal.aborted) cancel();
  });
}

// Во внешнем браузере нет prepareGuest/CDP. Ставим защиту до первого скрипта страницы.
// WebRTC и системные диалоги выбора файлов не покрываются connect-src.
const GUARD = Buffer.from(`<!doctype html><script>(() => {
  for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection",
    "RTCIceTransport", "WebTransport", "showOpenFilePicker", "showSaveFilePicker",
    "showDirectoryPicker", "EyeDropper", "print"]) {
    Object.defineProperty(window, key, { value: undefined, writable: false, configurable: false });
  }
  window.navigation?.addEventListener("navigate", e => {
    if (!e.hashChange) e.preventDefault();
  });
  addEventListener("click", e => {
    if (e.target.closest?.('input[type=file],a[href]:not([href^="#"]),area[href]')) e.preventDefault();
  }, true);
})();</script>`);

// Читаем только начало, не декодируем и не копируем весь снимок на каждый GET.
function withoutDoctype(data: Uint8Array) {
  const start = Buffer.from(data.subarray(0, 128)).toString("latin1");
  const skip = /^(?:\xef\xbb\xbf)?(?:[ \t\n\r]*<!doctype html>)?/i.exec(start);
  return data.subarray(skip?.[0].length ?? 0);
}

function documentPolicy(project?: URL) {
  // 'self' в sandbox с opaque origin недостаточно. Только каталог этого снимка.
  const local = project ? ` ${project.href}` : "";
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src 'unsafe-inline'${local}`,
    `style-src 'unsafe-inline'${local}`,
    `img-src data: blob:${local}`,
    `font-src data: blob:${local}`,
    `media-src data: blob:${local}`,
    "connect-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function browserAsset(headers: IncomingHttpHeaders, type: string) {
  const mode = headers["sec-fetch-mode"];
  const cors = mode === "cors" && headers.origin === "null";
  const plain = mode === "no-cors" && headers.origin === undefined;
  if (!cors && !plain) return false;
  const dest = headers["sec-fetch-dest"];
  if (type.startsWith("text/javascript")) return dest === "script";
  if (type.startsWith("text/css")) return dest === "style";
  return (
    (dest === "image" || dest === "font" || dest === "audio" || dest === "video") &&
    type.startsWith(`${dest}/`)
  );
}

function serve(
  files: Snapshot,
  signal: AbortSignal,
  onExit: () => void,
  onActivity?: () => void,
  standalone = false,
): Promise<URL> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error(CANCELLED));
    let url: URL | undefined;
    let stopped = false;
    // Origin: null не идентифицирует страницу. Отдельный непредсказуемый путь
    // даёт доступ к её относительным ресурсам, в том числе после возобновления.
    const prefix = `/${randomUUID()}/`;
    const server = createServer((req, res) => {
      const deny = (status: number) => {
        res.writeHead(status, { Connection: "close" });
        res.end();
      };
      if (req.method !== "GET") return deny(405);
      const { headers } = req;
      if (!url || stopped || headers.host !== url.host) return deny(403);
      const path = req.url?.split("?", 1)[0];
      const browser = path?.startsWith(prefix);
      const local =
        (headers.origin === undefined || headers.origin === url.origin) &&
        headers["sec-fetch-site"] !== "cross-site";
      if (!local && (!browser || standalone)) return deny(403);
      if (!path || !safeSitePath(path) || (!browser && onActivity)) return deny(404);
      const relative = path.slice(browser ? prefix.length : 1);
      let name: string;
      try {
        name = decodeURIComponent(relative || "index.html");
      } catch {
        return deny(404);
      }
      const type = TYPES.get(extname(name).slice(1).toLowerCase()) ?? "application/octet-stream";
      const asset = browser && !standalone && browserAsset(headers, type);
      if (!local && !asset) return deny(403);
      const data = safePath(name) ? files.get(name) : undefined;
      if (!data) return deny(404);
      const html = type.startsWith("text/html");
      // Внутренний loadSite читает исходник без вставок. При прямом открытии
      // такого же адреса браузером переводим документ в отдельный каталог.
      if (html && !browser && headers["sec-fetch-mode"] === "navigate") {
        res.writeHead(302, { Location: prefix + relative, "Cache-Control": "no-store" });
        return res.end();
      }
      // loadSite запрашивает исходный HTML для собственной изоляции в Electron.
      // Даже при подделке этих заголовков сырой ответ запрещает выполнение скриптов.
      const source =
        !standalone &&
        !headers["sec-fetch-mode"] &&
        headers.accept === "text/html" &&
        headers["accept-encoding"] === "identity";
      const guarded = html && browser && !source;
      const body = guarded ? withoutDoctype(data) : data;
      res.writeHead(200, {
        "Content-Type": type,
        "Content-Length": body.byteLength + (guarded ? GUARD.byteLength : 0),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": asset ? "cross-origin" : "same-origin",
        ...(asset && headers.origin === "null" ? { "Access-Control-Allow-Origin": "null" } : {}),
        "Content-Security-Policy": guarded
          ? documentPolicy(standalone ? undefined : new URL(prefix, url))
          : "sandbox; default-src 'none'; frame-ancestors 'none'",
        "X-Frame-Options": "DENY",
        "X-DNS-Prefetch-Control": "off",
        "Referrer-Policy": "no-referrer",
        "Permissions-Policy":
          "camera=(), microphone=(), geolocation=(), fullscreen=(), display-capture=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), serial=(), hid=()",
      });
      if (onActivity) res.once("finish", onActivity);
      if (guarded) res.write(GUARD);
      res.end(body);
    });
    const stop = () => {
      if (stopped) return;
      stopped = true;
      signal.removeEventListener("abort", stop);
      files.clear();
      server.close();
      server.closeAllConnections();
      if (!url) reject(new Error(signal.aborted ? CANCELLED : SERVER_ERROR));
      else if (!signal.aborted) onExit();
    };
    signal.addEventListener("abort", stop, { once: true });
    server.once("error", stop);
    server.once("close", stop);
    server.listen(0, HOST, () => {
      const address = server.address();
      // abort мог произойти между listen и завершением привязки сокета.
      if (stopped) {
        server.close();
        return;
      }
      if (!address || typeof address === "string") return stop();
      url = new URL(`http://${HOST}:${address.port}${onActivity ? prefix : "/"}`);
      resolve(new URL(url));
    });
  });
}

/** Автономный документ без каталога проекта и без доступа к его ресурсам. */
export async function serveHtml(
  html: string,
  signal: AbortSignal,
  onExit: () => void,
  onActivity: () => void,
): Promise<URL> {
  if (signal.aborted) throw new Error(CANCELLED);
  if (Buffer.byteLength(html) > MAX_PREVIEW_HTML || html.includes("\0"))
    throw new Error("Недопустимый HTML для просмотра.");
  return serve(new Map([["index.html", Buffer.from(html)]]), signal, onExit, onActivity, true);
}

type CacheHandler = (data: Uint8Array) => void;

async function cacheProject(files: Snapshot, signal: AbortSignal, onCache: CacheHandler) {
  if (signal.aborted) return;
  const raw = serialize([...files]);
  if (raw.byteLength > MAX_SERIALIZED) return;
  const data = await compress(raw, { maxOutputLength: MAX_CACHE });
  if (!signal.aborted && data.byteLength <= MAX_CACHE) onCache(data);
}

/** Только для полученного через onCache снимка в памяти доверенного main. */
export async function resumeProject(
  data: Uint8Array,
  signal: AbortSignal,
  onExit: () => void,
  onActivity: () => void,
): Promise<URL> {
  if (signal.aborted) throw new Error(CANCELLED);
  let files: Snapshot;
  try {
    if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength > MAX_CACHE)
      throw new Error();
    const raw = await decompress(data, { maxOutputLength: MAX_SERIALIZED });
    if (signal.aborted || raw.byteLength > MAX_SERIALIZED) throw new Error();
    files = snapshot(deserialize(raw));
  } catch {
    throw new Error(signal.aborted ? CANCELLED : "Не удалось восстановить снимок проекта.");
  }
  return serve(files, signal, onExit, onActivity);
}

/** Только после нативного подтверждения доверенного проекта. Сигнал владеет и сборкой, и сервером. */
export function startProject(
  root: string,
  signal: AbortSignal,
  onExit: () => void,
  onActivity?: () => void,
  onCache?: CacheHandler,
): Promise<URL> {
  return runProject(
    root,
    signal,
    onExit,
    (...args) => {
      const { utilityProcess }: typeof import("electron") = createRequire(import.meta.url)(
        "electron",
      );
      return utilityProcess.fork(...args);
    },
    onActivity,
    onCache,
  );
}

/** Подстановка Electron в тестах. */
export async function runProject(
  root: string,
  signal: AbortSignal,
  onExit: () => void,
  fork: Fork,
  onActivity?: () => void,
  onCache?: CacheHandler,
): Promise<URL> {
  const files = await build(root, signal, fork);
  const url = await serve(files, signal, onExit, onActivity);
  // Сначала отдаём URL. Отсутствие места для кэша не мешает текущему просмотру.
  if (onCache)
    setImmediate(() => {
      void cacheProject(files, signal, onCache).catch(() => {});
    });
  return url;
}
