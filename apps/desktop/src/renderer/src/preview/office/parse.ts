import { Archive, check, limit, maxFile, OfficeError } from "./archive.ts";
import { child, children, descendants, type Node, relationships, text, xml } from "./xml.ts";

interface Run {
  value: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
}
export type Block =
  | { kind: "p" | "h1" | "h2" | "h3" | "quote" | "bullet"; runs: Run[] }
  | { kind: "table"; rows: string[][] };
export interface Row {
  number: number;
  cells: Record<string, string>;
}
export interface Sheet {
  name: string;
  columns: string[];
  rows: Row[];
}

export type DocumentData =
  | { kind: "docx"; blocks: Block[] }
  | { kind: "pptx"; slides: Block[][] }
  | { kind: "xlsx"; sheets: Sheet[] };
export type Result = DocumentData | { kind: "error"; message: string };

function attr(node: Node | undefined, key: string) {
  return node?.attrs[`w:${key}`] ?? node?.attrs[key];
}

function enabled(node: Node | undefined, key: string) {
  const flag = child(node, key);
  const val = attr(flag, "val") ?? attr(node, key);
  return !!(flag || val) && !["0", "false", "none", "off"].includes(val ?? "");
}

function inline(node: Node): string {
  if (node.tag === "t") return text(node);
  if (node.tag === "tab") return "\t";
  if (node.tag === "br" || node.tag === "cr") return "\n";
  if (node.tag === "instrText" || node.tag === "del") return "";
  return node.nodes.map(inline).join("");
}

function paragraphKind(p: Node, title: boolean) {
  const props = child(p, "pPr");
  const style = attr(child(props, "pStyle"), "val")?.toLowerCase().replaceAll(" ", "");
  const level = attr(child(props, "outlineLvl"), "val");
  if (title || style === "title" || style === "heading1" || level === "0") return "h1";
  if (style === "heading2" || level === "1") return "h2";
  if (style?.startsWith("heading") || level !== undefined) return "h3";
  if (style?.includes("quote")) return "quote";
  if (
    child(props, "numPr") ||
    child(props, "buChar") ||
    child(props, "buAutoNum") ||
    style === "listbullet"
  )
    return "bullet";
  return "p";
}

function blocks(root: Node, deck?: { elements: number; chars: number }) {
  const result: Block[] = [];
  let elements = 0;
  let chars = 0;
  function account(value: string) {
    chars += value.length;
    limit(++elements <= 20_000 && chars <= 2_000_000 && value.length <= 100_000);
    return value;
  }
  function walk(node: Node, title = false) {
    if (node.tag === "sp" && deck) {
      const type = child(child(child(node, "nvSpPr"), "nvPr"), "ph")?.attrs.type;
      title = type === "title" || type === "ctrTitle";
    }
    if (node.tag === "tbl") {
      const rows = children(node, "tr").map((row) => {
        const cells = children(row, "tc");
        limit(++elements <= 20_000 && cells.length <= 512);
        return cells.map((cell) => account(Array.from(descendants(cell, "p"), inline).join("\n")));
      });
      if (rows.length) result.push({ kind: "table", rows });
    } else if (node.tag === "p") {
      const runs: Run[] = [];
      for (const run of descendants(node, "r", "fld", "br", "tab", "cr", "t")) {
        const value = inline(run);
        if (!value) continue;
        const props = child(run, "rPr");
        runs.push({
          value: account(value),
          bold: enabled(props, "b"),
          italic: enabled(props, "i"),
          underline: enabled(props, "u"),
        });
      }

      if (runs.length) result.push({ kind: paragraphKind(node, title), runs });
    } else if (node.tag !== "del" && node.tag !== "Fallback") {
      for (const item of node.nodes) walk(item, title);
    }
    limit(elements + result.length <= 20_000);
  }
  walk(root);
  if (deck) {
    deck.elements += elements + result.length;
    deck.chars += chars;
    limit(deck.elements <= 100_000 && deck.chars <= 4_000_000);
  }
  return result;
}

function richString(node: Node | undefined) {
  return (
    node?.nodes
      .map((item) => {
        if (item.tag === "t") return text(item);
        if (item.tag === "r") return text(child(item, "t"));
        return "";
      })
      .join("") ?? ""
  );
}

function columnName(n: number) {
  let name = "";
  while (n > 0) {
    n--;
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26);
  }
  return name;
}

const MAX_COLUMNS = 16_384;

function hidden(value: string | undefined, fallback = false) {
  if (value === undefined) return fallback;
  return !["0", "false"].includes(value.trim().toLowerCase());
}

// Суммируем границы интервалов, чтобы перекрывающиеся диапазоны не приводили
// к повторному обходу всего листа. Нумерация Excel начинается с единицы.
function hiddenColumns(page: Node) {
  const mask = new Int32Array(MAX_COLUMNS + 2);
  const explicitWidths =
    Number(child(page, "sheetFormatPr")?.attrs.defaultColWidth) === 0
      ? new Int32Array(MAX_COLUMNS + 2)
      : undefined;
  for (const group of children(page, "cols")) {
    for (const { attrs } of children(group, "col")) {
      const width = Number(attrs.width);
      const ranges =
        hidden(attrs.hidden) || width === 0 ? mask : width > 0 ? explicitWidths : undefined;
      if (!ranges) continue;
      const first = Number(attrs.min);
      const last = Number(attrs.max);
      check(
        Number.isInteger(first) &&
          Number.isInteger(last) &&
          first >= 1 &&
          first <= last &&
          last <= MAX_COLUMNS,
      );
      ranges[first] = (ranges[first] ?? 0) + 1;
      ranges[last + 1] = (ranges[last + 1] ?? 0) - 1;
    }
  }
  let depth = 0;
  let widths = 0;
  for (let col = 1; col <= MAX_COLUMNS; col++) {
    depth += mask[col] ?? 0;
    widths += explicitWidths?.[col] ?? 0;
    mask[col] = depth > 0 || (explicitWidths && widths === 0) ? 1 : 0;
  }
  return mask;
}

