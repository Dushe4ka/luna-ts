import { expect, test } from "bun:test";
import {
  Citation,
  MaterialReading,
  Message,
  SourceLocator,
  SourceRef,
  SourceResolution,
} from "@luna/protocol";
import { SourceLedger } from "../../core/src/sources.ts";

const project: SourceRef = {
  sessionId: "chat",
  turnId: "turn",
  origin: { kind: "project", path: "отчёты/Продажи.xlsx" },
  displayName: "Продажи.xlsx",
  revision: "v1",
  locator: { kind: "cell", sheet: "Сводка !", cell: "D6", endCell: "D7" },
  fragmentHash: "hash1",
};

test("sameNameDifferentOrigin", () => {
  const ledger = new SourceLedger();
  const material: SourceRef = {
    ...project,
    origin: { kind: "material", id: "e913d635-d051-4269-8dbd-e36c6d9514bc" },
  };
  expect(ledger.issue(project)).toBe("S1");
  expect(ledger.issue(material)).toBe("S2");
  expect(ledger.resolve("S1")).toEqual(project);
  expect(ledger.resolve("S2")).toEqual(material);
});

test("invalidLocator", () => {
  for (const locator of [
    { kind: "page", page: 0 },
    { kind: "page", page: 1, quote: "x".repeat(1000) },
    { kind: "paragraph", paragraph: -1 },
    { kind: "table", table: 1, row: 0 },
    { kind: "cell", sheet: "a", cell: "A0" },
    { kind: "cell", sheet: "a", cell: "D7", endCell: "D6" },
    { kind: "cell", sheet: "a", cell: "AA1", endCell: "Z2" },
    { kind: "record", row: 1, column: 1 },
    { kind: "slide", slide: 0.5 },
    { kind: "lines", start: 2, end: 1 },
    { kind: "image", page: 0 },
  ])
    expect(SourceLocator.safeParse(locator).success).toBe(false);
});

test("legacyMessage", () => {
  const old: Message = { v: 1, role: "assistant", content: [{ type: "text", text: "Итог [S1]" }] };
  expect(Message.parse(old)).toEqual(old);
});

test("citationAndResolution", () => {
  const { origin, revision, locator, displayName } = project;
  const citation = { sourceId: "saved-1", marker: "S1", start: 0, end: 4, displayName, locator };
  expect(Citation.parse(citation)).toEqual(citation);
  expect(Citation.safeParse({ ...citation, end: 0 }).success).toBe(false);
  for (const status of ["current", "changed"] as const) {
    const result = { status, origin, revision, locator };
    expect(SourceResolution.parse(result)).toEqual(result);
  }
  for (const status of ["missing", "denied"] as const) {
    expect(SourceResolution.parse({ status })).toEqual({ status });
    expect(SourceResolution.safeParse({ status, origin }).success).toBe(false);
  }
});

test("ledger выдаёт одну метку на адрес и версию независимо от порядка полей", () => {
  const ledger = new SourceLedger();
  expect(ledger.issue(project)).toBe("S1");
  expect(
    ledger.issue({
      ...project,
      locator: { endCell: "D7", cell: "D6", sheet: "Сводка !", kind: "cell" },
    }),
  ).toBe("S1");
  expect(
    ledger.issue({ ...project, origin: { kind: "project", path: "отчёты\\Продажи.xlsx" } }),
  ).toBe("S1");
  const next = { ...project, revision: "v2" };
  expect(ledger.issue(next)).toBe("S2");
  const another: SourceRef = {
    ...project,
    locator: { kind: "cell", sheet: "Сводка !", cell: "D8" },
  };
  expect(ledger.issue(another)).toBe("S3");
  expect(ledger.entries()).toEqual([
    ["S1", project],
    ["S2", next],
    ["S3", another],
  ]);
});

test("метки не переходят между ходами и сессиями", () => {
  const ledger = new SourceLedger();
  ledger.issue(project);
  expect(() => ledger.issue({ ...project, turnId: "other" })).toThrow();
  expect(() => ledger.issue({ ...project, sessionId: "other" })).toThrow();
  expect(ledger.resolve("S2")).toBeUndefined();
  expect(ledger.resolve("[S1]")).toBeUndefined();
  expect(new SourceLedger().resolve("S1")).toBeUndefined();
});

test("выданную метку нельзя переназначить изменением объекта", () => {
  const ledger = new SourceLedger();
  const ref = structuredClone(project);
  ledger.issue(ref);
  if (ref.origin.kind === "project") ref.origin.path = "other.xlsx";
  const saved = ledger.resolve("S1");
  if (saved?.locator.kind === "cell") saved.locator.sheet = "Другой";
  for (const [, entry] of ledger.entries()) entry.origin = { kind: "project", path: "other.xlsx" };
  expect(ledger.resolve("S1")).toEqual(project);
});

test("coverage хранит полноту и продолжение поиска только для текущего хода", () => {
  const ledger = new SourceLedger();
  expect(ledger.coverage).toBeUndefined();
  ledger.coverage = {
    checked: 2,
    skipped: 1,
    partial: true,
    reasons: ["Не удалось прочитать"],
    cursor: "next",
  };
  ledger.issue(project);
  expect(ledger.coverage.cursor).toBe("next");
  expect(new SourceLedger().coverage).toBeUndefined();
  ledger.coverage = { checked: 5, skipped: 1, partial: false, reasons: [] };
  expect(ledger.coverage.cursor).toBeUndefined();
});

test("адреса всех форматов сохраняются вместе с настройками чтения", () => {
  const reading = MaterialReading.parse({
    encoding: "windows-1251",
    separator: ";",
    header: false,
  });
  const locators: SourceLocator[] = [
    { kind: "page", page: 5, quote: "Выручка за март 🌙" },
    { kind: "page", page: 2 },
    { kind: "paragraph", paragraph: 7 },
    { kind: "table", table: 2, row: 2 },
    { kind: "cell", sheet: "Лист !", cell: "Z9", endCell: "AA10" },
    { kind: "cell", sheet: "Лист", cell: "XFD1048576" },
    { kind: "record", row: 2, column: 1, reading },
    { kind: "slide", slide: 4 },
    { kind: "lines", start: 142, end: 142 },
    { kind: "image" },
    { kind: "image", page: 4 },
  ];
  for (const locator of locators) {
    const ref = { ...project, locator, ocr: locator.kind === "image" };
    expect(SourceRef.parse(ref)).toEqual(ref);
  }
});

test("привязка не допускает абсолютного пути или выхода из проекта", () => {
  for (const path of [
    "/etc/a",
    " ~/a",
    "~/a",
    " ../a",
    "C:\\folder\\a",
    "\\\\server\\share\\a",
    "..\\a",
    "a/../b",
    "a\0b",
  ]) {
    expect(SourceRef.safeParse({ ...project, origin: { kind: "project", path } }).success).toBe(
      false,
    );
  }
  expect(SourceRef.safeParse({ ...project, displayName: "/home/user/a.xlsx" }).success).toBe(false);
  expect(
    SourceRef.safeParse({ ...project, origin: { kind: "material", id: "../a" } }).success,
  ).toBe(false);
});

test("метка хода не служит ключом сохранённой привязки", () => {
  const { displayName, locator } = project;
  const citation = { sourceId: "S1", marker: "S1", start: 2, end: 6, displayName, locator };
  expect(Citation.safeParse(citation).success).toBe(false);
});
