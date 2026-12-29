import { createHash } from "node:crypto";
import type { EventRule } from "@luna/protocol";
import { type EventItem, EventProblem, type Observation, type ScanOptions } from "./types.ts";
import { feedPage, MAX_FEED_ENTRIES } from "./web-feed.ts";
import { htmlPage, type Page, type Post, plain } from "./web-html.ts";
import {
  MAX_PAGE_BYTES,
  readWeb,
  sourceUrl,
  type Validators,
  validators,
  webUrl,
} from "./web-http.ts";

type WebSource = Extract<EventRule["source"], { type: "web" }>;
export interface Publication extends EventItem {
  publicationId?: string;
}
interface Cursor extends Validators {
  v: 1 | 2;
  scope: string;
  feed?: true;
  seen: string[];
  pending?: string[];
  queue?: string;
  blocks?: string[];
}

const MAX_PAGE_POSTS = 512;
// До 4096 отпечатков по 27 байт в JSON суммарно в seen, pending и blocks.
const MAX_CURSOR = 128 * 1024;
const MAX_POSTS = 128;
const PREVIEW_POSTS = 5;
const BLOCK = 512;
const FRAGMENT = 2400;

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function isDigest(id: unknown) {
  return typeof id === "string" && /^[a-f0-9]{24}$/.test(id);
}

function restore(raw: string | undefined, scope: string): Cursor | undefined {
  if (!raw || raw.length > MAX_CURSOR || Buffer.byteLength(raw) > MAX_CURSOR) return;
  try {
    const entry = JSON.parse(raw);
    const pending = entry?.pending === undefined ? [] : entry.pending;
    const blocks = entry?.blocks === undefined ? [] : entry.blocks;
    if (
      (entry?.v === 1 || entry?.v === 2) &&
      entry.scope === scope &&
      Array.isArray(entry.seen) &&
      Array.isArray(pending) &&
      Array.isArray(blocks) &&
      entry.seen.length + pending.length + blocks.length <= MAX_FEED_ENTRIES &&
      entry.seen.every(isDigest) &&
      blocks.every(isDigest) &&
      pending.every(isDigest)
    ) {
      return {
        v: entry.v,
        scope,
        ...(entry.feed === true && { feed: true }),
        seen: entry.seen,
        ...(blocks.length && { blocks }),
        ...(pending.length
          ? { pending, queue: isDigest(entry.queue) ? entry.queue : digest(raw) }
          : validators(entry.etag, entry.modified)),
      };
    }
  } catch {
    // Старая версия или оборванная запись. Следующая проверка задаёт новую точку отсчёта.
  }
  return;
}

export function webRemainder(cursor: string) {
  const { scope } = JSON.parse(cursor);
  const saved = isDigest(scope) && restore(cursor, scope);
  if (!saved) throw new EventProblem("Неизвестный формат снимка сайта.");
  return (saved.pending ?? []).map((id) => ({ id, state: "pending" }));
}

function parsePage(
  text: string,
  type: string,
  url: URL,
  posts: boolean,
): Page & { feed?: boolean } {
  try {
    if (text.includes("\0")) throw new EventProblem("Сайт вернул двоичные данные.");
    if (
      /(?:rss|atom)\+xml$/.test(type) ||
      /<(?:[\w.-]+:)?(?:rss|feed|RDF)(?:\s|\/?>)/i.test(text.slice(0, 4096))
    )
      return { ...feedPage(text, url, posts), feed: true };
    if (type === "application/xml" || type === "text/xml") {
      if (!/<html\b/i.test(text)) throw new EventProblem("Нужна лента RSS или Atom.");
      if (Buffer.byteLength(text) > MAX_PAGE_BYTES)
        throw new EventProblem("Страница больше 1 МиБ.");
    }
    if (type === "text/plain" && !/<[a-z!/]/i.test(text)) {
      const lines = new Set<string>();
      if (posts) {
        for (const [raw] of text.matchAll(/[^\n]+/g)) {
          const line = plain(raw);
          if (line) lines.add(line);
          if (lines.size > MAX_PAGE_POSTS) break;
        }
      }
      return {
        title: "",
        text: plain(text),
        posts: Array.from(lines, (line) => ({ title: line, text: line })),
      };
    }
    return htmlPage(text, posts ? url : undefined);
  } catch (e) {
    if (e instanceof EventProblem) throw e;
    throw new EventProblem("Не удалось разобрать страницу или ленту RSS/Atom.");
  }
}

function clipped(value: string, limit: number) {
  return value.slice(0, limit).toWellFormed();
}

