import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProvider, SourceLedger, toAbsPath } from "@luna/core";
import { type MaterialReading, SourceLocator } from "@luna/protocol";
import { attachmentWindow } from "../src/agent.ts";
import { extractMaterial } from "../src/materials/extract.ts";
import { passages } from "../src/materials/passages.ts";
import { shutdown } from "../src/server/app.ts";
import { attachmentContext } from "../src/server/runtime.ts";
import { cleanup, type MakeAppOptions, makeApp, makeEnv } from "./support/server.ts";

const csv: MaterialReading = { encoding: "windows-1251", separator: ";", header: false };
const source = () => ({
  sources: new SourceLedger(),
  sessionId: "session",
  turnId: "turn",
  id: "file-id",
  displayName: "отчёт",
  revision: "a".repeat(64),
});

test("locatorMatrix", () => {
  const segments = [
    { locator: "page:2", text: "повтор" },
    { locator: "page:5", text: "повтор" },
    { locator: "paragraph:7", text: "абзац" },
    { locator: "table:2:row:2", text: "а\t\tв" },
    { locator: "sheet:За март !!D6", text: "10" },
    { locator: "sheet:За март !!D7", text: "8,2" },
    { locator: "slide:4", text: "итог" },
  ];
  const result = [...passages(segments)];
  expect(result.map((p) => p.text)).toEqual(segments.map((s) => s.text));
  expect(result.map((p) => SourceLocator.parse(p.locator))).toEqual([
    { kind: "page", page: 2, quote: "повтор" },
    { kind: "page", page: 5, quote: "повтор" },
    { kind: "paragraph", paragraph: 7 },
    { kind: "table", table: 2, row: 2 },
    { kind: "cell", sheet: "За март !", cell: "D6" },
    { kind: "cell", sheet: "За март !", cell: "D7" },
    { kind: "slide", slide: 4 },
  ]);
});

test("oldTextSegment", () => {
  expect([...passages([{ locator: "text", text: "один\r\n\r\n🐈\rконец" }])]).toEqual([
    { locator: { kind: "lines", start: 1, end: 1 }, text: "один" },
    { locator: { kind: "lines", start: 3, end: 3 }, text: "🐈" },
    { locator: { kind: "lines", start: 4, end: 4 }, text: "конец" },
  ]);
  const data = [{ locator: "text", text: 'имя;;цена\r\n\r\n"А;""Б""\r\nВ";;18' }];
  expect([...passages(data, csv)].slice(-2)).toEqual([
    { locator: { kind: "record", row: 2, column: 1, reading: csv }, text: 'А;"Б"\r\nВ' },
    { locator: { kind: "record", row: 2, column: 3, reading: csv }, text: "18" },
  ]);
});

test("splitWindow", () => {
  const segments = [
    { locator: "page:1", text: "🌙первый абзац ".repeat(5) },
    { locator: "page:2", text: "🐈второй абзац".repeat(4) },
  ];
  const ctx = source();
  let offset: number | null = 0;
  let raw = "";
  while (offset !== null) {
    const window = attachmentWindow(segments, offset, 25, ctx);
    expect([...window.text].length).toBeLessThanOrEqual(25);
    expect(window.text).not.toMatch(/[\ud800-\udfff]/u);
    for (const match of window.text.matchAll(/\[(S\d+)\] ([^\n]+)/gu)) {
      const ref = ctx.sources.resolve(match[1] ?? "");
      expect(ref).toMatchObject({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        revision: ctx.revision,
        origin: { kind: "material", id: ctx.id },
        locator: { kind: "page", quote: match[2]?.trim() },
        fragmentHash: createHash("sha256")
          .update(match[2] ?? "")
          .digest("hex"),
      });
    }
    raw += window.text.replace(/\[S\d+\] /g, "");
    if (window.nextOffset !== null) {
      expect(window.nextOffset).toBeGreaterThan(offset);
      expect(window.nextOffset).toBe([...raw].length);
    }
    offset = window.nextOffset;
  }
  expect(raw).toBe(segments.map((s) => s.text).join("\n"));
  expect(ctx.sources.resolve("S1")?.locator).toMatchObject({ kind: "page", page: 1 });
});

