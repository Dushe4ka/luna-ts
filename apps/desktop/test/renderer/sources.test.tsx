/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import type { Citation, Material, SourceLocator } from "@luna/protocol";
import { fireEvent, render } from "@testing-library/react";
import { CanvasSession } from "../../src/renderer/src/canvas/session.ts";
import { Markdown } from "../../src/renderer/src/components/Markdown.tsx";
import { SourceSummary } from "../../src/renderer/src/components/SourceLink.tsx";
import { QuickPanel } from "../../src/renderer/src/orb/QuickPanel.tsx";
import { projectData } from "../../src/renderer/src/preview/range.ts";
import TextPreview from "../../src/renderer/src/preview/text/TextPreview.tsx";
import { DEFAULT_ORB } from "../../src/shared/orb.ts";
import { withDom } from "./setup.ts";

withDom();

const locator = { kind: "lines", start: 142, end: 143 } as const;
const text = "📌 **Сбой** [S1] и [S2]. `[S1]` [Сайт](https://example.org)";
const start = text.indexOf("[S1]");
const citation: Citation = {
  sourceId: "opaque",
  marker: "S1",
  start,
  end: start + 4,
  displayName: "checkout.log",
  locator,
};

test("только подтверждённая позиция UTF-16 после стрима, Markdown сохраняется", () => {
  const open = mock(() => {});
  const props = { text, citations: [citation], onSource: open, onLink: () => {} };
  const ui = render(<Markdown {...props} streaming />);
  expect(ui.queryByRole("button")).toBeNull();
  ui.rerender(<Markdown {...props} />);
  expect(ui.getByRole("link").textContent).toBe("Сайт");
  expect(ui.container.querySelector("code")?.textContent).toBe("[S1]");
  expect(ui.getAllByRole("button")).toHaveLength(1);
  fireEvent.click(ui.getByRole("button", { name: /checkout.log.*142–143/ }));
  expect(open).toHaveBeenCalledWith(citation);
  ui.rerender(<Markdown {...props} text={`X${text}`} />);
  expect(ui.queryByRole("button")).toBeNull();
});

test("у группы цитат с разными целями каждая ссылка открывает свой источник", () => {
  const open = mock(() => {});
  const token = "[S1–S2]";
  const first = { ...citation, marker: "S1–S2", start: 0, end: token.length };
  const second = { ...first, sourceId: "second", displayName: "other.log" };
  const ui = render(
    <Markdown text={token} citations={[first, second]} onSource={open} onLink={() => {}} />,
  );
  fireEvent.click(ui.getByRole("button", { name: /other.log/ }));
  expect(open).toHaveBeenCalledWith(second);
  fireEvent.click(ui.getByRole("button", { name: /checkout.log/ }));
  expect(open).toHaveBeenCalledWith(first);
});

test("при цитате дополнительные файлы внутри одной сводки, страницы без текста не требуют продолжения", () => {
  const file = { sourceId: "extra", displayName: "Продажи.csv" };
  const open = mock(() => {});
  const item = {
    kind: "assistant" as const,
    id: "a",
    text,
    done: true,
    citations: [citation],
    viewedSources: [file],
  };
  const coverage = { checked: 3, skipped: 0, partial: true, reasons: ["Нет текстового слоя."] };
  const ui = render(<SourceSummary item={{ ...item, coverage }} open={open} draft={() => {}} />);
  expect(ui.container.querySelector("details:not([open]) .source-link")?.textContent).toBe(
    file.displayName,
  );
  expect(ui.container.textContent).not.toMatch(
    /Поиск не завершён|пропущено|Продолжить поиск|текстового слоя/,
  );
  expect(ui.container.textContent).toContain("распознавание");
  const summary = ui.container.querySelector("summary");
  if (!summary) throw Error("Нет сводки");
  fireEvent.click(summary);
  fireEvent.click(ui.getByRole("button", { name: file.displayName }));
  expect(open).toHaveBeenCalledWith(file);
  const partial = {
    ...coverage,
    cursor: "active",
    continuation: { expiresAt: Date.now() + 120000, reading: "Продажи.csv" },
  };
  ui.rerender(<SourceSummary item={{ ...item, coverage: partial }} open={open} draft={() => {}} />);
  expect(ui.getByRole("button", { name: "Продолжить чтение" })).toBeDefined();
  ui.rerender(
    <SourceSummary
      item={{
        ...item,
        coverage: { ...partial, continuation: { expiresAt: 1, reading: "Продажи.csv" } },
      }}
      open={open}
      draft={() => {}}
    />,
  );
  expect(ui.getByRole("button", { name: "Повторить поиск" })).toBeDefined();
  expect(ui.container.textContent).not.toContain("Продолжить чтение");
});

