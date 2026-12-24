import { posix } from "node:path";
import { hiddenXlsxColumns, hiddenXlsxRow, skipOfficeContent, XLSX_COLUMNS } from "@luna/protocol";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { Inflate } from "fflate";
import { invalidMaterial, MaterialParserError } from "./process.ts";

const MAX_ENTRIES = 2_000;
const MAX_INFLATED = 64 * 1024 * 1024;
const ZIP_CHUNK = 4_096;
type OfficeFormat = "docx" | "xlsx" | "pptx";
type AddSegment = (locator: string, text: string) => void;

interface ZipEntry {
  flags: number;
  method: number;
  crc: number;
  packed: number;
  size: number;
  offset: number;
}

function endOfDirectory(data: Buffer): number {
  for (let offset = data.length - 22; offset >= Math.max(0, data.length - 65_557); offset--) {
    if (
      data.readUInt32LE(offset) === 0x06054b50 &&
      offset + 22 + data.readUInt16LE(offset + 20) === data.length
    )
      return offset;
  }
  return invalidMaterial();
}

/** Селективное чтение ZIP по центральному каталогу, включая записи с data descriptor. */
class OfficeArchive {
  private readonly entries = new Map<string, ZipEntry>();
  private readonly directory: number;
  private inflated = 0;

  constructor(
    private readonly data: Buffer,
    private readonly maxInflated: number,
  ) {
    const end = endOfDirectory(data);
    const count = data.readUInt16LE(end + 10);
    if (count > MAX_ENTRIES) throw new MaterialParserError("limit");
    this.directory = data.readUInt32LE(end + 16);
    if (
      data.readUInt32LE(end + 4) !== 0 ||
      data.readUInt16LE(end + 8) !== count ||
      this.directory + data.readUInt32LE(end + 12) !== end
    )
      invalidMaterial();

    let cursor = this.directory;
    for (let index = 0; index < count; index++) {
      if (
        cursor + 46 > end ||
        data.readUInt32LE(cursor) !== 0x02014b50 ||
        data.readUInt16LE(cursor + 34) !== 0
      )
        invalidMaterial();
      const nameEnd = cursor + 46 + data.readUInt16LE(cursor + 28);
      const next = nameEnd + data.readUInt16LE(cursor + 30) + data.readUInt16LE(cursor + 32);
      if (next > end) invalidMaterial();
      const name = data.toString("utf8", cursor + 46, nameEnd);
      if (!name || this.entries.has(name)) invalidMaterial();
      this.entries.set(name, {
        flags: data.readUInt16LE(cursor + 8),
        method: data.readUInt16LE(cursor + 10),
        crc: data.readUInt32LE(cursor + 16),
        packed: data.readUInt32LE(cursor + 20),
        size: data.readUInt32LE(cursor + 24),
        offset: data.readUInt32LE(cursor + 42),
      });
      cursor = next;
    }
    if (cursor !== end) invalidMaterial();
  }

  read(name: string): Buffer {
    const entry = this.entries.get(name);
    if (!entry) return invalidMaterial();
    if (entry.flags & 1) throw new MaterialParserError("password_required");
    const { data } = this;
    const { offset } = entry;
    if (
      offset + 30 > this.directory ||
      data.readUInt32LE(offset) !== 0x04034b50 ||
      data.readUInt16LE(offset + 6) !== entry.flags ||
      data.readUInt16LE(offset + 8) !== entry.method
    )
      invalidMaterial();
    const nameEnd = offset + 30 + data.readUInt16LE(offset + 26);
    const start = nameEnd + data.readUInt16LE(offset + 28);
    const end = start + entry.packed;
    if (end > this.directory || data.toString("utf8", offset + 30, nameEnd) !== name)
      invalidMaterial();
    if (entry.size > this.maxInflated - this.inflated) throw new MaterialParserError("limit");

    const chunks: Uint8Array[] = [];
    let size = 0;
    const collect = (chunk: Uint8Array) => {
      this.inflated += chunk.length;
      size += chunk.length;
      if (this.inflated > this.maxInflated) throw new MaterialParserError("limit");
      if (size > entry.size) invalidMaterial();
      chunks.push(chunk);
    };
    if (entry.method === 8) {
      const inflate = new Inflate(collect);
      for (let cursor = start; cursor < end; cursor += ZIP_CHUNK) {
        const next = Math.min(cursor + ZIP_CHUNK, end);
        inflate.push(data.subarray(cursor, next), next === end);
      }
    } else if (entry.method === 0) {
      collect(data.subarray(start, end));
    } else {
      invalidMaterial();
    }
    const bytes = Buffer.concat(chunks, size);
    if (size !== entry.size || Bun.hash.crc32(bytes) !== entry.crc) invalidMaterial();
    return bytes;
  }
}

