/** @jsxImportSource react */
import { type CSSProperties, createElement, memo, type ReactNode } from "react";

// Ограничиваем и вход, и результат: для каждого узла проверяется максимум 128 правил.
const MAX_TOKENS = 4096;
const MAX_DEPTH = 32;
const MAX_CSS = 16 * 1024;
const MAX_RULES = 128;

const allowed = new Set(
  "html body article section header footer main nav aside div span a p h1 h2 h3 h4 h5 h6 ul ol li dl dt dd blockquote pre code kbd b i strong em s del ins u sub sup small mark figure figcaption time address table caption thead tbody tfoot tr th td br hr".split(
    " ",
  ),
);
const hidden = new Set(
  "title script iframe object svg math form template noscript textarea select button video audio canvas".split(
    " ",
  ),
);
const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

function decode(text: string) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (entity, name: string) => {
    if (!name.startsWith("#")) return entities[name] ?? entity;
    const code = Number(name.slice(1).replace(/^x/i, "0x"));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

const colors = new Set(
  "black silver gray grey white maroon red purple fuchsia green lime olive yellow navy blue teal aqua orange pink brown coral crimson indigo violet gold tomato turquoise beige lightgray darkgray rebeccapurple transparent".split(
    " ",
  ),
);

function isColor(value: string) {
  if (colors.has(value) || /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.test(value)) return true;
  const rgb =
    /^(rgba?)\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(,\s*(?:0?\.\d{1,3}|[01]))?\s*\)$/.exec(
      value,
    );
  return (
    !!rgb &&
    (rgb[1] === "rgba") === Boolean(rgb[5]) &&
    rgb.slice(2, 5).every((n) => Number(n) <= 255)
  );
}

/** Относительные размеры считаем от 16 px, чтобы вложенные em не перемножались. */
function pixels(value: string, min: number, max: number) {
  if (value === "0" && min === 0) return "0px";
  const size = /^(\d{1,3}(?:\.\d{1,3})?|\.\d{1,3})(px|rem|em)$/.exec(value);
  if (!size) return;
  const px = Number(size[1]) * (size[2] === "px" ? 1 : 16);
  return px >= min && px <= max ? `${px}px` : undefined;
}

/** Каждая ветка создаёт только известные свойства. Ни CSS-текст, ни чужие ключи не копируем. */
function declarations(css: string): CSSProperties {
  const style: CSSProperties = {};
  if (css.length > 2048) return style;
  for (const part of css.split(";", 32)) {
    const declaration = /^([a-z-]+)\s*:\s*([^:]{1,96})$/.exec(part.trim().toLowerCase());
    if (!declaration) continue;
    const name = declaration[1] ?? "";
    const value = declaration[2]?.trim() ?? "";
    if (name === "color" && isColor(value)) style.color = value;
    if ((name === "background" || name === "background-color") && isColor(value)) {
      style.backgroundColor = value;
    }
    if (name === "font-size") {
      const size = pixels(value, 10, 64);
      if (size) style.fontSize = size;
    }
    if (name === "font-weight" && /^(normal|bold|[1-9]00)$/.test(value)) style.fontWeight = value;
    if (name === "font-style" && (value === "italic" || value === "normal"))
      style.fontStyle = value;
    if (
      name === "font-family" &&
      /^(?:(?:arial|georgia|verdana|tahoma|system-ui),\s*)?(?:arial|georgia|verdana|tahoma|system-ui|sans-serif|serif|monospace)$/.test(
        value,
      )
    ) {
      style.fontFamily = value;
    }
    if (name === "line-height" && /^(?:1(?:\.\d{1,2})?|2(?:\.0+)?)$/.test(value))
      style.lineHeight = value;
    if (name === "letter-spacing") {
      const spacing = pixels(value, 0, 4);
      if (spacing) style.letterSpacing = spacing;
    }
    if (
      name === "text-align" &&
      (value === "left" || value === "right" || value === "center" || value === "justify")
    )
      style.textAlign = value;
    if (name === "text-decoration" && /^(underline|line-through|none)$/.test(value))
      style.textDecoration = value;
    const box = /^(margin|padding)(?:-(top|right|bottom|left))?$/.exec(name);
    if (!box) continue;
    const sizes = value.split(/\s+/).map((v) => pixels(v, 0, 64));
    if (sizes.length > (box[2] ? 1 : 4) || sizes.some((v) => !v)) continue;
    const [top, right = top, bottom = top, left = right] = sizes;
    for (const [side, size] of Object.entries({ top, right, bottom, left })) {
      if (!box[2] || box[2] === side) {
        Object.assign(style, {
          [`${box[1]}${side.charAt(0).toUpperCase()}${side.slice(1)}`]: size,
        });
      }
    }
  }
  return style;
}

interface Rule {
  tag: string;
  qualifier: string;
  priority: number;
  style: CSSProperties;
}

