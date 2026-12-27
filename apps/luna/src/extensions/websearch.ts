/**
 * Встроенный веб-поиск. Сначала настроенные Tavily и Brave, затем DuckDuckGo.
 * При отказе HTML-поиска используем ограниченный по частоте Exa MCP без ключа.
 *
 * Безопасность: каждый запрос идёт через `safeFetch` (ключ не уходит на чужой origin при
 * переадресации), тело читается не больше 1 MiB, заголовки и сниппеты — простой текст без
 * HTML, в тексте ошибки — только `HTTP <код>` или класс ошибки сети, никогда ключ.
 */
import { argsPreview, fail, jsonTool, ok, pyRepr, safeFetch, type Tool } from "@luna/core";
import { parseSse } from "@luna/protocol";
import { OFFLINE_REFUSAL } from "../offline.ts";

type Env = Record<string, string | undefined>;

/** Таймаут бэкенда с ключом (Python `_TIMEOUT_SECONDS`). */
const TIMEOUT_MS = 15_000;
/** Таймаут бесплатного запасного (Python `_DDGS_TIMEOUT_SECONDS`). */
const KEYLESS_TIMEOUT_MS = 10_000;
/** Сколько байт ответа читается. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface SearchDeps {
  env: Env;
  fetch: typeof fetch;
  /** Настройка может измениться между попытками. */
  offline?: () => boolean;
  /** Отмена хода. */
  signal?: AbortSignal | undefined;
}

export interface Hit {
  title: string;
  url: string;
  snippet: string;
}

/** Ошибка бэкенда, чей текст безопасно показать модели. */
class SearchError extends Error {
  override name = "SearchError";
}

class OfflineSearch extends SearchError {
  constructor() {
    super(`${OFFLINE_REFUSAL}web search is off`);
  }
}

/** Бэкенд поиска: `null` — не настроен (нет ключа). */
export interface Backend {
  name: string;
  search(query: string, maxResults: number, deps: SearchDeps): Promise<Hit[] | null>;
}

/** Запрос через `safeFetch` с таймаутом; не 2xx — `HTTP <код>`. */
async function request(
  url: string,
  init: RequestInit,
  deps: SearchDeps,
  timeoutMs: number,
): Promise<Response> {
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (deps.signal) signals.push(deps.signal);
  // Проверяем конфигурацию только перед реальным запросом, включая каждый редирект.
  const send = ((input, options) => {
    if (deps.offline?.()) throw new OfflineSearch();
    return deps.fetch(input, options);
  }) as typeof fetch;
  const res = await safeFetch(send)(url, { ...init, signal: AbortSignal.any(signals) });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new SearchError(`HTTP ${res.status}`);
  }
  return res;
}