// У страницы могут одновременно измениться шапка, новость и подвал. Распределяем
// короткие выдержки между изменениями. Содержимое страницы в курсор не попадает.
function changedText(text: string, previous: string[] | undefined) {
  const blocks: string[] = [];
  for (let i = 0; i < text.length; i += BLOCK) {
    // Перекрытие на одну позицию сохраняет пару UTF-16 на стыке блоков.
    blocks.push(digest(text.slice(i, i + BLOCK + 1)));
  }
  if (blocks.length >= MAX_FEED_ENTRIES)
    throw new EventProblem("Слишком много текста на странице.");
  if (!previous || text.length <= FRAGMENT) return { blocks, text: text.slice(0, FRAGMENT) };
  const changes = blocks.flatMap((hash, i) => (hash !== previous[i] ? [i] : []));
  // Удаление целых блоков в конце может оставить совпадающий префикс.
  if (!changes.length) return { blocks, text: text.slice(-FRAGMENT).toWellFormed() };
  const first = changes[0] ?? 0;
  const last = changes.at(-1) ?? first;
  if (last - first <= 3) {
    const margin = (FRAGMENT - (last - first + 1) * BLOCK) / 2;
    const start = Math.max(0, Math.min(first * BLOCK - margin, text.length - FRAGMENT));
    return { blocks, text: text.slice(start, start + FRAGMENT).toWellFormed() };
  }
  const count = Math.min(changes.length, 4);
  const size = FRAGMENT / count - 8;
  const pieces = Array.from({ length: count }, (_, n) => {
    const block = changes[Math.round((n * (changes.length - 1)) / (count - 1))] ?? first;
    const start = Math.max(0, Math.min(block * BLOCK - (size - BLOCK) / 2, text.length - size));
    return text.slice(start, start + size).toWellFormed();
  });
  return { blocks, text: pieces.join("\n…\n") };
}

// Пустой результат планировщик скрывает. Один раз сообщаем об исчезновении
// через EventProblem, сохраняя курсор для повтора. Не задерживаем очередь навсегда.
const reported = new Set<string>();

function missingPosts(previous: Cursor | undefined, candidates: Map<string, Post>) {
  if (!previous?.pending || !previous.queue) return;
  const lost = previous.pending.filter((id) => !candidates.has(id)).length;
  if (!lost) return;
  const detail = `Пропущено отложенных публикаций — ${lost}. К моменту проверки их уже не было в источнике.`;
  if (reported.has(previous.queue)) return detail;
  if (reported.size >= 512) reported.delete(reported.values().next().value ?? "");
  reported.add(previous.queue);
  throw new EventProblem(`${detail} Luna повторит проверку.`);
}

function event(id: string, post: Post, url: URL, textLimit: number): EventItem {
  const heading = (post.title || post.text || url.hostname).replace(
    /https?:\/\/[^\s]+/gi,
    (raw) => webUrl(raw)?.href ?? "[ссылка скрыта]",
  );
  return {
    id,
    label: clipped(heading, 200),
    url: (post.url ?? url).href,
    ...(textLimit ? { text: clipped(post.text, textLimit) } : {}),
  };
}

/** В курсоре только отпечатки и валидаторы ответа. Проба всегда читает текущую
 * версию без условных заголовков и не продвигает сохранённое состояние. */