function workbook(archive: Archive, part: string): Sheet[] {
  const book = xml(archive, part, "workbook");
  const rels = relationships(archive, part);
  const path = rels.first("sharedStrings");
  const shared = path ? children(xml(archive, path, "sst"), "si").map(richString) : [];
  // Повторение одной длинной shared string может многократно превысить размер XML.
  let chars = 0;
  let count = 0;
  const sheets = children(child(book, "sheets"), "sheet");
  limit(sheets.length <= 256);
  const names = new Set<string>();
  const visible = sheets.filter(({ attrs }) => (attrs.state ?? "visible") === "visible");
  return visible.map((sheet) => {
    const name = sheet.attrs.name;
    check(name && name.length <= 255 && !names.has(name));
    names.add(name);
    const page = xml(archive, rels.part(sheet, "worksheet"), "worksheet");
    const excluded = hiddenColumns(page);
    const defaults = child(page, "sheetFormatPr")?.attrs;
    const defaultHidden = hidden(defaults?.zeroHeight);
    const rows: Row[] = [];
    const columns = new Set<number>();
    let number = 0;
    for (const row of children(child(page, "sheetData"), "row")) {
      const next = row.attrs.r === undefined ? number + 1 : Number(row.attrs.r);
      check(Number.isInteger(next) && next > number && next <= 1_048_576);
      number = next;
      if (
        hidden(row.attrs.hidden, defaultHidden) ||
        Number(row.attrs.ht ?? defaults?.defaultRowHeight) === 0
      )
        continue;
      let col = 0;
      const cells: Row["cells"] = {};
      for (const cell of children(row, "c")) {
        const address = cell.attrs.r;
        if (address !== undefined) {
          const match = /^([A-Z]{1,3})([1-9]\d*)$/.exec(address);
          check(match?.[1] && Number(match[2]) === number);
          col = Array.from(match[1]).reduce((sum, c) => sum * 26 + c.charCodeAt(0) - 64, 0);
        } else col++;
        check(col <= MAX_COLUMNS);
        if (excluded[col]) continue;
        let value = text(child(cell, "v"));
        if (cell.attrs.t === "s" && value !== "") {
          const str = shared[Number(value)];
          check(/^\d+$/.test(value) && str !== undefined);
          value = str;
        }
        if (cell.attrs.t === "inlineStr") value = richString(child(cell, "is"));
        if (!value) continue;
        chars += value.length;
        limit(++count <= 100_000 && chars <= 4_000_000 && value.length <= 65_536);
        const key = columnName(col);
        check(!Object.hasOwn(cells, key));
        columns.add(col);
        cells[key] = value;
      }
      if (Object.keys(cells).length) rows.push({ number, cells });
    }
    // Координаты остаются настоящими даже при разреженном листе A1:XFD1048576.
    return {
      name,
      columns: Array.from(columns)
        .sort((a, b) => a - b)
        .map(columnName),
      rows,
    };
  });
}

const types = {
  docx: "wordprocessingml.document",
  xlsx: "spreadsheetml.sheet",
  pptx: "presentationml.presentation",
};

export async function parseOffice({ blob, name }: { blob: Blob; name: string }): Promise<Result> {
  try {
    const kind = name.split(".").pop()?.toLowerCase();
    check(
      kind === "docx" || kind === "pptx" || kind === "xlsx",
      "Поддерживаются DOCX, XLSX и PPTX без макросов.",
    );
    limit(blob.size <= maxFile);
    const archive = new Archive(new Uint8Array(await blob.arrayBuffer()));
    const part = relationships(archive, "").first("officeDocument");
    check(part);
    const manifest = xml(archive, "[Content_Types].xml", "Types");
    check(
      !manifest.nodes.some((n) =>
        /macroEnabled|vbaProject|macrosheet|activeX/i.test(n.attrs.ContentType ?? ""),
      ),
      "Файлы с макросами и ActiveX не поддерживаются.",
    );
    const declared = children(manifest, "Override").find(
      (n) => n.attrs.PartName && decodeURIComponent(n.attrs.PartName) === `/${part}`,
    );
    check(
      declared?.attrs.ContentType ===
        `application/vnd.openxmlformats-officedocument.${types[kind]}.main+xml`,
    );
    if (kind === "docx") {
      const body = child(xml(archive, part, "document"), "body");
      check(body);
      return { kind, blocks: blocks(body) };
    }
    if (kind === "xlsx") return { kind, sheets: workbook(archive, part) };
    const presentation = xml(archive, part, "presentation");
    const rels = relationships(archive, part);
    const ids = children(child(presentation, "sldIdLst"), "sldId");
    limit(ids.length <= 1000);
    const deck = { elements: 0, chars: 0 };
    const slides = ids.map((id) => blocks(xml(archive, rels.part(id, "slide"), "sld"), deck));
    return { kind, slides };
  } catch (error) {
    return {
      kind: "error",
      message:
        error instanceof OfficeError
          ? error.message
          : "Не удалось прочитать файл. Проверьте формат и целостность документа.",
    };
  }
}
