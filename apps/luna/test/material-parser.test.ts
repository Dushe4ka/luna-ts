import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { toAbsPath } from "@luna/core";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { extractMaterial } from "../src/materials/extract.ts";
import { parseOffice } from "../src/materials/ooxml.ts";
import {
  MATERIAL_PARSER_ABI,
  MaterialParserError,
  materialParserCommand,
  packagedPdfWorker,
  parseMaterial,
} from "../src/materials/process.ts";

const fixtures = join(import.meta.dir, "fixtures/materials");
const tmp = mkdtempSync(join(tmpdir(), "luna-material-parser-test-"));
const env: Record<string, string> = {
  HOME: tmp,
  USERPROFILE: tmp,
  XDG_CONFIG_HOME: join(tmp, "config"),
  XDG_STATE_HOME: join(tmp, "state"),
  APPDATA: join(tmp, "AppData", "Roaming"),
  LOCALAPPDATA: join(tmp, "AppData", "Local"),
  PATH: "",
};
if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
const options = { cwd: toAbsPath(tmp), env, timeoutMs: 30_000 };

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("material parser process ABI", () => {
  test("a large UTF-8 reply is flushed to the pipe before the parser exits", async () => {
    const path = join(tmp, "large.csv");
    const text = `${"Тула|15\n".repeat(105000)}последняя строка|42`;
    writeFileSync(path, text);
    const result = await extractMaterial(path, "text/csv", new AbortController().signal);
    expect(result[0]?.text.length).toBe(text.length);
    expect(result[0]?.text.endsWith("последняя строка|42")).toBe(true);
  });
  test("development command disables cwd autoload and uses the local worker", () => {
    const command = materialParserCommand();
    expect(command).toContain("--no-env-file");
    expect(command.some((arg) => arg.startsWith("--config="))).toBe(true);
    expect(command).toContain("__material-parse");
    const worker = command[command.length - 1] as string;
    expect(command[command.length - 2]).toBe("--worker");
    expect(existsSync(worker)).toBe(true);
  });

  test("packaged worker has a fixed basename beside the executable", () => {
    const executable = join(tmp, "install with spaces", "luna.exe");
    expect(packagedPdfWorker(executable)).toBe(join(dirname(executable), "pdf.worker.mjs"));
    expect(packagedPdfWorker(executable).endsWith("node_modules")).toBe(false);
  });

  test.each(["pdf", "docx", "xlsx", "pptx"] as const)(
    "%s returns ABI v1 segments with the known offline word",
    async (format) => {
      const segments = await parseMaterial(
        { abi: MATERIAL_PARSER_ABI, format, path: join(fixtures, `known.${format}`) },
        options,
      );
      expect(segments.length).toBeGreaterThan(0);
      expect(segments.every((segment) => typeof segment.locator === "string")).toBe(true);
      expect(segments.map((segment) => segment.text).join("\n")).toContain("LUNA_D2_OFFLINE");
    },
  );

  test("a hung child is killed and reported as timeout", async () => {
    const command = [...materialParserCommand()];
    const entry = command.indexOf("__material-parse");
    command.splice(entry, command.length - entry, "__material-parser-hang");
    const started = Date.now();
    const error = await parseMaterial(
      { abi: MATERIAL_PARSER_ABI, format: "pdf", path: join(fixtures, "known.pdf") },
      { ...options, command, timeoutMs: 100 },
    ).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(MaterialParserError);
    expect((error as MaterialParserError).code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

const pdfType = "application/pdf";
const docxType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const xlsxType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const pptxType = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const signal = new AbortController().signal;
const relationship = (id: string, kind: string, target: string) =>
  `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${kind}" Target="${target}"/>`;

function officeFixture(
  format: "docx" | "xlsx" | "pptx",
  stem: string,
  edits: Record<string, string>,
) {
  const files = unzipSync(readFileSync(join(fixtures, `known.${format}`)));
  for (const [name, xml] of Object.entries(edits)) files[name] = strToU8(xml);
  const path = join(tmp, `${stem}.${format}`);
  writeFileSync(path, zipSync(Object.fromEntries(Object.entries(files).reverse())));
  return path;
}

describe("extractMaterial", () => {
  test("PDF locators follow physical page order", async () => {
    const result = await extractMaterial(join(fixtures, "multi-page.pdf"), pdfType, signal);
    expect(result.map((item) => item.locator)).toEqual(["page:1", "page:2"]);
    expect(result.every((item) => item.text.includes("LUNA_D2_OFFLINE"))).toBe(true);
  });

  test.each([
    ["password", "password_required"],
    ["no-text", "no_text"],
  ] as const)("%s PDF reports %s", async (name, code) => {
    await expect(
      extractMaterial(join(fixtures, `${name}.pdf`), pdfType, signal),
    ).rejects.toMatchObject({ code });
  });

  test("DOCX preserves the order of paragraphs and tab-separated table cells", async () => {
    const path = officeFixture("docx", "table", {
      "word/document.xml":
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Привет &amp; мир &#x1F319; <![CDATA[&raw;]]></w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>слева</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>справа</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    });
    expect(await extractMaterial(path, docxType, signal)).toEqual([
      { locator: "paragraph:1", text: "Привет & мир 🌙 &raw;" },
      { locator: "table:1:row:1", text: "слева\t\tсправа" },
    ]);
  });

  test("XLSX follows workbook order and preserves sparse cell coordinates and formula cache", async () => {
    const path = officeFixture("xlsx", "ordered", {
      "xl/workbook.xml":
        '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Первый" r:id="secondPart"/><sheet name="Второй" r:id="firstPart"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": `<Relationships>${relationship("firstPart", "worksheet", "worksheets/sheet1.xml")}${relationship("strings", "sharedStrings", "sharedStrings.xml")}${relationship("secondPart", "worksheet", "worksheets/sheet2.xml")}</Relationships>`,
      "xl/worksheets/sheet2.xml":
        '<worksheet><sheetData><row r="5"><c r="B5" t="s"><v>0</v></c><c r="E5"><f>1+1</f><v>42</v></c><c r="F5"><f>1+1</f></c></row></sheetData></worksheet>',
      "xl/sharedStrings.xml": "<sst><si><r><t>общая</t></r><r><t> строка</t></r></si></sst>",
    });
    expect(await extractMaterial(path, xlsxType, signal)).toEqual([
      { locator: "sheet:Первый!B5", text: "общая строка" },
      { locator: "sheet:Первый!E5", text: "42" },
      { locator: "sheet:Второй!A1", text: "LUNA_D2_OFFLINE" },
    ]);
  });

  test("PPTX follows presentation relationships rather than ZIP order", async () => {
    const files = unzipSync(readFileSync(join(fixtures, "known.pptx")));
    const slide = files["ppt/slides/slide1.xml"];
    if (!slide) throw new Error("Missing slide fixture");
    const path = officeFixture("pptx", "ordered", {
      "ppt/presentation.xml":
        '<presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sldIdLst><sldId r:id="id2"/><sldId r:id="id1"/></sldIdLst></presentation>',
      "ppt/_rels/presentation.xml.rels": `<Relationships>${relationship("id1", "slide", "slides/slide1.xml")}${relationship("id2", "slide", "slides/slide2.xml")}</Relationships>`,
      "ppt/slides/slide2.xml": strFromU8(slide).replace("LUNA_D2_OFFLINE", "Первый слайд"),
    });
    expect(await extractMaterial(path, pptxType, signal)).toEqual([
      { locator: "slide:1", text: "Первый слайд" },
      { locator: "slide:2", text: "LUNA_D2_OFFLINE" },
    ]);
  });

  test("Office rejects DTD, external main relationships and a truncated ZIP", async () => {
    const entity = officeFixture("docx", "entity", {
      "word/document.xml":
        '<!DOCTYPE document [<!ENTITY payload "blocked">]><document><body><p><t>&payload;</t></p></body></document>',
    });
    const undeclared = officeFixture("docx", "undeclared", {
      "word/document.xml": "<document><body><p><t>&payload;</t></p></body></document>",
    });
    const external = officeFixture("docx", "external", {
      "_rels/.rels": `<Relationships>${relationship("id", "officeDocument", "https://example.invalid/word.xml").replace("/>", ' TargetMode="External"/>')}</Relationships>`,
    });
    const truncated = join(tmp, "truncated.docx");
    writeFileSync(truncated, readFileSync(join(fixtures, "known.docx")).subarray(0, -8));
    for (const path of [entity, undeclared, external, truncated, join(fixtures, "known.xlsx")]) {
      await expect(extractMaterial(path, docxType, signal)).rejects.toMatchObject({
        code: "corrupt",
      });
    }
  });

  test("Office ZIP budget applies across selected XML entries", () => {
    const data = readFileSync(join(fixtures, "known.docx"));
    expect(() => parseOffice(data, "docx", () => {}, 800)).toThrow(
      expect.objectContaining({ code: "limit" }),
    );
  });

  test("text preserves UTF-8 and line endings and rejects malformed UTF-8", async () => {
    const valid = join(tmp, "valid.csv");
    const invalid = join(tmp, "invalid.txt");
    writeFileSync(valid, "имя,🌙\r\nЛуна,1\r\n");
    writeFileSync(invalid, Buffer.from([0xc3, 0x28]));
    expect(await extractMaterial(valid, "text/csv", signal)).toEqual([
      { locator: "text", text: "имя,🌙\r\nЛуна,1\r\n" },
    ]);
    await expect(extractMaterial(invalid, "text/plain", signal)).rejects.toMatchObject({
      code: "corrupt",
    });
  });

  test("decodes BOMs and Cyrillic Windows-1251 without normalizing tabs or line endings", async () => {
    const path = join(tmp, "table.tsv");
    const value = "Луна\t123\r\n";
    for (const bytes of [
      Buffer.from(`\ufeff${value}`),
      Buffer.from(`\ufeff${value}`, "utf16le"),
      Buffer.from(`\ufeff${value}`, "utf16le").swap16(),
      Buffer.from([0xcb, 0xf3, 0xed, 0xe0, 9, 49, 50, 51, 13, 10]),
    ]) {
      writeFileSync(path, bytes);
      expect(await extractMaterial(path, "text/tab-separated-values", signal)).toEqual([
        { locator: "text", text: value },
      ]);
    }
  });

  test("rejects binary data, broken BOM text and disguised files", async () => {
    const path = join(tmp, "fake.log");
    for (const bytes of [
      Buffer.from([0xcb, 0xf3, 0xed, 0xe0, 0x00]),
      Buffer.from([0xcb, 0xf3, 0xed, 0xe0, 0x01]),
      Buffer.from([0xff, 0xfe, 65]),
      Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      Buffer.from("%PDF-1.4\n%%EOF"),
      Buffer.from([0xef, 0xbb, 0xbf, 0xcb, 0xf3, 0xed, 0xe0]),
      Buffer.from("\ufeffЛуна\u0000", "utf16le"),
      readFileSync(join(fixtures, "pixel.png")),
    ]) {
      writeFileSync(path, bytes);
      await expect(extractMaterial(path, "text/plain", signal)).rejects.toMatchObject({
        code: "corrupt",
      });
    }
  });

  test("PNG is validated and returns an empty text index", async () => {
    const pixel = join(fixtures, "pixel.png");
    expect(await extractMaterial(pixel, "image/png", signal)).toEqual([]);
    await expect(extractMaterial(pixel, "image/jpeg", signal)).rejects.toMatchObject({
      code: "corrupt",
    });
  });

  test("cancelled extraction releases its slot for queued work", async () => {
    const controller = new AbortController();
    const path = join(fixtures, "known.pdf");
    const cancelling = extractMaterial(path, pdfType, controller.signal);
    const outcomes = Promise.allSettled([
      cancelling,
      extractMaterial(path, pdfType, signal),
      extractMaterial(path, pdfType, signal),
    ]);
    await Bun.sleep(10);
    controller.abort();
    expect(await outcomes).toEqual([
      { status: "rejected", reason: expect.objectContaining({ code: "interrupted" }) },
      { status: "fulfilled", value: expect.any(Array) },
      { status: "fulfilled", value: expect.any(Array) },
    ]);
  });
});
