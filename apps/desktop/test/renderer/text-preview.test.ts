import { expect, test } from "bun:test";
import { detectSeparator, MAX_RECORD, records } from "../../src/renderer/src/preview/text/csv.ts";
import {
  BLOCK,
  MAX_BYTES,
  MAX_ROWS,
  openDocument,
  type Query,
  type Source,
} from "../../src/renderer/src/preview/text/document.ts";
import type { Reply, Request } from "../../src/renderer/src/preview/text/reader.ts";

const query: Query = { search: "", errors: false, sort: null, page: 0 };
function source(part: BlobPart, options: Partial<Source> = {}): Source {
  return {
    blob: new Blob([part]),
    name: "Отчёт.csv",
    separator: "auto",
    encoding: "auto",
    header: true,
    tail: false,
    ...options,
  };
}

test("Разделители выгрузок D6, десятичная запятая, кавычки и табуляция", () => {
  for (const [text, sep] of [
    ["Город;Сумма\nОрёл;1,23\nТула;4,56", ";"],
    ["Орёл;1,23\nТула;4,56\nМосква;5,11", ";"],
    ['"длинный\nзаголовок",город\n"а;б",Орёл', ","],
    ["имя|город\nАня|Тула\nПётр|Москва", "|"],
    ["Цена\tГород\n1,23\tОрёл", "\t"],
  ] as const)
    expect(detectSeparator(text, false)).toBe(sep);
  expect(detectSeparator("А;Б\tВ\nа;б\tв", true)).toBe("\t");
  expect([...records('a,b,c\r\n"a\r\nb","x""y",\r\n\r\n1,2,3', ",")]).toEqual([
    ["a", "b", "c"],
    ["a\r\nb", 'x"y', ""],
    ["1", "2", "3"],
  ]);
  expect([...records('a,b\n1,"обрыв', ",", true)]).toEqual([["a", "b"]]);
  expect(() => [...records('a,b\n1,"обрыв', ",")]).toThrow("кавычки");
});

test("BOM UTF-8, UTF-16 LE/BE, Windows-1251, ручной ввод без BOM", async () => {
  const text = "Привет";
  for (const [bytes, encoding] of [
    [new TextEncoder().encode(`\ufeff${text}`), "utf-8"],
    [Buffer.from(`\ufeff${text}`, "utf16le"), "utf-16le"],
    [Buffer.from(`\ufeff${text}`, "utf16le").swap16(), "utf-16be"],
    [new Uint8Array([207, 240, 232, 226, 229, 242]), "windows-1251"],
  ] as const) {
    const read = await openDocument(source(bytes, { name: "test.txt" }));
    expect((await read(query)).encoding).toEqual(encoding);
    expect((await read(query)).rows[0]?.cells).toEqual([text]);
  }
  const manual = await openDocument(
    source(Buffer.from(text, "utf16le"), { encoding: "utf-16le", name: "test.txt" }),
  );
  expect((await manual(query)).rows[0]?.cells).toEqual([text]);
});

test("Числовой порядок, пустые и дополнительные поля, поиск по исходному номеру записи", async () => {
  const read = await openDocument(
    source("Кто;Цена\nЯ;2,10\nЁж;-5;ещё\nЯ;2,01\nБ;\nЯ;12,3", { separator: ";" }),
  );
  const page = await read({ ...query, sort: { column: 1, direction: 1 } });
  expect(page.columns.map((c) => c.title)).toEqual(["Кто", "Цена", "Столбец 3"]);
  expect(page.rows.map((r) => r.number)).toEqual([3, 4, 2, 6, 5]);
  expect(
    (await read({ ...query, sort: { column: 1, direction: -1 }, search: "я" })).rows.map(
      (row) => row.number,
    ),
  ).toEqual([6, 2, 4]);
  expect((await read(query)).rows[0]?.number).toBe(2);
});

test("Ограничения для бинарного файла, числа столбцов, строк и длины записи", async () => {
  await expect(openDocument(source("a\0b"))).rejects.toThrow("двоичный");
  await expect(openDocument(source(",".repeat(128), { separator: "," }))).rejects.toThrow("128");
  await expect(
    openDocument(source("x".repeat(MAX_RECORD + 1), { name: "abc.txt" })),
  ).rejects.toThrow("262");
  const rows = await openDocument(source("а\n".repeat(MAX_ROWS + 1), { name: "file.txt" }));
  expect(await rows(query)).toMatchObject({ limited: false, total: MAX_ROWS + 1 });
  const cells = await openDocument(source(`${"a,".repeat(99)}a\n`.repeat(5010)));
  expect(await cells(query)).toMatchObject({ limited: true, total: 5009 });
});