export async function scanWeb(
  source: WebSource,
  cursor: string | undefined,
  options: ScanOptions & { capture?: "rss" | "web" },
): Promise<Observation> {
  const url = sourceUrl(source.url);
  const scope = digest(`${source.mode}:${url.href}`);
  const previous = restore(cursor, scope);
  if (options.capture && cursor !== undefined && !previous)
    throw new EventProblem("Снимок сайта не соответствует источнику.");
  const { preview, needText, semantic } = options;
  const change = source.mode === "change";
  const sample = change && semantic && needText;
  const refresh = preview || (sample && previous?.seen.length && !previous.blocks);
  const { content, cache } = await readWeb(url, refresh ? {} : (previous ?? {}), options);
  if (!content) return { cursor: JSON.stringify({ ...previous, ...cache }), items: [] };

  const page = parsePage(content.text, content.type, url, !change);
  if (options.capture === "rss" && !page.feed) throw new EventProblem("Нужна лента RSS или Atom.");
  // HTML-заглушка с HTTP 200 не должна подменить ленту, её историю и ETag.
  if (
    !preview &&
    !page.feed &&
    previous &&
    (previous.feed || previous.seen.length + (previous.pending?.length ?? 0) > MAX_PAGE_POSTS)
  )
    throw new EventProblem("Вместо ленты RSS или Atom сайт вернул страницу. История сохранена.");
  const maxSeen = page.feed ? MAX_FEED_ENTRIES : MAX_PAGE_POSTS;
  if (options.signal.aborted) throw new EventProblem("Проверка сайта отменена.");
  const candidates = new Map<string, Post>();
  const publications = new Map<string, string>();
  const seen = new Set(previous?.seen);
  let blocks: string[] | undefined;
  if (change) {
    if (page.text) {
      const id = digest(page.text);
      let text = page.text;
      if (sample && !preview) {
        if (previous?.blocks && previous.seen[0] === id) blocks = previous.blocks;
        else ({ blocks, text } = changedText(text, previous?.blocks));
      }
      candidates.set(id, { title: page.title, text });
    }
  } else {
    for (const post of page.posts) {
      if (semantic && page.feed && !post.text) continue;
      const key = post.key || post.url?.href || post.title || post.text;
      const stable = digest(key);
      // Курсор D9.3 содержит только ID. Первое сравнение с ним не переиздаёт архив.
      const id = options.capture
        ? digest(JSON.stringify([stable, post.title, post.text, post.url?.href]))
        : stable;
      if (options.capture) {
        publications.set(id, stable);
        if (seen.delete(stable)) seen.add(id);
      }
      if (!candidates.has(id)) candidates.set(id, post);
      // Неполная точка отсчёта выдаст старую запись за новую при удалении первых записей.
      if (candidates.size > maxSeen)
        throw new EventProblem(`В источнике больше ${maxSeen} уникальных публикаций.`);
    }
  }

  // Старый заполненный курсор не различает архив за пределами 512 и новые
  // записи. Так же поступаем, если первым снимком была HTML-заглушка.
  const migrate =
    page.feed &&
    previous &&
    (previous.v === 1
      ? seen.size === MAX_PAGE_POSTS && candidates.size > MAX_PAGE_POSTS
      : !previous.feed) &&
    !previous.pending;
  const missing = !preview && missingPosts(previous, candidates);
  const items: EventItem[] = [];
  const current: string[] = [];
  const pending: string[] = [];
  const limit = needText ? (sample ? FRAGMENT : change ? 65_536 : 16_384) : 0;
  const batch = options.capture
    ? maxSeen
    : semantic
      ? preview
        ? 3
        : 5
      : preview
        ? PREVIEW_POSTS
        : MAX_POSTS;
  let fresh = 0;
  let truncated = false;
  // В быстро пополняемой ленте новые записи не должны вытеснять остаток прошлой проверки.
  const order =
    !preview && previous?.pending
      ? new Set([...previous.pending, ...candidates.keys()])
      : candidates.keys();
  for (const id of order) {
    const post = candidates.get(id);
    if (!post) continue;
    if (preview || (previous && !migrate && !seen.has(id))) {
      fresh++;
      if (fresh > batch) {
        if (semantic && !preview) pending.push(id);
        continue;
      }
      const item: Publication = event(id, post, url, limit);
      const publicationId = publications.get(id);
      if (publicationId) item.publicationId = publicationId;
      items.push(item);
      if (needText && post.text.length > limit) truncated = true;
    }
    current.push(id);
  }

  const details: string[] = [];
  if (missing) details.push(missing);
  if (migrate && !preview) details.push("Архив ленты учтён без уведомлений.");
  if (blocks && items.length && page.text.length > FRAGMENT)
    details.push("По смыслу проверен фрагмент изменённой страницы.");
  if (!candidates.size) details.push(change ? "Нет видимого текста." : "Публикаций не найдено.");
  if (fresh > batch) details.push(`Показано ${batch} из ${fresh}.`);
  else if (!previous && candidates.size > batch)
    details.push(`За одну проверку можно получить до ${batch} новых публикаций.`);
  if (truncated) details.push(`Условие проверяет первые ${limit} символов текста.`);

  // При переполнении не сохраняем ETag до следующего чтения остатка. Ответ 304
  // иначе не дал бы заново извлечь текст ещё не обработанных публикаций.
  const next: Cursor = {
    v: 2,
    scope,
    ...(page.feed && { feed: true }),
    seen: change
      ? current
      : Array.from(new Set([...current, ...seen])).slice(0, maxSeen - pending.length),
    ...(blocks && { blocks }),
    ...(pending.length && { pending, queue: digest(crypto.randomUUID()) }),
    ...(fresh <= batch && cache),
  };
  return {
    cursor: preview ? JSON.stringify(previous ?? {}) : JSON.stringify(next),
    items,
    ...(details.length ? { detail: details.join(" ") } : {}),
  };
}