test("при нескольких поисках действующий курсор остаётся доступен", () => {
  const draft = mock((_text: string) => {});
  const item = { kind: "assistant" as const, id: "a", text: "Нашла", done: true };
  const coverage = {
    partial: true,
    checked: 3,
    skipped: 0,
    reasons: ["Курсор недействителен. Повторите поиск."],
  };
  const ui = render(
    <SourceSummary item={{ ...item, coverage: { ...coverage, cursor: "active" } }} draft={draft} />,
  );
  const summary = ui.container.querySelector("summary");
  if (!summary) throw Error("Нет статистики поиска");
  fireEvent.click(summary);
  fireEvent.click(ui.getByRole("button", { name: "Продолжить поиск" }));
  expect(draft.mock.calls[0]?.[0]).toContain("active");
  ui.rerender(<SourceSummary item={{ ...item, coverage }} draft={draft} />);
  expect(ui.getByRole("button", { name: "Повторить поиск" })).toBeDefined();
});

test("sourceInOrb", () => {
  const open = mock(() => {});
  const ui = render(
    <QuickPanel
      prefs={DEFAULT_ORB}
      status="done"
      view="input"
      text=""
      files={[]}
      answer={text}
      citations={[citation]}
      onSource={open}
      micAvailable={false}
      onText={() => {}}
      onAction={() => {}}
    />,
  );
  fireEvent.click(ui.getByRole("button", { name: /checkout.log.*142–143/ }));
  expect(open).toHaveBeenCalledWith(citation);
});

test("sameNameDifferentTab и secondCitationSameTab", async () => {
  const session = new CanvasSession("chat");
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const material = { id: "file", displayName: "a.log", sessionId: "chat" } as Material;
  session.preview({ kind: "material", material });
  await settle();
  const file = { kind: "project", path: "a.log" } as const;
  const target = { revision: "abc", raw: true, locator, sourceId: "S" };
  session.preview(file, target);
  await settle();
  session.preview(file, { ...target, locator: { ...locator, start: 143 } });
  await settle();
  expect(session.get().tabs.map((t) => t.key)).toEqual(["material:file", "project:a.log"]);
  expect(session.get().preview?.target?.locator).toEqual({ ...locator, start: 143 });
});

test("selectionAfterLoad — переход на страницу с диапазоном исходных строк", async () => {
  const blob = new Blob([Array.from({ length: 180 }, (_, i) => `Строка ${i + 1}`).join("\r\n")]);
  const ui = render(<TextPreview blob={blob} name="a.md" target={locator} onLink={() => {}} />);
  await ui.findByText("Строка 142");
  expect([...ui.container.querySelectorAll("[data-source-hit]")].map((n) => n.textContent)).toEqual(
    ["142Строка 142", "143Строка 143"],
  );
  expect(ui.container.querySelector(".tp-markdown")).toBeNull();
  ui.rerender(<TextPreview blob={blob} name="a.md" target={{ ...locator, start: 1, end: 1 }} />);
  await ui.findByText("Строка 1");
  expect(ui.container.querySelector("[data-source-hit]")?.textContent).toBe("1Строка 1");
});

test("CSV — логическая запись с заголовком и переносом в кавычках", async () => {
  const blob = new Blob(['x;y\r\n1;"a\nb"\r\n2;ёжик']);
  const target: SourceLocator = {
    kind: "record",
    row: 3,
    column: 2,
    reading: { header: true, encoding: "utf-8", separator: ";" },
  };
  const ui = render(<TextPreview blob={blob} name="a.csv" target={target} />);
  await ui.findByText("ёжик");
  expect(ui.container.querySelector("[data-source-hit]")?.textContent).toBe("ёжик");
});

