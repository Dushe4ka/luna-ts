import { expect, test } from "bun:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import { parseOffice, type Result } from "../../src/renderer/src/preview/office/parse.ts";

type Format = "docx" | "xlsx" | "pptx";
function fixture(format: Format) {
  return Bun.file(
    new URL(`../../../luna/test/fixtures/materials/known.${format}`, import.meta.url),
  );
}

async function office(
  format: Format,
  parts: Record<string, string>,
  edit?: (data: Uint8Array) => void,
) {
  const entries = unzipSync(new Uint8Array(await fixture(format).arrayBuffer()));
  for (const [name, value] of Object.entries(parts)) entries[name] = strToU8(value);
  const data = zipSync(entries);
  edit?.(data);
  return parseOffice({
    blob: new Blob([new Uint8Array(data)]),
    name: `Тест.${format.toUpperCase()}`,
  });
}

function rel(id: string, kind: string, path: string, extra = "") {
  return `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${kind}" Target="${path}" ${extra}/>`;
}

test("реальный worker получает Blob и возвращает данные без DOM", async () => {
  const worker = new Worker(
    new URL("../../src/renderer/src/preview/office/office.worker.ts", import.meta.url).href,
    { type: "module" },
  );
  try {
    for (const kind of ["docx", "xlsx", "pptx"] as const) {
      const reply = new Promise<Result>((resolve, reject) => {
        worker.onmessage = (e) => resolve(e.data);
        worker.onerror = reject;
      });
      worker.postMessage({
        blob: new Blob([await fixture(kind).arrayBuffer()]),
        name: `test.${kind}`,
      });
      const result = await reply;
      expect(result.kind).toBe(kind);
      expect(JSON.stringify(result)).toContain("LUNA_D2_OFFLINE");
    }
  } finally {
    worker.terminate();
  }
});

test("DOCX сохраняет структуру, стили, CDATA и пробелы, ссылки остаются текстом", async () => {
  const result = await office("docx", {
    "word/document.xml": `<w:document><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Отчёт</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>А</w:t></w:r></w:p></w:tc><w:tc/><w:tc><w:p><w:t>Б</w:t></w:p></w:tc></w:tr></w:tbl>
      <w:p><w:hyperlink r:id="url"><w:r><w:rPr><w:b/><w:i w:val="0"/></w:rPr>
      <w:t> &amp; &#x1f319; <![CDATA[&raw;]]></w:t><w:br/><w:t>&lt;img&gt;</w:t></w:r></w:hyperlink></w:p>
    </w:body></w:document>`,
    "word/_rels/document.xml.rels": `<Relationships>${rel("url", "hyperlink", "https://example.invalid", 'TargetMode="External"')}</Relationships>`,
  });
  expect(result).toMatchObject({
    kind: "docx",
    blocks: [
      { kind: "h1", runs: [{ value: "Отчёт" }] },
      { kind: "table", rows: [["А", "", "Б"]] },
      { kind: "p", runs: [{ bold: true, italic: false, value: " & 🌙 &raw;\n<img>" }] },
    ],
  });
  expect(JSON.stringify(result)).not.toContain("example.invalid");
});

const book = {
  "xl/workbook.xml":
    '<workbook><sheets><sheet name="План" r:id="second"/><sheet name="Факт" r:id="first"/></sheets></workbook>',
  "xl/_rels/workbook.xml.rels": `<Relationships>${rel("first", "worksheet", "worksheets/sheet1.xml")}${rel("second", "worksheet", "/xl/worksheets/sheet2.xml")}${rel("strings", "sharedStrings", "sharedStrings.xml")}</Relationships>`,
  "xl/sharedStrings.xml": "<sst><si><r><t>Общая</t></r><r><t> строка</t></r></si></sst>",
  "xl/worksheets/sheet2.xml": `<worksheet><sheetData><row r="5"><c r="B5" t="s"><v>0</v></c><c r="E5"><f>WEBSERVICE("https://example.invalid")</f><v>42</v></c><c><f>1+1</f></c></row>
  <row r="1048576"><c r="XFD1048576"><v>9</v></c></row></sheetData></worksheet>`,
};