interface XmlNode {
  name: string;
  children: XmlNode[];
  attributes: Record<string, string>;
  text?: string;
}
type XmlItem = Record<string, XmlItem[] | Record<string, string> | string>;

const xmlParser = new XMLParser({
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

function xml(archive: OfficeArchive, path: string, expected: string): XmlNode {
  const bytes = archive.read(path);
  let encoding: "utf-8" | "utf-16le" | "utf-16be" = "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
  const source = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  const markup = source.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(markup) || XMLValidator.validate(source) !== true) {
    invalidMaterial();
  }
  const [root, ...rest] = xmlNodes(xmlParser.parse(source));
  if (root?.name !== expected || rest.length !== 0) invalidMaterial();
  return root;
}

const xmlEntities = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);

function decodeEntities(value: string): string {
  return value.replace(/&([^;&\s<]*;)?/g, (_, reference: string | undefined) => {
    const name = reference?.slice(0, -1) ?? "";
    const named = xmlEntities.get(name);
    if (named !== undefined) return named;
    const decimal = /^#([0-9]+)$/.exec(name)?.[1];
    const hex = /^#x([0-9a-f]+)$/i.exec(name)?.[1];
    const code = decimal !== undefined ? Number(decimal) : Number.parseInt(hex ?? "", 16);
    if (
      code === 9 ||
      code === 10 ||
      code === 13 ||
      (code >= 32 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff)
    )
      return String.fromCodePoint(code);
    return invalidMaterial();
  });
}

function xmlNodes(items: XmlItem[]): XmlNode[] {
  return items.flatMap((item) => {
    const key = Object.keys(item).find((name) => name !== ":@");
    if (key === undefined) return [];
    const value = item[key];
    if (key === "#text" || key === "#cdata") {
      const textValue =
        key === "#cdata"
          ? Array.isArray(value)
            ? value.map((item) => item["#text"] ?? "").join("")
            : ""
          : decodeEntities(String(value ?? ""));
      return [{ name: "#text", children: [], attributes: {}, text: textValue }];
    }
    if (!Array.isArray(value)) return [];
    return [
      {
        name: key.slice(key.lastIndexOf(":") + 1),
        children: xmlNodes(value),
        attributes: Object.fromEntries(
          Object.entries((item[":@"] ?? {}) as Record<string, string>).map(([name, value]) => [
            name,
            decodeEntities(value),
          ]),
        ),
      },
    ];
  });
}

function child(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((entry) => entry.name === name);
}

function children(node: XmlNode | undefined, name: string): XmlNode[] {
  return node?.children.filter((entry) => entry.name === name) ?? [];
}

function* descendants(node: XmlNode, name: string): Generator<XmlNode> {
  for (const item of node.children) {
    if (skipOfficeContent(item.name)) continue;
    if (item.name === name) yield item;
    else yield* descendants(item, name);
  }
}

function text(node: XmlNode | undefined): string {
  return children(node, "#text")
    .map((part) => part.text)
    .join("");
}