test("only delivered cells get markers and adjacent Excel cells share one range", () => {
  const ctx = source();
  const segments = ["B6", "D6", "E6", "D7"].map((cell, i) => ({
    locator: `sheet:Итоги !!${cell}`,
    text: String(i),
  }));
  const window = attachmentWindow(segments, 0, 100, ctx);
  expect(window.text.match(/\[S\d+\]/g)).toHaveLength(3);
  expect(ctx.sources.resolve("S2")?.locator).toEqual({
    kind: "cell",
    sheet: "Итоги !",
    cell: "D6",
    endCell: "E6",
  });
  const narrow = source();
  expect(attachmentWindow(segments, 0, 2, narrow).text).toBe("0\n");
  expect(narrow.sources.resolve("S1")).toBeUndefined();
});

test("CSV continuation keeps raw offsets, escaped quotes and original columns", () => {
  const ctx = { ...source(), reading: csv };
  const text = 'имя;;цена\r\n"а;""б""\nв";;18';
  const first = attachmentWindow([{ locator: "text", text }], 0, 100, ctx);
  expect(first.text.replace(/\[S\d+\] /g, "")).toBe(text);
  expect(ctx.sources.resolve("S4")?.locator).toEqual({
    kind: "record",
    row: 2,
    column: 3,
    reading: csv,
  });
  const last = attachmentWindow([{ locator: "text", text }], text.indexOf("18"), 100, ctx);
  expect(last.text).toBe("[S4] 18");
});

