import { expect, mock, spyOn, test } from "bun:test";
import { getDocument } from "pdfjs-dist";
import { pdfRange } from "../../src/renderer/src/preview/pdf/pdfRange.ts";
import { CHUNK } from "../../src/renderer/src/preview/range.ts";

// Обе страницы описаны в начале, команды рисования второго листа — в середине.
// ASCII позволяет вычислить смещения xref без кодировщика.
function twoPages() {
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  function object(body: string) {
    offsets.push(pdf.length);
    pdf += `${offsets.length} 0 obj\n${body}\nendobj\n`;
  }
  object("<< /Type /Catalog /Pages 2 0 R >>");
  object("<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] /MediaBox [0 0 100 100] >>");
  for (const id of [5, 7]) {
    object(`<< /Type /Page /Parent 2 0 R /Resources <<>> /Contents ${id} 0 R >>`);
  }
  const padding = `<< /Length ${CHUNK} >>\nstream\n${" ".repeat(CHUNK)}\nendstream`;
  const stream = "<< /Length 4 >>\nstream\nq Q\nendstream";
  object(stream);
  object(padding);
  const second = pdf.length;
  object(stream);
  object(padding);
  const xref = pdf.length;
  pdf += "xref\n0 9\n0000000000 65535 f \n";
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return { blob: new Blob([pdf]), second };
}

test("PDF.js: первый лист не загружает второй и весь файл, переход дочитывает данные", async () => {
  const { blob, second } = twoPages();
  const reads: [number, number][] = [];
  const signals = new Set<AbortSignal>();
  const hasSecond = () => reads.some(([start, end]) => start <= second && second < end);
  const fail = mock();
  const input = pdfRange(
    {
      size: blob.size,
      async read(offset, length, signal) {
        signal.throwIfAborted();
        signals.add(signal);
        reads.push([offset, offset + length]);
        return blob.slice(offset, offset + length);
      },
    },
    fail,
  );
  const task = getDocument({ ...input, isEvalSupported: false, verbosity: 0 });
  try {
    const doc = await task.promise;
    expect(doc.numPages).toBe(2);
    const first = await doc.getPage(1);
    expect((await first.getOperatorList()).fnArray.length).toBeGreaterThan(0);
    first.cleanup();
    expect(hasSecond()).toBe(false);
    expect(reads.reduce((n, [a, b]) => n + b - a, 0)).toBeLessThan(blob.size / 2);
    const next = await doc.getPage(2);
    expect((await next.getOperatorList()).fnArray.length).toBeGreaterThan(0);
    expect(hasSecond()).toBe(true);
    expect(fail).not.toHaveBeenCalled();
  } finally {
    await task.destroy();
  }
  expect(signals.size).toBeGreaterThan(0);
  for (const signal of signals) expect(signal.aborted).toBe(true);
});

test("PDF: локальный Blob читается только срезами", async () => {
  const { blob } = twoPages();
  const whole = spyOn(blob, "arrayBuffer");
  const slices = spyOn(blob, "slice");
  const task = getDocument({ ...pdfRange(blob, mock()), isEvalSupported: false, verbosity: 0 });
  try {
    const doc = await task.promise;
    await (await doc.getPage(1)).getOperatorList();
    expect(whole).not.toHaveBeenCalled();
    expect(slices).toHaveBeenCalled();
    for (const [start = 0, end = blob.size] of slices.mock.calls) {
      expect(end - start).toBeLessThanOrEqual(CHUNK);
    }
  } finally {
    await task.destroy();
    whole.mockRestore();
    slices.mockRestore();
  }
});

test("PDF: общий запрос больше 1 МиБ разбивается и отдаётся одним ответом с верным смещением", async () => {
  const size = CHUNK + 19;
  const read = mock(
    async (offset: number, length: number) =>
      new Blob([new Uint8Array(length).fill(offset === 7 ? 11 : 22)]),
  );
  const reply = Promise.withResolvers<Uint8Array>();
  const { range } = pdfRange({ size, read }, () => reply.reject(new Error("Чтение PDF")));
  const deliver = mock((_: number, bytes: Uint8Array) => reply.resolve(bytes));
  range.addRangeListener(deliver);
  range.requestDataRange(7, size);
  const bytes = await reply.promise;
  expect(read.mock.calls.map(([start, length]) => [start, length])).toEqual([
    [7, CHUNK],
    [7 + CHUNK, 12],
  ]);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(deliver.mock.calls[0]?.[0]).toBe(7);
  expect(bytes.length).toBe(size - 7);
  expect(bytes[CHUNK - 1]).toBe(11);
  expect(bytes[CHUNK]).toBe(22);
});

test("PDF: отмена прерывает чтение, игнорирует запоздалый ответ и не запрашивает хвост", async () => {
  const pending = Promise.withResolvers<Blob>();
  const read = mock((_start: number, _length: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    return pending.promise;
  });
  const fail = mock();
  const receive = mock();
  const { range } = pdfRange({ size: CHUNK + 1, read }, fail);
  range.addRangeListener(receive);
  range.requestDataRange(0, CHUNK + 1);
  range.abort();
  expect(read.mock.calls[0]?.[2].aborted).toBe(true);
  pending.resolve(new Blob([new Uint8Array(CHUNK)]));
  range.requestDataRange(0, 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(read).toHaveBeenCalledTimes(1);
  expect(receive).not.toHaveBeenCalled();
  expect(fail).not.toHaveBeenCalled();
});

test("PDF: ошибка и неполный ответ закрывают параллельные запросы с одной ошибкой", async () => {
  for (const response of [
    async () => new Blob(["x"]),
    async () => {
      throw new Error("Недоступно");
    },
  ]) {
    const failed = Promise.withResolvers<void>();
    const fail = mock(() => failed.resolve());
    const receive = mock();
    const pending = Promise.withResolvers<Blob>();
    const read = mock((offset: number, _length: number, _signal: AbortSignal) =>
      offset ? pending.promise : response(),
    );
    const { range } = pdfRange({ size: 4, read }, fail);
    range.addRangeListener(receive);
    range.requestDataRange(2, 4);
    range.requestDataRange(0, 2);
    await failed.promise;
    expect(read.mock.calls[0]?.[2].aborted).toBe(true);
    pending.reject(new Error("Отменено"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fail).toHaveBeenCalledTimes(1);
    expect(receive).not.toHaveBeenCalled();
  }
});

test("PDF: некорректные размеры и диапазоны не доходят до источника", async () => {
  const read = mock(async () => new Blob());
  for (const size of [0, -1, 1.5, Infinity]) {
    expect(() => pdfRange({ size, read }, mock())).toThrow();
  }
  for (const [start, end] of [
    [-1, 1],
    [2, 2],
    [1, 4],
    [0.5, 1],
    [0, NaN],
  ] as const) {
    const failed = Promise.withResolvers<void>();
    const { range } = pdfRange({ size: 3, read }, failed.resolve);
    range.requestDataRange(start, end);
    await failed.promise;
  }
  expect(read).not.toHaveBeenCalled();
});

test("PDF.js: маленький повреждённый файл завершается ошибкой разбора без повторного чтения", async () => {
  const blob = new Blob(["broken"]);
  const read = mock(async () => blob);
  const fail = mock();
  const input = pdfRange({ size: blob.size, read }, fail);
  const task = getDocument({ ...input, isEvalSupported: false, verbosity: 0 });
  try {
    await expect(task.promise).rejects.toMatchObject({ name: "InvalidPDFException" });
    expect(read).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
  } finally {
    await task.destroy();
  }
});