test("XLSX использует порядок книги, реальные адреса и кэш без вычисления формул", async () => {
  const result = await office("xlsx", book);
  expect(result).toEqual({
    kind: "xlsx",
    sheets: [
      {
        name: "План",
        columns: ["B", "E", "XFD"],
        rows: [
          { number: 5, cells: { B: "Общая строка", E: "42" } },
          { number: 1048576, cells: { XFD: "9" } },
        ],
      },
      { name: "Факт", columns: ["A"], rows: [{ number: 1, cells: { A: "LUNA_D2_OFFLINE" } }] },
    ],
  });
});

test("PPTX читает связи по r:id и распознаёт заголовок слайда", async () => {
  const result = await office("pptx", {
    "ppt/presentation.xml":
      '<presentation><sldIdLst><sldId id="256" r:id="b"/><sldId id="257" r:id="a"/></sldIdLst></presentation>',
    "ppt/_rels/presentation.xml.rels": `<Relationships>${rel("a", "slide", "slides/slide1.xml")}${rel("b", "slide", "slides/slide2.xml")}</Relationships>`,
    "ppt/slides/slide2.xml":
      '<p:sld><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:rPr b="1"/><a:t>Тема</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
  });
  expect(result).toMatchObject({
    kind: "pptx",
    slides: [
      [{ kind: "h1", runs: [{ value: "Тема", bold: true }] }],
      [{ runs: [{ value: "LUNA_D2_OFFLINE" }] }],
    ],
  });
});

test("отклоняет DTD, неизвестные сущности, макросы, неверные пути и подмену формата", async () => {
  for (const xml of [
    '<!DOCTYPE document [<!ENTITY x SYSTEM "file:///tmp/x">]><document><body/></document>',
    "<document><body><p><t>&x;</t></p></body></document>",
    "<document><body></document>",
  ]) {
    expect((await office("docx", { "word/document.xml": xml })).kind).toBe("error");
  }
  for (const path of [
    "file:///word/document.xml",
    "//host/file",
    "%2e%2e/word/document.xml",
    "https%3a//example.invalid",
  ]) {
    expect(
      (
        await office("docx", {
          "_rels/.rels": `<Relationships>${rel("id", "officeDocument", path)}</Relationships>`,
        })
      ).kind,
    ).toBe("error");
  }
  expect(
    (
      await office("xlsx", {
        ...book,
        "xl/_rels/workbook.xml.rels": book["xl/_rels/workbook.xml.rels"].replace(
          'Id="second"',
          'Id="second" TargetMode="External"',
        ),
      })
    ).kind,
  ).toBe("error");
  expect((await office("docx", { "word/vbaProject.bin": "macro" })).kind).toBe("error");
  expect((await parseOffice({ blob: fixture("xlsx"), name: "fake.docx" })).kind).toBe("error");
});

test("проверяет CRC, шифрование, число записей, размер и фактический вывод DEFLATE", async () => {
  for (const field of ["crc", "encrypted", "entries", "limit", "wrong-size"]) {
    const result = await office("docx", {}, (data) => {
      const view = new DataView(data.buffer, data.byteOffset, data.length);
      const end = data.length - 22;
      const header = view.getUint32(end + 16, true);
      if (field === "entries") view.setUint16(end + 10, 2001, true);
      if (field === "crc") view.setUint32(header + 16, 0, true);
      if (field === "encrypted") view.setUint16(header + 8, 1, true);
      if (field === "limit") view.setUint32(header + 24, 0xffffffff, true);
      if (field === "wrong-size") view.setUint32(header + 24, 1, true);
    });
    expect(result.kind).toBe("error");
  }
});

test("повтор длинного значения sharedStrings ограничен независимо от размера архива", async () => {
  const result = await office("xlsx", {
    ...book,
    "xl/sharedStrings.xml": `<sst><si><t>${"А".repeat(60000)}</t></si></sst>`,
    "xl/worksheets/sheet2.xml": `<worksheet><sheetData><row>${'<c t="s"><v>0</v></c>'.repeat(70)}</row></sheetData></worksheet>`,
  });
  expect(result.kind).toBe("error");
});

