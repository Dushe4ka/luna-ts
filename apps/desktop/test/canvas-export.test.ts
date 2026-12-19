import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SaveDialogOptions } from "electron";
import { createCanvasExporter } from "../src/main/canvas-export.ts";
import { type MainBridge, registerIpc } from "../src/main/ipc.ts";
import { type CanvasExportRequest, IPC } from "../src/shared/bridge.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-canvas-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const request: CanvasExportRequest = {
  title: "План",
  content: "<script>throw 1</script>\r\nПривет 🌙",
  format: "markdown",
};
const snapshot = crypto.randomUUID();
const pdf: CanvasExportRequest = { ...request, format: "pdf", snapshot };
const bytes = Buffer.from("%PDF-1.7\n");
const trusted = () => true;
function source() {
  const senderFrame = {};
  return {
    senderFrame,
    sender: {
      mainFrame: senderFrame,
      isDestroyed: () => false,
      executeJavaScript: mock(async (_code: string): Promise<string | undefined> => snapshot),
      printToPDF: mock(async () => bytes),
    },
  };
}

test("канал экспорта отклоняет чужое окно до обращения к Electron", () => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  registerIpc(
    { handle: (channel, fn) => handlers.set(channel, fn) },
    {} as MainBridge,
    () => false,
  );
  expect(() => handlers.get(IPC.exportCanvas)?.(source(), request)).toThrow("недоверенный");
});

test("не открывает диалог для вложенного кадра, лишних полей и неверных данных", async () => {
  const choose = mock(async () => ({ canceled: true, filePath: "" }));
  const run = createCanvasExporter(choose);
  const event = source();
  for (const input of [
    null,
    [],
    { ...request, path: join(dir, "x.md") },
    { ...request, format: "__proto__" },
    { ...request, format: "js" },
    { ...request, format: "pdf" },
    { ...pdf, snapshot: undefined },
    { ...pdf, snapshot: "" },
    { ...pdf, snapshot: "11111111-1111-1111-1111-111111111111" },
    { ...pdf, snapshot: `${snapshot}x` },
    { ...pdf, path: join(dir, "other.pdf") },
    { ...request, content: 1 },
    { ...request, content: "a\0b" },
    { ...request, content: "\ud800" },
    { ...request, content: "x".repeat(256 * 1024 + 1) },
    { ...request, title: "я".repeat(201) },
  ]) {
    expect(await run(event, input, trusted)).toBe(false);
  }
  expect(await run({ ...event, senderFrame: {} }, request, trusted)).toBe(false);
  expect(await run(event, request, () => false)).toBe(false);
  expect(choose).not.toHaveBeenCalled();
});

for (const [format, ext] of [
  ["markdown", "md"],
  ["code", "txt"],
  ["text", "txt"],
  ["html", "html"],
  ["pdf", "pdf"],
] as const) {
  test(`${format} → .${ext}, только по выбранному пути`, async () => {
    const event = source();
    const filePath = join(dir, `Копия.${ext}`);
    writeFileSync(filePath, "старое содержимое");
    const choose = mock(async (_sender: unknown, _options: SaveDialogOptions) => ({
      canceled: false,
      filePath,
    }));
    const run = createCanvasExporter(choose);
    const input = format === "pdf" ? pdf : { ...request, format };
    expect(await run(event, input, trusted)).toBe(true);
    expect(choose).toHaveBeenCalledWith(
      event.sender,
      expect.objectContaining({
        defaultPath: `План.${ext}`,
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      }),
    );
    expect(readdirSync(dir)).toEqual([`Копия.${ext}`]);
    if (format === "pdf") {
      const probe = 'document.querySelector(".canvas-print")?.dataset.snapshot';
      expect(event.sender.executeJavaScript.mock.calls).toEqual([[probe], [probe]]);
      expect(event.sender.printToPDF).toHaveBeenCalledWith({
        pageSize: "A4",
        preferCSSPageSize: true,
      });
      expect(readFileSync(filePath)).toEqual(bytes);
    } else {
      expect(event.sender.executeJavaScript).not.toHaveBeenCalled();
      expect(event.sender.printToPDF).not.toHaveBeenCalled();
      expect(readFileSync(filePath, "utf8")).toBe(request.content);
    }
  });
}

test("подсказка имени без путей, скрытых расширений, имён устройств и управляющих символов", async () => {
  const names: (string | undefined)[] = [];
  const run = createCanvasExporter(async (_, options) => {
    names.push(options.defaultPath);
    return { canceled: true, filePath: "" };
  });
  for (const title of ["../../a\\NUL.md", "...", "план\u202e.exe", "报".repeat(200)]) {
    await run(source(), { ...request, title }, trusted);
  }
  expect(names).toEqual(["_NUL.md", "Холст.md", "план exe.md", `${"报".repeat(60)}.md`]);
});

