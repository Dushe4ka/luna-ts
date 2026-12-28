import { XMLParser, XMLValidator } from "fast-xml-parser";
import { EventProblem } from "./types.ts";
import { htmlPage, type Page, type Post, plain } from "./web-html.ts";
import { webUrl } from "./web-http.ts";

export const MAX_FEED_ENTRIES = 4096;

const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  ignorePiTags: true,
  ignoreDeclaration: true,
  parseTagValue: false,
  maxNestedTags: 32,
  // Только XML-идентификаторы, ровно один раз. CDATA остаётся буквальным текстом.
  // DTD и объявления сущностей отклоняются до вызова парсера.
  processEntities: { allowedTags: ["guid", "id"], maxTotalExpansions: 32_000 },
  htmlEntities: true, // В этой версии включает и числовые XML-ссылки (&#38;).
});

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

// XHTML в Atom может быть настоящим деревом, а не строкой с HTML внутри CDATA.
function inner(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(inner).join(" ");
  return Object.entries(object(value))
    .filter(([key]) => !key.startsWith("@_") && !["script", "style", "template"].includes(key))
    .map(([, child]) => inner(child))
    .join(" ");
}

function visible(value: unknown) {
  const text = inner(value).replaceAll("&lt;", "<").replaceAll("&gt;", ">");
  return /[<&]/.test(text) ? htmlPage(text).text : plain(text);
}

function link(entry: Record<string, unknown>, base: URL) {
  for (const item of list(entry.link)) {
    const rel = object(item)["@_rel"];
    if (rel && rel !== "alternate") continue;
    const raw = object(item)["@_href"] ?? inner(item);
    if (typeof raw !== "string") continue;
    const url = webUrl(raw.replaceAll("&amp;", "&"), base);
    if (url) return url;
  }
  return undefined;
}

export function feedPage(xml: string, base: URL, postsOnly = false): Page {
  const invalid = new EventProblem("Не удалось прочитать ленту RSS или Atom.");
  // Закрывающие теги не добавляют узлов. Считаем открывающие до построения дерева,
  // включая служебные поля, CDATA и вложенную разметку.
  let nodes = 0;
  for (let i = xml.indexOf("<"); i !== -1; i = xml.indexOf("<", i + 1)) {
    if (xml[i + 1] !== "/" && ++nodes > 32_000)
      throw new EventProblem("Слишком сложная разметка ленты.");
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml) || XMLValidator.validate(xml) !== true) throw invalid;
  const root = object(parser.parse(xml));
  const channel = object(object(root.rss).channel ?? root.feed ?? root.RDF);
  const atom = root.feed !== undefined;
  if (!atom && root.RDF === undefined && object(root.rss).channel === undefined) throw invalid;
  const entries = list(atom ? channel.entry : channel.item);
  if (entries.length > MAX_FEED_ENTRIES)
    throw new EventProblem(`В ленте больше ${MAX_FEED_ENTRIES} записей.`);
  const title = visible(channel.title);
  const posts: Post[] = [];
  for (const item of entries) {
    const entry = object(item);
    const heading = visible(entry.title);
    const parts = [
      heading,
      visible(entry.summary ?? entry.description),
      visible(entry.encoded ?? entry.content),
    ];
    const text = Array.from(new Set(parts.filter(Boolean))).join(" ");
    const url = link(entry, base);
    if (!text && !url) continue;
    const date = inner(entry.pubDate ?? entry.published ?? entry.date ?? entry.updated);
    posts.push({
      title: heading || text || url?.hostname || "",
      text,
      url,
      key: inner(entry.id ?? entry.guid) || url?.href || JSON.stringify([date, ...parts]),
    });
  }
  // Для новых публикаций не собираем вторую копию текста всей ленты.
  const text = postsOnly ? "" : [title, ...posts.map((p) => p.text)].filter(Boolean).join(" ");
  return { title, text, posts };
}