test("Конец LOG за границей окна в байтах, смешанные переводы строк и фильтр ошибок", async () => {
  const log = source(
    `INFO начало\r\n${(`${"Ж".repeat(100)}\n`).repeat(Math.ceil((9 * BLOCK) / 200))}ERROR final\r\nсбой\rINFO конец\n`,
    { name: "A.LOG" },
  );
  const first = await openDocument(log);
  expect((await first({ ...query, errors: true })).matches).toBe(2);
  const tail = await openDocument({ ...log, tail: true });
  expect((await tail({ ...query, page: -1 })).rows.at(-1)?.cells).toEqual(["INFO конец"]);
  expect((await tail({ ...query, errors: true })).rows.map((r) => r.cells[0])).toEqual([
    "ERROR final",
    "сбой",
  ]);
  expect(await tail({ ...query, errors: true, search: "FINAL" })).toMatchObject({
    matches: 1,
    limited: false,
    encoding: "utf-8",
  });
});

test("Worker читает Blob один раз, отвечает страницами и обрабатывает запрос без повторной передачи файла", async () => {
  const worker = new Worker(
    new URL("../../src/renderer/src/preview/text/text.worker.ts", import.meta.url).href,
    { type: "module" },
  );
  function request(request: Request) {
    return new Promise<Reply>((resolve, reject) => {
      worker.onerror = reject;
      worker.onmessage = (event: MessageEvent<Reply>) => resolve(event.data);
      worker.postMessage(request);
    });
  }
  try {
    const first = await request({
      id: 1,
      source: source(`Поле\n${"текст\n".repeat(10000)}конец`),
      query,
    });
    if ("error" in first) throw Error(first.error);
    expect(first.page.rows).toHaveLength(100);
    expect(first.page.total).toBe(10001);
    const last = await request({ id: 2, query: { ...query, page: 100 } });
    expect(last).toMatchObject({ id: 2, page: { rows: [{ number: 10002, cells: ["конец"] }] } });
    const match = await request({ id: 3, query: { ...query, search: "Конец" } });
    expect(match).toMatchObject({ id: 3, page: { matches: 1 } });
  } finally {
    worker.terminate();
  }
});

test("25 МиБ по частям, последний результат и переход на страницу без полного перечитывания", async () => {
  const offsets: number[] = [];
  const { blob: _, ...settings } = source("", { name: "test.md" });
  const block = `${"x".repeat(1023)}\n`;
  const normal = new Blob([block.repeat(1024)]);
  const last = new Blob([block.repeat(1023), `${"y".repeat(1019)}FiNd\n`]);
  const read = await openDocument({ ...settings, size: MAX_BYTES }, async (offset, length) => {
    expect(length).toBe(BLOCK);
    offsets.push(offset);
    return (offset + length === MAX_BYTES ? last : normal).arrayBuffer();
  });
  expect(offsets).toHaveLength(25);
  expect(await read(query)).toMatchObject({ total: 25600, pages: 256, limited: false });
  const page = await read({ ...query, page: 200 });
  expect(page.rows[0]?.number).toBe(20001);
  expect(offsets.slice(25)).toEqual([18 * BLOCK, 19 * BLOCK]);
  expect((await read({ ...query, search: "find" })).rows[0]?.number).toBe(25600);
  await expect(openDocument({ ...settings, size: MAX_BYTES + 1 })).rejects.toThrow("25 МиБ");
  await expect(
    openDocument({ ...settings, size: 10 }, async () => new ArrayBuffer(0)),
  ).rejects.toThrow("часть");
});

test("UTF-8, UTF-16 LE/BE: символ и CRLF на границах, возврат на страницу и поиск", async () => {
  for (const encoding of ["utf-8", "utf-16le", "utf-16be"] as const) {
    const utf8 = encoding === "utf-8";
    const width = utf8 ? BLOCK : BLOCK / 2;
    const prefix = `${"a".repeat(1023)}\n`.repeat(width / 1024 - 1);
    const line = `${"x".repeat(utf8 ? 1020 : 1022)}🌙finish`;
    const text = `\ufeff${prefix}${line}\r\nend`;
    const bytes = utf8 ? new TextEncoder().encode(text) : Buffer.from(text, "utf16le");
    if (encoding === "utf-16be" && Buffer.isBuffer(bytes)) bytes.swap16();
    const read = await openDocument(source(bytes, { name: "a.log" }));
    const page = await read({ ...query, page: -1 });
    expect(page.encoding).toBe(encoding);
    expect(page.total).toBe(width / 1024 + 1);
    expect(page.rows.slice(-2).map((r) => r.cells[0])).toEqual([line, "end"]);
    expect((await read({ ...query, search: "🌙FINISH" })).matches).toBe(1);
  }
  const text = `${`${"a".repeat(1023)}\n`.repeat(1023) + "x".repeat(1023)}\r\n\nend`;
  const read = await openDocument(source(text, { name: "a.txt" }));
  expect((await read({ ...query, page: -1 })).rows.slice(-2).map((r) => r.cells[0])).toEqual([
    "",
    "end",
  ]);
  expect((await read(query)).total).toBe(1026);
});