test("отмена, относительный путь или подмена расширения не запускают печать", async () => {
  const event = source();
  for (const filePath of [
    "bad.pdf",
    join(dir, "bad.pdf.exe"),
    join(dir, "hidden"),
    join(dir, ".скрытый.pdf"),
    join(dir, "x:stream.pdf"),
    join(dir, "COM1.pdf"),
    join(dir, "отмена.pdf"),
  ]) {
    const run = createCanvasExporter(async () => ({
      canceled: filePath.endsWith("отмена.pdf"),
      filePath,
    }));
    expect(await run(event, pdf, trusted)).toBe(false);
  }
  expect(event.sender.executeJavaScript).not.toHaveBeenCalled();
  expect(event.sender.printToPDF).not.toHaveBeenCalled();
  expect(readdirSync(dir)).toEqual([]);
});

test("не перезаписывает цель симлинка", async () => {
  const target = join(dir, "other");
  const filePath = join(dir, "result.md");
  writeFileSync(target, "оригинал");
  symlinkSync(target, filePath);
  const run = createCanvasExporter(async () => ({ canceled: false, filePath }));
  expect(await run(source(), request, trusted)).toBe(false);
  expect(readFileSync(target, "utf8")).toBe("оригинал");
});

test("смена кадра в диалоге или потеря доверия при печати прекращают экспорт", async () => {
  const event = source();
  const result = { canceled: false, filePath: join(dir, "x.pdf") };
  const run = createCanvasExporter(async () => {
    event.sender.mainFrame = {};
    return result;
  });
  expect(await run(event, pdf, trusted)).toBe(false);
  expect(event.sender.printToPDF).not.toHaveBeenCalled();
  let active = true;
  const next = source();
  next.sender.printToPDF.mockImplementation(async () => {
    active = false;
    return bytes;
  });
  expect(await createCanvasExporter(async () => result)(next, pdf, () => active)).toBe(false);
  expect(next.sender.printToPDF).toHaveBeenCalledTimes(1);
  expect(readdirSync(dir)).toEqual([]);
});

test("повторный вызов блокируется до завершения, ошибка печати не портит файл", async () => {
  const event = source();
  const filePath = join(dir, "x.pdf");
  writeFileSync(filePath, "старый файл");
  const choose = mock(async () => ({ canceled: false, filePath }));
  const run = createCanvasExporter(choose);
  event.sender.printToPDF.mockRejectedValueOnce(new Error(filePath));
  const first = run(event, pdf, trusted);
  expect(await run(event, pdf, trusted)).toBe(false);
  expect(await first).toBe(false);
  expect(choose).toHaveBeenCalledTimes(1);
  expect(readFileSync(filePath, "utf8")).toBe("старый файл");
  expect(await run(event, pdf, trusted)).toBe(true);
});

test("пустой и слишком большой PDF не сохраняются", async () => {
  const event = source();
  const filePath = join(dir, "x.pdf");
  const run = createCanvasExporter(async () => ({ canceled: false, filePath }));
  for (const size of [0, 32 * 1024 * 1024 + 1]) {
    event.sender.printToPDF.mockResolvedValueOnce(Buffer.alloc(size));
    expect(await run(event, pdf, trusted)).toBe(false);
  }
  expect(readdirSync(dir)).toEqual([]);
});

test("нет портала или в диалоге сменился снимок — печать не начинается", async () => {
  const filePath = join(dir, "x.pdf");
  const event = source();
  const run = createCanvasExporter(async () => ({ canceled: false, filePath }));
  for (const id of [undefined, crypto.randomUUID()]) {
    event.sender.executeJavaScript.mockResolvedValueOnce(id);
    expect(await run(event, pdf, trusted)).toBe(false);
  }
  expect(event.sender.printToPDF).not.toHaveBeenCalled();
  expect(readdirSync(dir)).toEqual([]);
});

test("после печати снимок пропал или изменился — исходный файл остаётся целым", async () => {
  const filePath = join(dir, "x.pdf");
  writeFileSync(filePath, "исходный файл");
  const run = createCanvasExporter(async () => ({ canceled: false, filePath }));
  for (const id of [undefined, crypto.randomUUID()]) {
    const event = source();
    event.sender.printToPDF.mockImplementation(async () => {
      event.sender.executeJavaScript.mockResolvedValueOnce(id);
      return bytes;
    });
    expect(await run(event, pdf, trusted)).toBe(false);
    expect(event.sender.printToPDF).toHaveBeenCalledTimes(1);
    expect(readFileSync(filePath, "utf8")).toBe("исходный файл");
  }
});

test("ошибка чтения снимка или смена кадра при проверке отменяет PDF", async () => {
  const filePath = join(dir, "x.pdf");
  const event = source();
  const run = createCanvasExporter(async () => ({ canceled: false, filePath }));
  event.sender.executeJavaScript.mockRejectedValueOnce(new Error("портал недоступен"));
  expect(await run(event, pdf, trusted)).toBe(false);
  event.sender.executeJavaScript.mockImplementation(async () => {
    event.sender.mainFrame = {};
    return snapshot;
  });
  expect(await run(event, pdf, trusted)).toBe(false);
  expect(event.sender.printToPDF).not.toHaveBeenCalled();
  expect(readdirSync(dir)).toEqual([]);
});