test("XLSX исключает hidden и veryHidden до чтения листов и не выдаёт скрытые строки и столбцы", async () => {
  const result = await office("xlsx", {
    ...book,
    "xl/workbook.xml": `<workbook><sheets>
      <sheet name="Скрытый" state="hidden" r:id="first"/>
      <sheet name="План" state="visible" r:id="second"/>
      <sheet name="Закрытый" state="veryHidden" r:id="absent"/>
    </sheets></workbook>`,
    "xl/worksheets/sheet2.xml": `<worksheet>
      <cols><col min="2" max="3" hidden="1"/><col min="4" max="4" hidden="false"/></cols>
      <cols><col min="5" max="6" hidden="true"/><col min="8" max="8" width="0"/></cols>
      <sheetData>
        <row r="5" hidden="1"><c><v>закрыто</v></c></row>
        <row hidden="true"><c><v>закрыто</v></c></row>
        <row hidden="0"><c><v>1</v></c><c t="s"><v>0</v></c><c><v>закрыто</v></c>
          <c><v>4</v></c><c r="F7"><v>закрыто</v></c><c><v>7</v></c><c><v>закрыто</v></c></row>
        <row><c r="C8"><v>закрыто</v></c></row>
        <row ht="0.0"><c><v>закрыто</v></c></row>
        <row hidden="false"><c><v>10</v></c></row>
      </sheetData></worksheet>`,
  });
  expect(result).toEqual({
    kind: "xlsx",
    sheets: [
      {
        name: "План",
        columns: ["A", "D", "G"],
        rows: [
          { number: 7, cells: { A: "1", D: "4", G: "7" } },
          { number: 10, cells: { A: "10" } },
        ],
      },
    ],
  });
});

test("XLSX учитывает скрытие строк по умолчанию и пересечение диапазонов до XFD", async () => {
  const result = await office("xlsx", {
    ...book,
    "xl/worksheets/sheet2.xml": `<worksheet><sheetFormatPr zeroHeight="1"/>
    <cols><col min="2" max="16384" hidden="1"/><col min="3" max="4" hidden="true"/></cols>
    <sheetData>
      <row><c><v>скрыто</v></c></row>
      <row hidden="false"><c><v>есть</v></c><c r="XFD2"><v>скрыто</v></c></row>
    </sheetData></worksheet>`,
  });
  expect(result.kind === "xlsx" && result.sheets[0]).toEqual({
    name: "План",
    columns: ["A"],
    rows: [{ number: 2, cells: { A: "есть" } }],
  });
});

test("XLSX не игнорирует некорректные границы скрытого диапазона", async () => {
  for (const max of ["0", "16385", "NaN"]) {
    const result = await office("xlsx", {
      ...book,
      "xl/worksheets/sheet2.xml": `<worksheet>
      <cols><col min="1" max="${max}" hidden="true"/></cols>
      <sheetData><row><c><v>не показывать</v></c></row></sheetData></worksheet>`,
    });
    expect(result.kind).toBe("error");
  }
});

test("нулевые размеры по умолчанию оставляют только явно видимые ячейки XLSX", async () => {
  const result = await office("xlsx", {
    ...book,
    "xl/worksheets/sheet2.xml": `<worksheet>
  <sheetFormatPr defaultColWidth="0" defaultRowHeight="0"/>
  <cols><col min="2" max="3" width="10"/><col min="3" max="3" hidden="1"/></cols>
  <sheetData>
    <row><c r="B1"><v>скрыто</v></c></row>
    <row ht="12"><c><v>скрыто</v></c><c><v>показано</v></c><c><v>скрыто</v></c></row>
  </sheetData></worksheet>`,
  });
  expect(result.kind === "xlsx" && result.sheets[0]).toEqual({
    name: "План",
    columns: ["B"],
    rows: [{ number: 2, cells: { B: "показано" } }],
  });
});

test("DOCX — Fallback и удалённые фрагменты пропускаются и внутри абзаца и таблицы", async () => {
  const result = await office("docx", {
    "word/document.xml": `<w:document><w:body>
      <mc:Fallback><w:p><w:t>дубль</w:t></w:p></mc:Fallback>
      <w:p><w:r><w:t>42</w:t></w:r><w:del><w:r><w:t>удалено</w:t></w:r></w:del></w:p>
      <w:p><w:r><w:t>99</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><mc:Fallback><w:p><w:t>дубль</w:t></w:p></mc:Fallback>
        <w:p><w:r><w:t>итог</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    </w:body></w:document>`,
  });
  expect(result).toMatchObject({
    kind: "docx",
    blocks: [
      { number: 1, runs: [{ value: "42" }] },
      { number: 2, runs: [{ value: "99" }] },
      { number: 1, rows: [["итог"]] },
    ],
  });
});