test("mixed PDF reports its empty page without issuing a citation", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mixed-pdf-"));
  try {
    const input = readFileSync(
      join(import.meta.dir, "fixtures/materials/multi-page.pdf"),
      "latin1",
    );
    const path = join(tmp, "mixed.pdf");
    writeFileSync(path, input.replace("/Contents 6 0 R", " ".repeat(15)), "latin1");
    const segments = await extractMaterial(path, "application/pdf", new AbortController().signal);
    expect(segments[0]).toEqual({ locator: "page:1:no_text", text: "" });
    const ctx = source();
    const window = attachmentWindow(segments, 0, 200, ctx);
    expect(window.text).toContain("page 1: no text");
    const exact = attachmentWindow(segments, 0, "[page 1: no text]".length, source());
    expect(exact.nextOffset).toBeGreaterThan(0);
    expect(ctx.sources.resolve("S1")?.locator).toMatchObject({ kind: "page", page: 2 });
    expect(ctx.sources.resolve("S2")).toBeUndefined();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("quoted CSV longer than the preview still has an address in the first window", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp(env);
  try {
    const sessionId = app.state.log.create(toAbsPath(tmp));
    const store = app.state.materials;
    const data = Buffer.from(`"${"x".repeat(42000)}";123`);
    const item = await store.upload(
      sessionId,
      { requestId: crypto.randomUUID(), displayName: "/private/[S99].csv", mediaType: "text/csv" },
      (async function* () {
        yield data;
      })(),
    );
    store.finishExtraction(sessionId, item.id, [{ locator: "text", text: "auto" }]);
    const { sources, turnId } = source();
    const { text } = await attachmentContext(
      store,
      sessionId,
      [item],
      { [item.id]: csv },
      { sources, turnId },
    );
    const narrow = source();
    const limited = await attachmentContext(
      store,
      sessionId,
      [item],
      { [item.id]: csv },
      { sources: narrow.sources, turnId, limit: 400 },
    );
    const tiny = source();
    const warning = await attachmentContext(
      store,
      sessionId,
      [item],
      { [item.id]: csv },
      { sources: tiny.sources, turnId, limit: 60 },
    );
    expect([...warning.text].length).toBeLessThanOrEqual(60);
    expect(tiny.sources.entries()).toHaveLength(0);
    expect([...limited.text].length).toBeLessThanOrEqual(400);
    expect(limited.text).toContain("Use read_attachment with offset");
    expect(narrow.sources.entries()).toHaveLength(1);
    expect(text).not.toContain("/private/");
    expect(text).not.toContain("[S99]");
    expect(text).toContain('[S1] "xxx');
    expect([...text].length).toBeLessThanOrEqual(8000);
    expect(sources.resolve("S1")).toMatchObject({
      revision: createHash("sha256").update(data).digest("hex"),
      locator: { kind: "record", row: 1, column: 1, reading: csv },
    });
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

test("bad CSV cannot be reported as searched; raw data remains readable", () => {
  const data = [{ locator: "csv:utf-8", text: 'a;b\r\n1;"x' }];
  expect(() => [...passages(data, csv)]).toThrow();
  const ctx = { ...source(), reading: csv };
  const window = attachmentWindow(data, 0, 100, ctx);
  expect(window.text).toContain('1;"x');
  expect(ctx.sources.entries()).toHaveLength(2);
});

test("auto CSV reading and physical numbers remain stable after the ninth marker", () => {
  for (const encoding of ["utf-8", "windows-1251"] as const) {
    const text = `Код;Город\r\n${'1;"Орёл\nТула"\r\n'.repeat(10)}`;
    const segments = [{ locator: `csv:${encoding}`, text }];
    const ctx = source();
    expect([...passages(segments)].at(-1)).toEqual({
      text: "Орёл\nТула",
      locator: {
        kind: "record",
        row: 11,
        column: 2,
        reading: { encoding, separator: ";", header: true },
      },
    });
    let raw = "";
    do {
      const part = attachmentWindow(segments, [...raw].length, 33, ctx);
      expect([...part.text].length).toBeLessThanOrEqual(33);
      const previous = raw;
      raw += part.text.replace(/\[S\d+\] /g, "");
      expect(raw.length).toBeGreaterThan(previous.length);
      if (part.nextOffset === null) break;
    } while (raw.length < text.length);
    expect(raw).toBe(text);
    expect(new Set(ctx.sources.entries().map(([, ref]) => JSON.stringify(ref.locator))).size).toBe(
      22,
    );
  }
});

test("короткое окно не пропускает фальшивую метку, части строки получают разные отпечатки", () => {
  const ctx = source();
  expect(attachmentWindow([{ locator: "text", text: "[S2] " }], 0, 5, ctx).text).not.toContain(
    "[S2]",
  );
  const data = [{ locator: "text", text: "12345678" }];
  expect(attachmentWindow(data, 0, 9, ctx).text).toBe("[S1] 1234");
  expect(attachmentWindow(data, 4, 9, ctx).text).toBe("[S2] 5678");
  expect(ctx.sources.resolve("S1")?.fragmentHash).not.toEqual(
    ctx.sources.resolve("S2")?.fragmentHash,
  );
});

test("два read_attachment без смещения не дублируют первое окно в запросе модели", async () => {
  const { tmp, env } = makeEnv();
  const providers = new Map<string, FakeProvider>();
  const scripts: NonNullable<MakeAppOptions["scripts"]> = {};
  const app = makeApp(env, { providers, scripts });
  try {
    const session = app.state.log.create(toAbsPath(tmp));
    const store = app.state.materials;
    const text = "Сумма 18742";
    const { id } = await store.upload(
      session,
      { requestId: crypto.randomUUID(), displayName: "a.txt", mediaType: "text/plain" },
      (async function* () {
        yield Buffer.from(text);
      })(),
    );
    store.finishExtraction(session, id, [{ locator: "text", text }]);
    scripts[session] = [
      FakeProvider.call("read_attachment", { id }, "first"),
      FakeProvider.call("read_attachment", { id }, "again"),
      FakeProvider.text("Итог [S1]"),
    ];
    const response = await app.request(`/sessions/${session}/messages`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({
        workdir: tmp,
        content: "Проверь",
        client_message_id: crypto.randomUUID(),
        material_ids: [id],
      }),
    });
    expect(await response.text()).toContain('"citations"');
    const messages = providers.get(session)?.requests[2]?.messages;
    expect(messages?.filter((m) => m.role === "tool")).toHaveLength(2);
    expect(JSON.stringify(messages).match(/Сумма 18742/g)).toHaveLength(1);
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

test("повтор окна сохраняет nextOffset и возвращает утраченный при сокращении фрагмент", () => {
  const ctx = source();
  const segments = [{ locator: "text", text: "🐈кот\nлуна\nхвост" }];
  const read = () => attachmentWindow(segments, 0, 19, ctx);
  const first = read();
  expect(first).toEqual({ text: "[S1] 🐈кот\n[S2] луна", nextOffset: 9 });
  ctx.sources.visible = new Set(["S1", "S2"]);
  const repeat = read();
  expect(repeat.nextOffset).toBe(9);
  expect(repeat.text).not.toMatch(/кот|луна|\[S\d+\]/);
  ctx.sources.visible = new Set(["S2"]);
  const partial = read();
  expect(partial.text).toContain("[S1] 🐈кот");
  expect(partial.text).not.toContain("луна");
  expect(partial.nextOffset).toBe(9);
  ctx.sources.visible = new Set();
  expect(read()).toEqual(first);
});

test("разные окна страницы не дублируют видимую часть и метят только продолжение", () => {
  const ctx = source();
  const prefix = "🌙".repeat(7786);
  const tail = "Цена 18742 ";
  const segments = [{ locator: "page:3", text: prefix + tail + "z".repeat(500) }];
  expect(attachmentWindow(segments, 0, 7791, ctx).nextOffset).toBe(7786);
  ctx.sources.visible = new Set(["S1"]);
  const repeat = attachmentWindow(segments, 0, 8000, ctx);
  expect(repeat.text.includes("🌙")).toBe(false);
  expect(repeat.text).toContain("↩S1");
  expect(repeat.text).toContain("[S2] Цена 18742");
  expect(repeat.nextOffset).toBe(7995);
  const rest = tail + "z".repeat(7995 - 7786 - tail.length);
  expect(ctx.sources.resolve("S2")).toMatchObject({
    locator: { kind: "page", page: 3, quote: rest },
    fragmentHash: createHash("sha256").update(rest).digest("hex"),
  });
  ctx.sources.visible = new Set(["S1", "S2"]);
  expect(attachmentWindow(segments, 7780, 30, ctx)).toEqual({ text: "↩S1↩S2", nextOffset: 7805 });
  ctx.sources.visible = new Set(["S2"]);
  expect(attachmentWindow(segments, 7780, 30, ctx)).toEqual({
    text: "[S3] 🌙🌙🌙🌙🌙🌙↩S2",
    nextOffset: 7805,
  });
});

test("продолжение диапазона Excel метит только новые ячейки", () => {
  const ctx = source();
  const cells = ["A1", "B1", "C1"].map((cell, i) => ({
    locator: `cell:${cell}:Лист`,
    text: String(i + 1),
  }));
  expect(attachmentWindow(cells, 0, 8, ctx)).toEqual({ text: "[S1] 1\n2", nextOffset: 3 });
  ctx.sources.visible = new Set(["S1"]);
  const repeat = attachmentWindow(cells, 0, 40, ctx);
  expect(repeat.text).toContain("[S2] 3");
  expect(ctx.sources.resolve("S2")?.locator).toEqual({ kind: "cell", sheet: "Лист", cell: "C1" });
});

test("повтор видимого окна на переходе S9 → S10 сохраняет исходное смещение", () => {
  const ctx = source();
  const pages = Array.from({ length: 9 }, (_, n) => ({
    locator: `page:${n + 1}`,
    text: n === 8 ? "Z".repeat(30) : String(n),
  }));
  const first = attachmentWindow(pages, 0, 72, ctx);
  expect(first.text).toContain("[S9] ");
  expect(first.nextOffset).toBe(27);
  ctx.sources.visible = new Set(ctx.sources.entries().map(([id]) => id));
  const again = attachmentWindow(pages, 0, 72, ctx);
  expect(again.text).toContain("↩S9");
  expect(again.nextOffset).toBe(first.nextOffset);
});