/** Только плоские правила. Не используем CSSOM, matches или селекторы браузера. */
function rulesFor(css: string): Rule[] {
  const rules: Rule[] = [];
  let depth = 0;
  let from = 0;
  let selector = "";
  const flat = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " ");
  for (const match of flat.matchAll(/[{};]/g)) {
    if (match[0] === ";") {
      if (depth === 0) from = match.index + 1;
      continue;
    }
    if (match[0] === "{") {
      if (depth++ === 0) selector = flat.slice(from, match.index).trim();
      else selector = "";
    } else if (depth > 0 && --depth === 0 && selector && selector.length <= 256) {
      const style = declarations(flat.slice(from, match.index));
      for (const item of selector.split(",", 8)) {
        const parts = /^([a-zA-Z][\w-]*)?([.#][\w-]+)?$/.exec(item.trim());
        if (!parts?.[0]) continue;
        const tag = parts[1]?.toLowerCase() ?? "";
        const qualifier = parts[2] ?? "";
        const priority = (qualifier.startsWith("#") ? 100 : qualifier ? 10 : 0) + (tag ? 1 : 0);
        rules.push({ tag, qualifier, priority, style });
        if (rules.length === MAX_RULES) break;
      }
    }
    if (rules.length === MAX_RULES) break;
    from = match.index + 1;
  }
  return rules.sort((a, b) => a.priority - b.priority);
}

interface SourceElement {
  tag: string;
  offset: number;
  id?: string;
}

// Не переносим атрибуты файла в DOM. В частности, ссылка отображается как span.
const sources = new WeakMap<Element, SourceElement>();
export function htmlSource(node: Element) {
  return sources.get(node);
}

function styleFor(source: SourceElement, token: string, rules: Rule[]) {
  if (token.length > 4096) return;
  const { tag } = source;
  const names = new Set<string>();
  let inline = "";
  const attributes = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gy;
  attributes.lastIndex = tag.length + 1;
  for (const match of token.matchAll(attributes)) {
    const name = match[1]?.toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (name === "class") for (const part of value.split(/\s+/, 16)) names.add(`.${part}`);
    if (name === "id") {
      names.add(`#${value}`);
      const id = decode(value);
      if (source.id === undefined && /^[\p{L}\p{N}_.:-]{1,96}$/u.test(id)) source.id = id;
    }
    if (name === "style") inline = value;
  }
  const style: CSSProperties = {};
  for (const rule of rules) {
    if (rule.tag && rule.tag !== tag) continue;
    if (rule.qualifier && !names.has(rule.qualifier)) continue;
    Object.assign(style, rule.style);
  }
  if (inline) Object.assign(style, declarations(inline));
  return Object.keys(style).length ? style : undefined;
}

interface Token {
  tag: string;
  end: boolean;
  text: string;
  key: number;
}

/** Стили могут идти после содержимого. Собираем их до построения дерева. */
function parse(source: string) {
  const tokens: Token[] = [];
  let css = "";
  let head = false;
  const input = source.slice(0, 256 * 1024);
  // Флаг y останавливает разбор на незакрытом теге без повторного сканирования хвоста.
  const lex =
    /<!--[\s\S]*?-->|<\/?[a-zA-Z](?:"[^"]*"|'[^']*'|[^'"<>])*>|<![^>]*>|[^<]+|<(?!\/?[a-zA-Z!])/gy;
  while (tokens.length < MAX_TOKENS) {
    const match = lex.exec(input);
    if (!match) break;
    const text = match[0];
    const name = /^<(\/?)([\w:-]+)/.exec(text);
    const tag = name?.[2]?.toLowerCase() ?? "";
    const end = name?.[1] === "/";
    if (tag === "head") head = !end;
    if (tag === "body") head = false;
    if (!end && (tag === "style" || hidden.has(tag)) && !text.endsWith("/>")) {
      // Имя из закрытого списка. Содержимое script и style не разбираем как HTML.
      const close = new RegExp(`</${tag}\\s*>`, "ig");
      close.lastIndex = lex.lastIndex;
      const next = close.exec(input);
      if (!next) break;
      if (tag === "style" && css.length + next.index - lex.lastIndex < MAX_CSS) {
        css += `${input.slice(lex.lastIndex, next.index)}\n`;
      }
      lex.lastIndex = close.lastIndex;
      continue;
    }
    if (!head && (tag ? allowed.has(tag) : !text.startsWith("<!"))) {
      tokens.push({ tag, end, text, key: match.index });
    }
  }
  return { tokens, rules: rulesFor(css) };
}

/** Исходная разметка никогда не попадает в DOM. Ссылки остаются обычным текстом. */
function HtmlContent({ text, inspectable }: { text: string; inspectable?: boolean }) {
  const { tokens, rules } = parse(text);
  const stack: {
    source: SourceElement;
    style: CSSProperties | undefined;
    children: ReactNode[];
  }[] = [];
  const root: ReactNode[] = [];
  const children = () => stack.at(-1)?.children ?? root;
  const close = () => {
    const frame = stack.pop();
    if (!frame) return;
    const { source, style } = frame;
    const { tag, offset: key } = source;
    const element = tag === "a" ? "span" : tag === "body" || tag === "html" ? "div" : tag;
    const ref =
      inspectable && tag !== "html" && tag !== "body"
        ? (node: Element | null) => {
            if (node) sources.set(node, source);
          }
        : undefined;
    children().push(createElement(element, { key, style, ref }, frame.children));
  };
  for (const { tag, end, text: token, key } of tokens) {
    if (!tag) {
      children().push(decode(token));
    } else if (end) {
      const index = stack.findLastIndex((frame) => frame.source.tag === tag);
      if (index >= 0) while (stack.length > index) close();
    } else if (tag === "br" || tag === "hr") {
      children().push(createElement(tag, { key }));
    } else if (stack.length < MAX_DEPTH) {
      const source = { tag, offset: key };
      stack.push({ source, style: styleFor(source, token, rules), children: [] });
      if (token.endsWith("/>")) close();
    }
  }
  while (stack.length) close();
  return <div className="cvb-html">{root}</div>;
}

export const StaticHtml = memo(HtmlContent);