test("CSV multiline, разрыв кавычек, нумерация и поиск после границы сортировки", async () => {
  const chunk = `z,${"x".repeat(1020)}\r\n`.repeat(1024);
  const csv = new Blob([
    "a,b\r\n",
    chunk.repeat(8),
    chunk.slice(0, -1024),
    'v,"',
    "x".repeat(1015),
    '""42\r\nneedle"\r\nlast,one',
  ]);
  const read = await openDocument({ ...source(""), blob: csv });
  const page = await read({ ...query, sort: { column: 0, direction: 1 }, page: -1 });
  expect(page.limited).toBe(true);
  expect(page.total).toBe(9217);
  expect(page.rows.at(-2)?.cells).toEqual(["v", `${"x".repeat(1015)}"42\r\nneedle`]);
  expect(page.rows.at(-1)?.number).toBe(9218);
  expect((await read({ ...query, search: "needle" })).rows[0]?.number).toBe(9217);
});

test("Редкие совпадения LOG на нескольких блоках сохраняют исходные номера и хвост", async () => {
  const hit = "ERROR test\n";
  const fill = `${"x".repeat(1023)}\n`.repeat(1024);
  const read = await openDocument(
    source(`${hit.repeat(101)}${fill}ERROR вторая\r\n${fill}INFO пропуск\nERROR последняя`, {
      name: "a.log",
      tail: true,
    }),
  );
  const page = await read({ ...query, errors: true, page: -1 });
  expect(page.matches).toBe(103);
  expect(page.rows.map((row) => row.number)).toEqual([101, 1126, 2152]);
  expect(page.rows.at(-1)?.cells).toEqual(["ERROR последняя"]);
  expect((await read({ ...query, errors: true, page: 0 })).rows.at(-1)?.number).toBe(100);
});

test("Автокодировка учитывает Windows-1251 в конце после ASCII и повторяет поиск", async () => {
  const blob = new Blob([
    `${"x".repeat(1023)}\n`.repeat(1024),
    new Uint8Array([207, 240, 232, 226, 229, 242]),
  ]);
  const search = { ...query, search: "привет" };
  const read = await openDocument(source(blob, { name: "a.txt" }), undefined, search);
  expect(await read(search)).toMatchObject({
    encoding: "windows-1251",
    matches: 1,
    rows: [{ number: 1025, cells: ["Привет"] }],
  });
});

test("TSV с CRLF на границе и многострочной записью сортируется в пределах бюджета", async () => {
  const row = `2\t${"x".repeat(1020)}\r\n`;
  const text = `a\tb\r\n${row.repeat(1023)}2\t${"x".repeat(1016)}\r\n1\t"первая\r\nвторая"`;
  const read = await openDocument(source(text, { name: "a.tsv" }));
  const page = await read({ ...query, sort: { column: 0, direction: 1 } });
  expect(page).toMatchObject({ separator: "\t", limited: false, total: 1025 });
  expect(page.rows[0]).toMatchObject({ number: 1026, cells: ["1", "первая\r\nвторая"] });
});

test("Длинная строка LOG через несколько блоков и разрыв CRLF сохраняют адрес при переходе", async () => {
  const prefix = `${"a\n".repeat(100)}начало`;
  const fill = "x".repeat(3 * BLOCK - new Blob([prefix]).size - 1);
  const text = `${prefix}${fill}\r\nERROR оплата`;
  const read = await openDocument(source(text, { name: "checkout.log", plain: true }));
  const page = await read({ ...query, row: 102 });
  expect(page.total).toBe(102);
  expect(page.rows.at(-1)).toMatchObject({ number: 102, cells: ["ERROR оплата"] });
  const line = (await read({ ...query, row: 101 })).rows[0]?.cells[0];
  expect(line?.startsWith("начало")).toBe(true);
  expect(line?.endsWith("…")).toBe(true);
  expect(line?.length).toBeLessThan(8192);
});

test("Сокращение строки источника на границе эмодзи не разрывает символ и не дублирует многоточие", async () => {
  const start = "x".repeat(4095);
  const read = await openDocument(
    source(`${start}🌙${"y".repeat(BLOCK)}`, { name: "checkout.log", plain: true }),
  );
  expect((await read(query)).rows[0]?.cells[0]?.slice(-3)).toBe("xx…");
});

test("LOG ищет по полной строке на стыке блоков и сохраняет индекс при перелистывании", async () => {
  const blob = new Blob([
    "a\n".repeat(100),
    "x".repeat(BLOCK * 2 - 203),
    " ERROR Цена 18742",
    "\r\nконец",
  ]);
  const { blob: _blob, ...options } = source("", { name: "a.log", plain: true });
  const offsets: number[] = [];
  const read = await openDocument({ ...options, size: blob.size }, async (offset, length) => {
    offsets.push(offset);
    return blob.slice(offset, offset + length).arrayBuffer();
  });
  const count = offsets.length;
  const filter = { ...query, search: "error цена", errors: true };
  const hit = await read(filter);
  expect(hit.matches).toBe(1);
  expect(hit.rows[0]?.number).toBe(101);
  expect(hit.rows[0]?.cells[0]).toContain("ERROR Цена 18742");
  expect(hit.rows[0]?.cells[0]?.length).toBeLessThan(8192);
  await read({ ...filter, page: -1 });
  expect(offsets.length).toBe(count);
  expect((await read({ ...query, row: 102 })).rows.at(-1)?.number).toBe(102);
});
