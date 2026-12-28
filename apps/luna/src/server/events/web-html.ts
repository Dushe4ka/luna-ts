import { stripHtml } from "../../extensions/websearch.ts";
import { EventProblem } from "./types.ts";
import { webUrl } from "./web-http.ts";

export interface Post {
  title: string;
  text: string;
  url?: URL | undefined;
  key?: string | undefined;
}

export interface Page {
  title: string;
  text: string;
  posts: Post[];
}

export function plain(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
}

interface Span {
  tag: string;
  start: number;
  end: number;
  url?: URL;
}

const hidden = new Set(["script", "style", "template", "noscript", "svg", "iframe"]);
const blocks = new Set(["article", "li", "p", "title", "h1", "h2", "h3", "h4", "h5", "h6"]);

function decode(raw: string) {
  return plain(raw.includes("&") ? stripHtml(raw.replaceAll("<", "&lt;")) : raw);
}

/** Объединяем ссылку, заголовок и описание в одну запись. Все диапазоны относятся
 * к видимому тексту, без копирования вложенных деревьев и выполнения скриптов. */
function posts(spans: Span[], text: string): Post[] {
  const entries: Post[] = [];
  const paragraphs: Post[] = [];
  const read = (s: Span) => decode(text.slice(s.start, s.end));
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    if (!span || span.end <= span.start) continue;
    const first = i;
    let heading = span.tag.startsWith("h") ? span : undefined;
    const group = span.tag === "article" || span.tag === "li";
    let end = span.end;
    if (group || heading || span.url) {
      for (let child = spans[i + 1]; child && child.start < end; child = spans[i + 1]) {
        // В HTML закрывающий тег li необязателен.
        if (span.tag === "li" && child.tag === "li") {
          end = child.start;
          break;
        }
        i++;
        if (child.tag.startsWith("h")) heading ??= child;
      }
    }
    if (!group && (heading || span.url)) {
      // В блоге без article описание вместе с его ссылками относится к заголовку.
      const next = spans[i + 1];
      if (
        next?.tag === "p" &&
        next.end > next.start &&
        (heading || (spans[i + 2]?.start ?? Infinity) >= next.end) &&
        !text.slice(end, next.start).trim()
      ) {
        end = next.end;
        i++;
        while ((spans[i + 1]?.start ?? Infinity) < end) i++;
      }
    }
    const body = decode(text.slice(span.start, end));
    if (!body) continue;
    // При наличии заголовка произвольная ссылка может вести к автору или рубрике.
    const links = spans.slice(first, i + 1).filter((s) => s.url);
    const anchor = heading
      ? (links.find((s) => s.start < heading.end && s.end > heading.start) ??
        links.find((s) => /^(?:читать далее|подробнее|read more)(?:\s|$|[.→…])/i.test(read(s))))
      : links[0];
    const title = (heading && read(heading)) || (anchor && read(anchor)) || body;
    const post = { title, text: body, url: anchor?.url };
    if (span.tag === "p" || (span.tag === "h1" && !anchor)) paragraphs.push(post);
    else entries.push(post);
  }
  return entries.length ? entries : paragraphs;
}

/** У HTMLRewriter текст приходит частями, в исходном виде с HTML-сущностями. */
export function htmlPage(html: string, base?: URL): Page {
  const spans: Span[] = [];
  let text = "";
  let title = "";
  let skip = false;
  let navigation = false;
  let tags = 0;
  new HTMLRewriter()
    .on("*", {
      element(el) {
        if (skip || ++tags > 16_000) return;
        const tag = el.tagName;
        if (
          hidden.has(tag) ||
          el.hasAttribute("hidden") ||
          el.getAttribute("aria-hidden") === "true"
        ) {
          if (el.canHaveContent) {
            skip = true;
            el.onEndTag(() => {
              skip = false;
            });
          }
          return;
        }
        const role = el.getAttribute("role");
        if (tag === "nav" || tag === "footer" || role === "navigation") {
          if (!navigation) {
            navigation = true;
            el.onEndTag(() => {
              navigation = false;
            });
          }
          return;
        }
        const block = role === "article" ? "article" : tag;
        if (
          block === "br" ||
          block === "div" ||
          block === "section" ||
          block === "tr" ||
          block === "td"
        ) {
          text += " ";
          return;
        }
        if (!blocks.has(block) && tag !== "a") return;
        const span: Span = { tag: block, start: text.length, end: text.length };
        if (tag === "a") {
          if (!base || navigation) return;
          const href = el.getAttribute("href")?.trim();
          if (!href || href.startsWith("#") || href.length > 2048) return;
          const url = webUrl(stripHtml(href), base);
          if (!url || url.href === base.href) return;
          span.url = url;
        } else text += " ";
        if (base && !navigation && tag !== "title") spans.push(span);
        el.onEndTag(() => {
          span.end = text.length;
          if (tag === "title" && !title) title = decode(text.slice(span.start));
          if (tag !== "a") text += " ";
        });
      },
    })
    .onDocument({
      text(chunk) {
        if (!skip && chunk.text) text += chunk.text;
      },
    })
    .transform(html);
  if (tags > 16_000) throw new EventProblem("На странице слишком много элементов.");
  return { title, text: decode(text), posts: posts(spans, text) };
}