/** Тело ответа, но не больше `MAX_RESPONSE_BYTES`; `truncated` — было больше. */
async function readCapped(res: Response): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (reader === undefined) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > MAX_RESPONSE_BYTES) {
      chunks.push(value.subarray(0, MAX_RESPONSE_BYTES - size));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

/** JSON-ответ целиком (обрезанный JSON не разобрать — `response too large`). */
async function readJson(res: Response): Promise<unknown> {
  const { text, truncated } = await readCapped(res);
  if (truncated) throw new SearchError("response too large");
  return JSON.parse(text) as unknown;
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Именованные сущности, которые встречаются в выдаче поисковиков. */
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
};

/** Раскрыть HTML-сущности (`&amp;` → `&`, `&#39;`, `&#x2014;`); неизвестные — как есть. */
function decodeEntities(text: string): string {
  return text.replace(/&(#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

/** Простой текст из фрагмента HTML: без тегов и сущностей, пробелы схлопнуты. */
export function stripHtml(text: string): string {
  return decodeEntities(text.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

const hit = (title: unknown, url: unknown, snippet: unknown): Hit => ({
  title: stripHtml(str(title)),
  url: str(url).trim(),
  snippet: stripHtml(str(snippet)),
});

const key = (env: Env, name: string): string => (env[name] ?? "").trim();

/** Tavily (`TAVILY_API_KEY`) — тот же бэкенд, что советует OpenCode. */
const tavily: Backend = {
  name: "tavily",
  async search(query, maxResults, deps) {
    const apiKey = key(deps.env, "TAVILY_API_KEY");
    if (!apiKey) return null;
    const res = await request(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query, max_results: maxResults }),
      },
      deps,
      TIMEOUT_MS,
    );
    return list(record(await readJson(res)).results)
      .slice(0, maxResults)
      .map((r) => hit(record(r).title, record(r).url, record(r).content));
  },
};

/** Brave Search (`BRAVE_API_KEY`). */
const brave: Backend = {
  name: "brave",
  async search(query, maxResults, deps) {
    const apiKey = key(deps.env, "BRAVE_API_KEY");
    if (!apiKey) return null;
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(maxResults));
    const res = await request(
      url.href,
      { method: "GET", headers: { Accept: "application/json", "X-Subscription-Token": apiKey } },
      deps,
      TIMEOUT_MS,
    );
    return list(record(record(await readJson(res)).web).results)
      .slice(0, maxResults)
      .map((r) => hit(record(r).title, record(r).url, record(r).description));
  },
};

/** Значение атрибута `name` открывающего тега `tag` (сущности раскрыты). */
function attr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return match ? decodeEntities(match[1] ?? match[2] ?? "") : undefined;
}

/** Ссылка `<a>` с классом `cls`: открывающий тег, содержимое и позиция. */
function anchors(html: string, cls: string): Array<{ tag: string; inner: string; at: number }> {
  const re = new RegExp(
    `(<a\\b[^>]*\\bclass\\s*=\\s*["'][^"']*\\b${cls}\\b[^"']*["'][^>]*>)([\\s\\S]*?)</a\\s*>`,
    "gi",
  );
  return [...html.matchAll(re)].map((m) => ({
    tag: m[1] as string,
    inner: m[2] as string,
    at: m.index,
  }));
}

/**
 * Настоящий адрес результата: переадресация `//duckduckgo.com/l/?uddg=<url>` раскрывается;
 * реклама (`duckduckgo.com/y.js`) и не-http(s) ссылки — `undefined`.
 */
function resultUrl(href: string): string | undefined {
  let url: URL;
  try {
    url = new URL(href, "https://duckduckgo.com/");
  } catch {
    return undefined;
  }
  if (url.hostname.endsWith("duckduckgo.com")) {
    const target = url.pathname === "/l/" ? url.searchParams.get("uddg") : null;
    if (target === null) return undefined;
    try {
      url = new URL(target);
    } catch {
      return undefined;
    }
  }
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
}

/** Разобрать HTML-выдачу DuckDuckGo; разметка не распознана — `unrecognised response`. */
export function parseDuckDuckGo(html: string, maxResults: number): Hit[] {
  const titles = anchors(html, "result__a");
  if (titles.length === 0) {
    if (/\bclass\s*=\s*["'][^"']*\bno-results\b/i.test(html)) return [];
    throw new SearchError("unrecognised response");
  }
  const snippets = anchors(html, "result__snippet");
  const hits: Hit[] = [];
  titles.forEach((title, i) => {
    const url = resultUrl(attr(title.tag, "href") ?? "");
    if (url === undefined) return;
    const end = titles[i + 1]?.at ?? Number.POSITIVE_INFINITY;
    const snippet = snippets.find((s) => s.at > title.at && s.at < end);
    hits.push({ title: stripHtml(title.inner), url, snippet: stripHtml(snippet?.inner ?? "") });
  });
  return hits.slice(0, maxResults);
}

/** Без браузерного `User-Agent` DuckDuckGo отвечает страницей-заглушкой без результатов. */
const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** HTML-поиск без ключа. */
const duckduckgo: Backend = {
  name: "duckduckgo",
  async search(query, maxResults, deps) {
    const res = await request(
      "https://html.duckduckgo.com/html/",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "text/html",
          "User-Agent": BROWSER_UA,
        },
        body: new URLSearchParams({ q: query }).toString(),
      },
      deps,
      KEYLESS_TIMEOUT_MS,
    );
    // HTML можно разбирать и обрезанным: результаты — в начале страницы
    return parseDuckDuckGo((await readCapped(res)).text, maxResults);
  },
};

/** Exa может вернуть JSON или SSE. Не ждём закрытия потока после ответа на наш вызов. */
async function exaReply(res: Response) {
  const type = res.headers.get("content-type")?.toLowerCase() ?? "";
  if (type.includes("application/json")) return record(await readJson(res));
  if (type.includes("text/event-stream") && res.body) {
    let size = 0;
    const limited = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > MAX_RESPONSE_BYTES) throw new SearchError("response too large");
          controller.enqueue(chunk);
        },
      }),
    );
    for await (const event of parseSse(limited)) {
      if (!event.data.trim()) continue;
      const reply = record(JSON.parse(event.data));
      if (reply.id === 1) return reply;
    }
  } else {
    await res.body?.cancel().catch(() => {});
  }
  throw new SearchError("unrecognised response");
}

