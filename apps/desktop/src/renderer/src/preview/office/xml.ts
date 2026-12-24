import { skipOfficeContent } from "@luna/protocol";
import { XMLParser } from "fast-xml-parser";
import { type Archive, check, limit } from "./archive.ts";

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: "",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  processEntities: false,
  cdataPropName: "#cdata",
  maxNestedTags: 128,
});

const entities = new Map([
  ["amp", "&"],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
]);

function decode(value: string) {
  return value.replace(/&(?:([^;&\s<]*);)?/g, (_, name: string | undefined) => {
    check(name);
    const named = entities.get(name);
    if (named) return named;
    const n = /^#\d+$/.test(name)
      ? Number(name.slice(1))
      : /^#x[\da-f]+$/i.test(name)
        ? Number.parseInt(name.slice(2), 16)
        : NaN;
    check(
      n === 9 ||
        n === 10 ||
        n === 13 ||
        (n >= 32 && n <= 0xd7ff) ||
        (n >= 0xe000 && n <= 0xfffd) ||
        (n >= 0x10000 && n <= 0x10ffff),
    );
    return String.fromCodePoint(n);
  });
}

type Raw = Record<string, Raw[] | Record<string, string> | string>;
export interface Node {
  tag: string;
  attrs: Record<string, string>;
  nodes: Node[];
  value: string;
}

function convert(item: Raw): Node {
  const key = Object.keys(item).find((k) => k !== ":@");
  check(key);
  const data = item[key];
  if (key === "#text") return { tag: "#text", attrs: {}, nodes: [], value: decode(String(data)) };
  check(Array.isArray(data));
  if (key === "#cdata")
    return {
      tag: "#text",
      attrs: {},
      nodes: [],
      value: data.map((part) => part["#text"]).join(""),
    };
  const attrs = Object.fromEntries(
    Object.entries((item[":@"] ?? {}) as Record<string, string>).map(([k, v]) => [k, decode(v)]),
  );
  return { tag: key.slice(key.lastIndexOf(":") + 1), attrs, nodes: data.map(convert), value: "" };
}

export function children(node: Node | undefined, tag: string) {
  return node?.nodes.filter((item) => item.tag === tag) ?? [];
}

export function child(node: Node | undefined, tag: string) {
  return node?.nodes.find((item) => item.tag === tag);
}

export function* descendants(node: Node, ...tags: string[]): Generator<Node> {
  for (const item of node.nodes) {
    if (skipOfficeContent(item.tag)) continue;
    if (tags.includes(item.tag)) yield item;
    else yield* descendants(item, ...tags);
  }
}

export function text(node: Node | undefined) {
  return children(node, "#text")
    .map((part) => part.value)
    .join("");
}

export function xml(archive: Archive, path: string, expected: string) {
  const bytes = archive.read(path);
  const encoding =
    bytes[0] === 255 && bytes[1] === 254
      ? "utf-16le"
      : bytes[0] === 254 && bytes[1] === 255
        ? "utf-16be"
        : "utf-8";
  const source = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  check(!/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(source));
  // Ограничиваем размер дерева до валидации и построения preserveOrder.
  let tokens = 0;
  for (const char of source) if (char === "<" || char === "=") limit(++tokens <= 500_000);
  const items = parser.parse(source, true) as Raw[];
  check(items.length === 1 && items[0]);
  const root = convert(items[0]);
  check(root.tag === expected);
  return root;
}

function target(source: string, rel: Node) {
  const { Target, TargetMode } = rel.attrs;
  check(Target && Target.length <= 4096 && (TargetMode ?? "Internal") === "Internal");
  const path = decodeURIComponent(Target);
  check(
    !/[\\:#?]/.test(path) &&
      !path.startsWith("//") &&
      !Array.from(path).some((c) => c.charCodeAt(0) < 32),
  );
  const parts = path.startsWith("/") ? [] : source.split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (part === "..") check(parts.pop());
    else if (part && part !== ".") parts.push(part);
  }
  check(parts.length);
  return parts.join("/");
}

// Разрешаются только явно запрошенные части внутри ZIP. Ссылки, картинки,
// вложения и источники данных даже не передаются в представление.
export function relationships(archive: Archive, source: string) {
  const split = source.lastIndexOf("/") + 1;
  const path = `${source.slice(0, split)}_rels/${source.slice(split)}.rels`;
  const rels = children(xml(archive, path, "Relationships"), "Relationship");
  const byId = new Map<string, Node>();
  for (const rel of rels) {
    const id = rel.attrs.Id;
    check(id && !byId.has(id));
    byId.set(id, rel);
  }
  function matches(rel: Node, type: string) {
    return (
      rel.attrs.Type ===
        `http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}` ||
      rel.attrs.Type === `http://purl.oclc.org/ooxml/officeDocument/relationships/${type}`
    );
  }
  return {
    first(type: string) {
      const rel = rels.find((item) => matches(item, type));
      return rel && target(source, rel);
    },
    part(item: Node, type: string) {
      const id = Object.entries(item.attrs).find(([key]) => key.endsWith(":id"))?.[1];
      const rel = id && byId.get(id);
      check(rel && matches(rel, type));
      return target(source, rel);
    },
  };
}