function richString(node: XmlNode): string {
  return node.children
    .map((item) => {
      if (item.name === "t") return text(item);
      if (item.name === "r") return text(child(item, "t"));
      return "";
    })
    .join("");
}

function relationshipPart(part: string): string {
  return part
    ? posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`)
    : "_rels/.rels";
}

function relationships(archive: OfficeArchive, part: string): XmlNode[] {
  return children(xml(archive, relationshipPart(part), "Relationships"), "Relationship");
}

function relationshipType(node: XmlNode, type: string): boolean {
  const name = node.attributes.Type;
  return (
    name === `http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}` ||
    name === `http://purl.oclc.org/ooxml/officeDocument/relationships/${type}`
  );
}

function targetPath(relationship: XmlNode | undefined, source: string): string {
  const target = relationship?.attributes.Target;
  if (!target || (relationship.attributes.TargetMode ?? "Internal") !== "Internal")
    invalidMaterial();
  const path = decodeURIComponent(target);
  if (
    /[\\:#?]/.test(path) ||
    path.startsWith("//") ||
    Array.from(path).some((char) => char.charCodeAt(0) < 32)
  )
    invalidMaterial();
  const base = source ? posix.dirname(source) : "";
  const resolved = path.startsWith("/") ? posix.normalize(path.slice(1)) : posix.join(base, path);
  if (resolved === ".." || resolved.startsWith("../") || resolved === ".") invalidMaterial();
  return resolved;
}

function relatedPart(rels: XmlNode[], node: XmlNode, part: string, type: string): string {
  const id = Object.entries(node.attributes).find(([key]) => key.endsWith(":id"))?.[1];
  if (!id) invalidMaterial();
  return targetPath(
    rels.find((rel) => rel.attributes.Id === id && relationshipType(rel, type)),
    part,
  );
}

function docx(archive: OfficeArchive, part: string, add: AddSegment): void {
  const body = child(xml(archive, part, "document"), "body");
  if (!body) invalidMaterial();
  let paragraph = 0;
  let table = 0;
  const paragraphText = (node: XmlNode): string => {
    if (node.name === "t") return text(node);
    if (node.name === "tab") return "\t";
    if (node.name === "br" || node.name === "cr") return "\n";
    if (skipOfficeContent(node.name)) return "";
    return node.children.map(paragraphText).join("");
  };
  const walk = (node: XmlNode) => {
    if (node.name === "p") {
      add(`paragraph:${++paragraph}`, paragraphText(node));
    } else if (node.name === "tbl") {
      table++;
      let row = 0;
      for (const entry of children(node, "tr")) {
        const cells = children(entry, "tc").map((cell) =>
          Array.from(descendants(cell, "p"), paragraphText).join("\n"),
        );
        add(`table:${table}:row:${++row}`, cells.join("\t"));
      }
    } else if (!skipOfficeContent(node.name)) {
      for (const item of node.children) walk(item);
    }
  };
  walk(body);
}

function columnName(number: number): string {
  let name = "";
  while (number > 0) {
    number--;
    name = String.fromCharCode(65 + (number % 26)) + name;
    number = Math.floor(number / 26);
  }
  return name;
}

function xlsx(archive: OfficeArchive, part: string, add: AddSegment): void {
  const book = xml(archive, part, "workbook");
  const rels = relationships(archive, part);
  const strings = rels.find((entry) => relationshipType(entry, "sharedStrings"));
  const shared = strings
    ? children(xml(archive, targetPath(strings, part), "sst"), "si").map(richString)
    : [];
  const names = new Set<string>();
  for (const sheet of children(child(book, "sheets"), "sheet")) {
    if ((sheet.attributes.state ?? "visible") !== "visible") continue;
    const name = sheet.attributes.name;
    if (!name?.trim() || name.length > 255 || names.has(name)) invalidMaterial();
    names.add(name);
    const worksheet = xml(archive, relatedPart(rels, sheet, part, "worksheet"), "worksheet");
    const defaults = child(worksheet, "sheetFormatPr")?.attributes;
    const excluded = hiddenXlsxColumns(
      children(worksheet, "cols").flatMap((group) =>
        children(group, "col").map((col) => col.attributes),
      ),
      defaults,
    );
    if (!excluded) invalidMaterial();
    let rowNumber = 0;
    for (const row of children(child(worksheet, "sheetData"), "row")) {
      const next = row.attributes.r === undefined ? rowNumber + 1 : Number(row.attributes.r);
      if (!Number.isInteger(next) || next <= rowNumber || next > 1_048_576) invalidMaterial();
      rowNumber = next;
      if (hiddenXlsxRow(row.attributes, defaults)) continue;
      let column = 0;
      for (const cell of children(row, "c")) {
        let address = cell.attributes.r;
        if (address === undefined) {
          address = `${columnName(++column)}${rowNumber}`;
        } else {
          const match = /^([A-Z]{1,3})([1-9][0-9]*)$/.exec(address);
          if (!match?.[1] || Number(match[2]) !== rowNumber) invalidMaterial();
          column = Array.from(match[1]).reduce(
            (sum, letter) => sum * 26 + letter.charCodeAt(0) - 64,
            0,
          );
        }
        if (column > XLSX_COLUMNS) invalidMaterial();
        if (excluded[column]) continue;
        let value = text(child(cell, "v"));
        if (cell.attributes.t === "s" && value !== "") {
          const index = Number(value);
          if (!/^\d+$/.test(value) || shared[index] === undefined) invalidMaterial();
          value = shared[index];
        }
        const inline = child(cell, "is");
        if (cell.attributes.t === "inlineStr" && inline) value = richString(inline);
        // ABI v1 хранит строку. Адрес идёт первым, всё после него — имя листа целиком.
        add(`cell:${address}:${name}`, value);
      }
    }
  }
}

function pptx(archive: OfficeArchive, part: string, add: AddSegment): void {
  const presentation = xml(archive, part, "presentation");
  const rels = relationships(archive, part);
  let number = 0;
  for (const id of children(child(presentation, "sldIdLst"), "sldId")) {
    const slide = xml(archive, relatedPart(rels, id, part, "slide"), "sld");
    number++;
    add(`slide:${number}`, Array.from(descendants(slide, "p"), richString).join("\n"));
  }
}

const mainTypes: Record<OfficeFormat, string> = {
  docx: "wordprocessingml.document",
  xlsx: "spreadsheetml.sheet",
  pptx: "presentationml.presentation",
};

export function parseOffice(
  data: Buffer,
  format: OfficeFormat,
  add: AddSegment,
  maxInflated = MAX_INFLATED,
): void {
  const signature = data.subarray(0, 8).toString("hex");
  if (
    signature === "d0cf11e0a1b11ae1" &&
    data.includes(Buffer.from("EncryptedPackage", "utf16le")) &&
    data.includes(Buffer.from("EncryptionInfo", "utf16le"))
  ) {
    throw new MaterialParserError("password_required");
  }
  if (!signature.startsWith("504b0304")) invalidMaterial();
  const archive = new OfficeArchive(data, maxInflated);
  const root = relationships(archive, "").find((entry) =>
    relationshipType(entry, "officeDocument"),
  );
  const part = targetPath(root, "");
  const types = xml(archive, "[Content_Types].xml", "Types");
  const declared = children(types, "Override").find(
    (entry) =>
      entry.attributes.PartName && decodeURIComponent(entry.attributes.PartName) === `/${part}`,
  );
  if (
    declared?.attributes.ContentType !==
    `application/vnd.openxmlformats-officedocument.${mainTypes[format]}.main+xml`
  )
    invalidMaterial();
  ({ docx, xlsx, pptx })[format](archive, part, add);
}