function exaHits(reply: Record<string, unknown>, maxResults: number): Hit[] {
  if (reply.jsonrpc !== "2.0" || reply.id !== 1) throw new SearchError("unrecognised response");
  const result = record(reply.result);
  if (reply.error || result.isError) throw new SearchError("search failed");
  const hits: Hit[] = [];
  for (const part of list(result.content)) {
    const block = record(part);
    if (block.type !== "text") continue;
    const text = str(block.text).replaceAll("\r\n", "\n").trim();
    if (/^No (?:search )?results (?:were )?found\b/i.test(text)) return hits;
    // Один текстовый блок может содержать несколько результатов.
    for (const entry of text.split(/^---\n+(?=Title:)/m)) {
      const fields = /^Title: *([^\n]+)\nURL: *(https?:\/\/\S+)[^\n]*\n?/.exec(entry);
      if (!fields?.[2]) continue;
      const url = URL.parse(fields[2]);
      if (!url || url.username || url.password) continue;
      const snippet = entry
        .slice(fields[0].length)
        .replace(/^(?:(?:Published|Author):[^\n]*\n)*(?:Highlights|Text):\s*/, "");
      hits.push(hit(fields[1]?.slice(0, 300), url.href, snippet.trimEnd().slice(0, 900)));
      if (hits.length === maxResults) return hits;
    }
  }
  if (!hits.length) throw new SearchError("unrecognised response");
  return hits;
}

const exa: Backend = {
  name: "exa",
  async search(query, maxResults, deps) {
    const res = await request(
      "https://mcp.exa.ai/mcp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "web_search_exa", arguments: { query, numResults: maxResults } },
        }),
      },
      deps,
      KEYLESS_TIMEOUT_MS,
    );
    return exaHits(await exaReply(res), maxResults);
  },
};

export const BACKENDS: readonly Backend[] = [tavily, brave, duckduckgo, exa];

function formatResults(query: string, source: string, hits: Hit[]): string {
  if (hits.length === 0) return `No results for ${pyRepr(query)} (via ${source}).`;
  const lines = [`Results for ${pyRepr(query)} (via ${source}):`];
  for (const h of hits) lines.push(`- ${h.title} — ${h.url}\n  ${h.snippet}`);
  return lines.join("\n");
}

/** Текст ошибки бэкенда без секретов: свой текст или только класс ошибки. */
const reason = (err: unknown): string =>
  err instanceof SearchError ? err.message : err instanceof Error ? err.name : typeof err;

/** Перебрать бэкенды по приоритету; результат — текст для модели. */
async function runSearch(
  query: string,
  maxResults: number,
  deps: SearchDeps,
  backends: readonly Backend[] = BACKENDS,
): Promise<{ text: string; failed: boolean }> {
  const n = Math.max(1, Math.min(Math.trunc(maxResults), 10));
  const errors: string[] = [];
  for (const backend of backends) {
    deps.signal?.throwIfAborted();
    let hits: Hit[] | null;
    try {
      hits = await backend.search(query, n, deps);
    } catch (err) {
      // отмена хода — не повод пробовать следующий бэкенд
      deps.signal?.throwIfAborted();
      if (err instanceof OfflineSearch) return { text: err.message, failed: true };
      errors.push(`${backend.name}: ${reason(err)}`);
      continue;
    }
    if (hits === null) continue;
    return { text: formatResults(query, backend.name, hits), failed: false };
  }
  return {
    failed: true,
    text: errors.length
      ? `Web search failed on every configured backend: ${errors.join("; ")}`
      : "No web search backend is available: set TAVILY_API_KEY or BRAVE_API_KEY.",
  };
}

export async function searchWeb(
  query: string,
  maxResults: number,
  deps: SearchDeps,
  backends: readonly Backend[] = BACKENDS,
): Promise<string> {
  return (await runSearch(query, maxResults, deps, backends)).text;
}

const DESCRIPTION = `Search the web: title, URL and snippet of the top results.
Cite sources with Markdown links using the exact URLs from the results. Never invent reference IDs or use internal citation tokens.

Uses Tavily (TAVILY_API_KEY) or Brave (BRAVE_API_KEY) when configured and
falls back to DuckDuckGo, then Exa without API keys. Use it for anything beyond
your training knowledge: current events, library/API versions, live docs.`;

/** Инструмент `web_search`; по умолчанию — `process.env` и глобальный `fetch`. */
export function makeWebSearch(deps: Partial<Omit<SearchDeps, "signal">> = {}): Tool {
  return jsonTool({
    name: "web_search",
    description: DESCRIPTION,
    properties: {
      query: { type: "string", description: "What to search for." },
      max_results: { type: "integer", description: "1-10 results.", default: 5 },
    },
    required: ["query"],
    mutating: false,
    describe: (args) => argsPreview(args),
    async run(args, ctx) {
      const maxResults = typeof args.max_results === "number" ? args.max_results : 5;
      const { text, failed } = await runSearch(String(args.query ?? ""), maxResults, {
        ...deps,
        env: deps.env ?? process.env,
        // глобальный fetch — на момент вызова (не при сборке агента)
        fetch: deps.fetch ?? (((input, init) => fetch(input, init)) as typeof fetch),
        signal: ctx.signal,
      });
      return failed ? fail(text) : ok(text);
    },
  });
}

/** `web_search` поверх `process.env` и глобального `fetch`. */
export const webSearch: Tool = makeWebSearch();
