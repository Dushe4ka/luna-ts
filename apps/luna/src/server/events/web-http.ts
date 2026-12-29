import { BlockList, isIP } from "node:net";
import { assertTarget, directFetch } from "@luna/core";
import { userOffline } from "../../config/config.ts";
import { closedEdition } from "../../extensions/pi-pack.ts";
import { resolvePluginPolicy } from "../../plugins/policy.ts";
import { EventProblem, type ScanOptions } from "./types.ts";

export const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_XML_BYTES = 2 * 1024 * 1024;
const INVALID = "Укажите публичный HTTPS-адрес без логина, пароля и токенов.";
const FORBIDDEN = "Доступ к сайту запрещён настройками сети.";

// Специальные диапазоны IANA. Для IPv6 принимаем только глобальный unicast,
// исключая служебные, тестовые и переходные сети (включая 6to4).
const reserved = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  reserved.addSubnet(network, prefix);
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
reserved.addSubnet("3fff::", 20, "ipv6");

function publicIP(address: string) {
  const family = isIP(address);
  if (family === 4) return !reserved.check(address);
  return (
    family === 6 &&
    /^[23][a-f\d]{3}:/i.test(address) &&
    !address.includes("%") &&
    !reserved.check(address, "ipv6")
  );
}

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, "");
}

const secret =
  /key|password|secret|token|auth|signature|session|credential|^(sig|sid|login|user|pwd|pass|code)$/i;

/** Ссылки из разметки только показываем. Для них тоже запрещены локальные адреса и секреты. */
export function webUrl(raw: string, base?: URL): URL | undefined {
  if (!raw || raw.length > 2048 || /[\\\p{Cc}]/u.test(raw)) return;
  if (!base && !/^https:\/\//i.test(raw)) return;
  const url = URL.parse(raw, base?.href);
  if (url?.protocol !== "https:" || url.username || url.password || (!base && url.hash)) return;
  url.hash = "";
  if (url.href.length > 2048) return;
  const host = hostname(url).replace(/\.$/, "");
  if (isIP(host)) {
    if (!publicIP(host)) return;
  } else if (
    !host.includes(".") ||
    /\.(?:localhost|local|lan|internal|home|home\.arpa|onion)$/.test(host)
  )
    return;
  for (const [key, value] of url.searchParams) {
    if (
      secret.test(key) ||
      /(?:https?:\/\/[^/\s]+@|bearer\s|(?:token|key|sig|password|secret)=)/i.test(value)
    )
      return;
  }
  if (base && url.search) {
    // Сверяем декодированные имена, но сохраняем исходные пары. searchParams.delete
    // перекодирует весь запрос, в частности заменяет %20 на +.
    const keys = url.searchParams.keys();
    const parts = url.search.slice(1).split("&");
    const kept = parts.filter(
      (part) => !part || !/^(?:utm_.*|fbclid|gclid|yclid)$/i.test(keys.next().value ?? ""),
    );
    if (kept.length !== parts.length) url.search = kept.length ? `?${kept.join("&")}` : "";
  }
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return;
  }
  if (
    /[\p{Cc}\\]/u.test(path) ||
    /(?:^|[/;?&])(?:access[_-]?token|token|api[_-]?key|secret|password|auth|session|signature|sig)[=/:]/i.test(
      path,
    )
  )
    return;
  return url;
}

export function sourceUrl(raw: string): URL {
  const url = webUrl(raw);
  if (!url) throw new EventProblem(INVALID);
  return url;
}

function allowed(url: URL, allowUrl: ScanOptions["allowUrl"]) {
  try {
    if (closedEdition()) return false;
    if (allowUrl) return allowUrl(new URL(url));
    const policy = resolvePluginPolicy({ env: process.env, offline: userOffline(process.env) });
    if (policy.mode !== "online") return false;
    assertTarget(policy, "result", url);
    return true;
  } catch {
    return false;
  }
}

export interface Validators {
  etag?: string;
  modified?: string;
}

/** Ограничиваем и проверяем заголовки и из ответа, и из сохранённого курсора. */
export function validators(etag: unknown, modified: unknown): Validators {
  const result: Validators = {};
  if (typeof etag === "string" && /^(?:W\/)?"[\w.:/+~-]{1,200}"$/.test(etag)) result.etag = etag;
  if (
    typeof modified === "string" &&
    modified.length === 29 &&
    new Date(modified).toUTCString() === modified
  )
    result.modified = modified;
  return result;
}