test("смена ревизии до первого диапазона запрещает чтение", async () => {
  const readProjectRange = mock(async () => new Uint8Array([1]));
  const bridge = {
    readProjectRange,
    projectPreviewInfo: async () => ({ size: 1, version: "new" }),
  };
  await expect(
    projectData(bridge, "chat", "a.log", "text", new AbortController().signal, "old"),
  ).rejects.toThrow();
  expect(readProjectRange).not.toHaveBeenCalled();
});

test("замена файла при открытой другой цитате той же версии снимает старое выделение", async () => {
  const session = new CanvasSession("chat");
  const file = { kind: "project", path: "a.log" } as const;
  session.preview(file, { revision: "abc", raw: true, locator, sourceId: "first" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  session.dismissSource("other", file);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(session.get().preview).toBeNull();
});

test("вложение нельзя подменить между чтением диапазонов по ссылке", async () => {
  const { materialData, CHUNK } = await import("../../src/renderer/src/preview/range.ts");
  const material = {
    id: crypto.randomUUID(),
    sessionId: "s",
    kind: "input" as const,
    displayName: "file.txt",
    mediaType: "text/plain",
    byteSize: CHUNK + 1,
    createdAt: 0,
    status: "ready" as const,
  };
  const client = {
    materialPreview: async () => new Blob(),
    materialPreviewRange: async (_: unknown, offset: number, size: number) =>
      new Blob([new Uint8Array(size).fill(offset ? 1 : 0)]),
  };
  const hash = new Bun.CryptoHasher("sha256").update(new Uint8Array(CHUNK + 1)).digest("hex");
  await expect(
    materialData(client, material, "text", new AbortController().signal, hash),
  ).rejects.toThrow("изменилось");
});

test("обычное открытие Markdown сбрасывает цель, переключение вкладки её сохраняет", async () => {
  const session = new CanvasSession("chat");
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const file = { kind: "project", path: "note.md" } as const;
  session.preview(file, { revision: "abc", raw: true, locator, sourceId: "first" });
  await settle();
  const tab = session.get().preview;
  if (!tab) throw Error("Нет вкладки");
  session.close();
  await settle();
  session.switchTab(tab);
  await settle();
  expect(session.get().preview?.target?.locator).toEqual(locator);
  session.preview(file);
  await settle();
  const { preview, tabs } = session.get();
  if (!preview) throw Error("Вкладка не открылась");
  expect(preview.target).toBeUndefined();
  expect(tabs).toEqual([preview]);
});

test.each(["csv", "tsv"])(
  "%s — grep и старое вложение используют физические строки",
  async (ext) => {
    const sep = ext === "csv" ? ";" : "\t";
    const blob = new Blob([`x${sep}y\r\n1${sep}"a\nb"\r\n2${sep}99`]);
    const props = { blob, name: `a.${ext}` };
    const target = { kind: "lines", start: 3, end: 3 } as const;
    const ui = render(<TextPreview {...props} target={target} />);
    await ui.findByText(/99/);
    expect(ui.container.querySelector("[data-source-hit]")?.textContent).toBe('3b"');
    expect(ui.queryByLabelText("Разделитель")).toBeNull();
    ui.rerender(<TextPreview {...props} />);
    expect(await ui.findByRole("table")).toBeTruthy();
    expect(ui.container.querySelector("[data-source-hit]")).toBeNull();
    expect(ui.getByText("a b").textContent).toBe("a\nb");
  },
);

test("цитата заменяет локальную вкладку только по привязке File к ID вложения", async () => {
  const session = new CanvasSession("chat");
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const file = new File(["42"], "scan.png");
  const other = new File(["99"], "scan.png");
  session.preview({ kind: "local", file });
  await settle();
  session.preview({ kind: "local", file: other });
  await settle();
  const second = session.get().preview;
  if (!second) throw Error("Вторая вкладка не открылась");
  session.readings.bind(file, "scan");
  session.readings.bind(other, "other");
  const material = { id: "scan", displayName: file.name, sessionId: "chat" } as Material;
  session.preview(
    { kind: "material", material },
    {
      sourceId: "ocr",
      revision: "abc",
      raw: false,
      locator: { kind: "image" },
    },
  );
  await settle();
  const { tabs, preview } = session.get();
  if (!preview) throw Error("Вложение не открылось");
  expect(tabs).toEqual([preview, second]);
  expect(preview.key).toBe("material:scan");
  expect(preview.target?.sourceId).toBe("ocr");
});
