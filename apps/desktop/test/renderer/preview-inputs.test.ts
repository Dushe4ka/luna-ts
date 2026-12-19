import { expect, test } from "bun:test";
import type { Material } from "@luna/protocol";
import { FILE_ACCEPT } from "../../src/renderer/src/components/useAttachmentDraft.ts";
import { CHUNK, materialData, projectData } from "../../src/renderer/src/preview/range.ts";
import { TableReadings, tableLabel } from "../../src/renderer/src/preview/readings.ts";
import { format, previewAccept } from "../../src/renderer/src/preview/sources.ts";
import { documentPath } from "../../src/shared/documents.ts";

const signal = new AbortController().signal;
function client() {
  const requests: number[][] = [];
  return {
    requests,
    materialPreview: async () => {
      throw Error("Запрошен целый файл");
    },
    materialPreviewRange: async (_m: Material, offset: number, length: number) => {
      requests.push([offset, length]);
      return new Blob([new Uint8Array(length)]);
    },
  };
}

test("Просмотр и вложения распознают оба расширения Markdown без учёта регистра", () => {
  for (const ext of [".md", ".markdown"]) {
    expect(previewAccept.split(",")).toContain(ext);
    expect(FILE_ACCEPT.split(",")).toContain(ext);
    expect(documentPath(`docs/Текст${ext.toUpperCase()}`, true)).toBeTruthy();
    expect(format(`Текст${ext.toUpperCase()}`)).toBe("text");
  }
});

test("Таблица, PDF и журнал из хранилища запрашивают только нужный диапазон", async () => {
  for (const kind of ["table", "pdf", "text"] as const) {
    const c = client();
    const { range, blob } = await materialData(
      c,
      { byteSize: 15 * CHUNK } as Material,
      kind,
      signal,
    );
    expect(blob.size).toBe(0);
    expect(c.requests).toEqual([]);
    if (!range) throw Error("Нет источника");
    expect((await range.read(14 * CHUNK, CHUNK, signal)).size).toBe(CHUNK);
    for (const [start, size] of [
      [-1, 1],
      [0, 0],
      [0, CHUNK + 1],
      [15 * CHUNK, 1],
      [0.5, 1],
    ] as const)
      await expect(range.read(start, size, signal)).rejects.toThrow();
    await expect(range.read(1, 1, AbortSignal.abort())).rejects.toThrow();
    expect(c.requests).toEqual([[14 * CHUNK, CHUNK]]);
  }
});

test("Архивы собираются по частям, недопустимый HTML отклоняется до чтения", async () => {
  const c = client();
  const { blob } = await materialData(c, { byteSize: CHUNK + 50 } as Material, "office", signal);
  expect(blob.size).toBe(CHUNK + 50);
  await expect(
    materialData(c, { byteSize: 4 * CHUNK + 1 } as Material, "html", signal),
  ).rejects.toThrow();
  await expect(
    materialData(c, { byteSize: 25 * CHUNK + 1 } as Material, "text", signal),
  ).rejects.toThrow();
  expect(c.requests).toEqual([
    [0, CHUNK],
    [CHUNK, 50],
  ]);
});

test("Изменённый файл и отменённое чтение проекта не дают склеить разные версии", async () => {
  const calls: string[] = [];
  const cancel = new AbortController();
  const data = await projectData(
    {
      projectPreviewInfo: async () => ({ size: 2 * CHUNK, version: "v1" }),
      readProjectRange: async (id, path, version, offset, length) => {
        calls.push([id, path, version, offset, length].join("/"));
        if (offset === 0) return null;
        cancel.abort();
        return new Uint8Array(length);
      },
    },
    "A",
    "лист.tsv",
    "table",
    signal,
  );
  if (!data?.range) throw Error("Нет чтения по частям");
  await expect(data.range.read(0, 12, signal)).rejects.toThrow(/изменился/);
  await expect(data.range.read(14, 10, cancel.signal)).rejects.toThrow();
  expect(calls).toEqual(["A/лист.tsv/v1/0/12", "A/лист.tsv/v1/14/10"]);
});

test("Кодировка остаётся с вложением при загрузке и не переходит к одноимённой таблице", () => {
  const a = new TableReadings();
  const b = new TableReadings();
  const first = { kind: "local" as const, file: new File(["a|b"], "Данные.csv") };
  const second = { kind: "local" as const, file: new File(["a;b"], "Данные.csv") };
  const settings = { encoding: "windows-1251", separator: "|", header: false } as const;
  const done = a.begin(first);
  a.set(first, settings);
  a.bind(first.file, "first");
  a.bind(second.file, "second");
  expect(a.pendingFor(["second"])).toBe(false);
  expect(a.pendingFor(["first", "second"])).toBe(true);
  done();
  expect(a.pendingFor(["first"])).toBe(false);
  expect(a.forTurn(["second"])).toBeUndefined();
  expect(a.forTurn(["first", "second"])).toEqual({ first: settings });
  expect(b.get(first)).toBeUndefined();
  expect(b.forTurn(["first"])).toBeUndefined();
  const material = { kind: "material" as const, material: { id: "first" } as Material };
  expect(a.get(material)).toEqual(settings);
  a.set(material, null);
  expect(a.forTurn(["first"])).toBeUndefined();
  a.set(second, settings);
  expect(a.forTurn(["second"])).toEqual({ second: settings });
  expect(tableLabel("Данные.csv", settings)).toContain("без заголовка");
});