async function body(response: Response, signal: AbortSignal, xml: boolean) {
  const maxBytes = xml ? MAX_XML_BYTES : MAX_PAGE_BYTES;
  const tooBig = xml ? "Лента больше 2 МиБ." : "Страница больше 1 МиБ.";
  if (Number(response.headers.get("content-length")) > maxBytes) throw new EventProblem(tooBig);
  const reader = response.body?.getReader();
  if (!reader) throw new EventProblem("Сайт вернул пустой ответ.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new EventProblem(tooBig);
      if (value.byteLength) chunks.push(value);
    }
    signal.throwIfAborted();
    if (!size) throw new EventProblem("Сайт вернул пустой ответ.");
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
    } catch {
      throw new EventProblem("Нужна страница или лента в кодировке UTF-8.");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

/** Общая проверка DNS и привязка соединения к проверенному IP для чтения страниц и API. */
export async function fetchPublic(
  url: URL,
  headers: Headers,
  signal: AbortSignal,
  allowUrl: ScanOptions["allowUrl"],
  write?: { method: "POST" | "PUT" | "PATCH" | "DELETE"; body?: string; submit: () => boolean },
) {
  url = sourceUrl(url.href);
  signal.throwIfAborted();
  if (!allowed(url, allowUrl)) throw new EventProblem(FORBIDDEN);
  const host = hostname(url);
  const target = new URL(url);
  if (!isIP(host)) {
    const addresses = await Bun.dns.lookup(host, { backend: "system" });
    signal.throwIfAborted();
    const first = addresses[0];
    if (!first) throw new EventProblem("Не удалось определить адрес сайта.");
    if (!addresses.every(({ address }) => publicIP(address))) throw new EventProblem(INVALID);
    // После проверки не разрешаем имя повторно. Для HTTP и TLS сохраняем исходное имя.
    target.hostname = first.family === 6 ? `[${first.address}]` : first.address;
    if (!publicIP(hostname(target))) throw new EventProblem(INVALID);
    if (!allowed(url, allowUrl)) throw new EventProblem(FORBIDDEN);
  }

  signal.throwIfAborted();
  headers.set("host", url.host);
  // Фиксируем отправку только после проверки DNS, непосредственно перед fetch.
  if (write && !write.submit()) throw new EventProblem(FORBIDDEN);
  return directFetch(fetch, target.href, {
    method: write?.method ?? "GET",
    ...(write?.body === undefined ? {} : { body: write.body }),
    headers,
    credentials: "omit",
    keepalive: false,
    signal,
    ...(isIP(host) ? {} : { tls: { serverName: host } }),
  });
}

async function request(
  url: URL,
  cache: Validators,
  signal: AbortSignal,
  allowUrl: ScanOptions["allowUrl"],
) {
  const headers = new Headers({
    accept:
      "text/html, application/xhtml+xml, application/rss+xml, application/atom+xml, application/xml, text/xml, text/plain",
  });
  if (cache.etag) headers.set("If-None-Match", cache.etag);
  if (cache.modified) headers.set("If-Modified-Since", cache.modified);
  signal.throwIfAborted();
  const response = await fetchPublic(url, headers, signal, allowUrl);
  try {
    signal.throwIfAborted();
    const next = validators(response.headers.get("etag"), response.headers.get("last-modified"));
    if (response.status === 304 && (cache.etag || cache.modified))
      return { cache: { ...cache, ...next }, content: null };
    if (response.status >= 300 && response.status < 400)
      throw new EventProblem("Сайт перенаправляет запрос. Укажите конечный HTTPS-адрес.");
    if (response.status !== 200)
      throw new EventProblem(`Сайт ответил с кодом HTTP ${response.status}.`);
    const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    const xml = /^(?:text\/xml|application\/(?:xml|(?:rss|atom)\+xml))$/.test(type);
    if (type && !xml && !["text/html", "text/plain", "application/xhtml+xml"].includes(type))
      throw new EventProblem("Сайт должен вернуть HTML, текст или ленту RSS/Atom.");
    const text = await body(response, signal, xml);
    return { cache: next, content: { type, text } };
  } finally {
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
  }
}

/** Общий срок для DNS, подключения и тела. DNS может не поддерживать AbortSignal. */
export async function readWeb(url: URL, cache: Validators, options: ScanOptions) {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]);
  const cancelled = Promise.withResolvers<never>();
  const stop = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([request(url, cache, signal, options.allowUrl), cancelled.promise]);
  } catch (error) {
    if (options.signal.aborted) throw new EventProblem("Проверка сайта отменена.");
    if (signal.aborted) throw new EventProblem("Сайт не ответил за 10 секунд.");
    if (error instanceof EventProblem) throw error;
    throw new EventProblem("Не удалось загрузить страницу. Проверьте адрес и соединение.");
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
