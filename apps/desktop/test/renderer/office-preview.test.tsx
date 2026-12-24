/** @jsxImportSource react */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, fireEvent, render } from "@testing-library/react";
import OfficePreview from "../../src/renderer/src/preview/office/OfficePreview.tsx";
import type { Block, Result } from "../../src/renderer/src/preview/office/parse.ts";
import { withDom } from "./setup.ts";

withDom();

let worker: TestWorker;
class TestWorker {
  postMessage = mock((_data: unknown) => {});
  terminate = mock(() => {});
  onmessage?: (event: { data: Result }) => void;
  constructor() {
    worker = this;
  }
  reply(data: Result) {
    act(() => this.onmessage?.({ data }));
  }
}
let original: PropertyDescriptor | undefined;
beforeEach(() => {
  original = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: TestWorker });
});
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "Worker", original);
  else Reflect.deleteProperty(globalThis, "Worker");
});

function title(value: string): Block {
  return { kind: "h1", runs: [{ value, bold: false, italic: false, underline: false }] };
}

test("смена Blob и закрытие завершают worker, старый ответ не перекрывает новый", () => {
  const blob = new Blob(["one"]);
  const ui = render(<OfficePreview blob={blob} name="1.docx" />);
  expect(worker.postMessage).toHaveBeenCalledWith({ blob, name: "1.docx" });
  const first = worker;
  ui.rerender(<OfficePreview blob={new Blob(["two"])} name="2.docx" />);
  expect(first.terminate).toHaveBeenCalledTimes(1);
  first.reply({ kind: "docx", blocks: [title("Прошлый документ")] });
  expect(ui.queryByRole("heading")).toBeNull();
  expect(ui.getByRole("status")).toBeTruthy();
  worker.reply({ kind: "error", message: "Файл повреждён." });
  expect(ui.getByRole("alert").textContent).toBe("Файл повреждён.");
  expect(worker.terminate).toHaveBeenCalledTimes(1);
  ui.rerender(<OfficePreview blob={blob} name="3.docx" />);
  ui.unmount();
  expect(worker.terminate).toHaveBeenCalledTimes(1);
});

test("DOCX отображает только текст, таблицу и выделение внутри документа", () => {
  const onSelect = mock((_quote: string) => {});
  const ui = render(<OfficePreview blob={new Blob()} name="Регламент.docx" onSelect={onSelect} />);
  const text = '<img src="file:///tmp/a">Привет';
  worker.reply({ kind: "docx", blocks: [title(text), { kind: "table", rows: [["Итого", "42"]] }] });
  const heading = ui.getByRole("heading");
  expect(heading.textContent).toBe(text);
  expect(ui.queryByRole("img")).toBeNull();
  expect(ui.getAllByRole("cell")).toHaveLength(2);
  const range = document.createRange();
  range.selectNodeContents(heading);
  window.getSelection()?.addRange(range);
  fireEvent.mouseUp(heading);
  expect(onSelect).toHaveBeenCalledWith(text);
  window.getSelection()?.removeAllRanges();
});

test("выбор листа, поиск, адрес строки в цитате и ограничение числа строк DOM", () => {
  const onSelect = mock((_quote: string) => {});
  const ui = render(<OfficePreview blob={new Blob()} name="Итоги.xlsx" onSelect={onSelect} />);
  worker.reply({
    kind: "xlsx",
    sheets: [
      {
        name: "План",
        columns: ["B"],
        rows: Array.from({ length: 301 }, (_, i) => ({
          number: i + 4,
          cells: { B: i === 300 ? "Карелия" : "Москва" },
        })),
      },
      { name: "Факт", columns: ["A"], rows: [{ number: 2, cells: { A: "Новгород" } }] },
    ],
  });
  expect(ui.queryByText("Карелия")).toBeNull();
  fireEvent.click(ui.getByRole("button", { name: "Следующие строки" }));
  expect(ui.getByText("Карелия")).toBeTruthy();
  fireEvent.input(ui.getByLabelText("Поиск в таблице"), { target: { value: "карел" } });
  expect(ui.queryByText("Москва")).toBeNull();
  fireEvent.click(ui.getByRole("button", { name: "Выбрать строку 304 для чата" }));
  expect(onSelect.mock.calls[0]?.[0]).toContain("План, строка 304");
  expect(onSelect.mock.calls[0]?.[0]).toContain("Карелия");
  fireEvent.change(ui.getByLabelText("Лист"), { target: { value: "1" } });
  expect(ui.getByText("Новгород")).toBeTruthy();
  expect(ui.queryByText("Карелия")).toBeNull();
});

test("PPTX переключает слайды и показывает состояние без текста", () => {
  const ui = render(<OfficePreview blob={new Blob()} name="Тема.pptx" />);
  worker.reply({ kind: "pptx", slides: [[title("Встреча")], []] });
  expect(ui.getByRole("heading").textContent).toBe("Встреча");
  fireEvent.click(ui.getByRole("button", { name: "Следующий слайд" }));
  expect(ui.queryByRole("heading")).toBeNull();
  expect(ui.getByRole("status").textContent).toContain("Нет текста");
  fireEvent.click(ui.getByRole("button", { name: "Предыдущий слайд" }));
  expect(ui.getByRole("heading").textContent).toBe("Встреча");
});

test("карта вкладки восстанавливает лист, фильтр, страницу и обе оси без данных книги", () => {
  const memory = new Map<string, string | number | boolean>();
  const blob = new Blob();
  const result: Result = {
    kind: "xlsx",
    sheets: [
      { name: "Первый", columns: [], rows: [] },
      {
        name: "Отчёт",
        columns: ["C"],
        rows: Array.from({ length: 301 }, (_, i) => ({
          number: i + 1,
          cells: { C: `Строка документа ${i}` },
        })),
      },
    ],
  };
  function open() {
    const ui = render(<OfficePreview name="Книга.xlsx" blob={blob} memory={memory} />);
    worker.reply(result);
    return ui;
  }
  const first = open();
  fireEvent.change(first.getByLabelText("Лист"), { target: { value: "1" } });
  fireEvent.input(first.getByLabelText("Поиск в таблице"), { target: { value: "стр" } });
  fireEvent.click(first.getByRole("button", { name: "Следующие строки" }));
  const scroller = first.getByRole("table").parentElement as HTMLElement;
  scroller.scrollTop = 28;
  scroller.scrollLeft = 19;
  fireEvent.scroll(scroller);
  first.unmount();
  const restored = open();
  expect(restored.getByDisplayValue("стр")).toBeTruthy();
  expect(restored.getByRole("table", { name: "Отчёт" }).parentElement?.scrollTop).toBe(28);
  expect(restored.getByRole("table").parentElement?.scrollLeft).toBe(19);
  expect(restored.getByText("Строка документа 300")).toBeTruthy();
  expect(restored.queryByText("Строка документа 0")).toBeNull();
  expect(Array.from(memory.values()).filter((value) => typeof value === "string")).toEqual(["стр"]);
});

test("номер слайда и позиция документа переживают закрытие представления", () => {
  for (const kind of ["docx", "pptx"] as const) {
    const memory = new Map<string, string | number | boolean>();
    const result: Result =
      kind === "docx"
        ? { kind, blocks: [title("Документ")] }
        : { kind, slides: [[], [title("Документ")]] };
    function open() {
      const ui = render(<OfficePreview name={`Тест.${kind}`} blob={new Blob()} memory={memory} />);
      worker.reply(result);
      return ui;
    }
    const first = open();
    if (kind === "pptx") fireEvent.click(first.getByLabelText("Следующий слайд"));
    const scroller = first.getByRole("article").parentElement as HTMLElement;
    scroller.scrollTop = 90;
    fireEvent.scroll(scroller);
    first.unmount();
    const second = open();
    expect(second.getByRole("heading").textContent).toBe("Документ");
    expect(second.getByRole("article").parentElement?.scrollTop).toBe(90);
    second.unmount();
  }
});

test("XLSX цитирует только заполненные ячейки показанной группы в порядке столбцов", () => {
  const onSelect = mock((_quote: string) => {});
  const ui = render(<OfficePreview blob={new Blob()} name="Широкая.xlsx" onSelect={onSelect} />);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  const columns = [
    ...alphabet,
    ...alphabet.map((c) => `A${c}`),
    ...alphabet.slice(0, 13).map((c) => `B${c}`),
  ];
  worker.reply({
    kind: "xlsx",
    sheets: [
      {
        name: "План",
        columns,
        rows: [
          { number: 2, cells: { BM: "последняя", BL: "граница", A: "первая" } },
          { number: 3, cells: { BM: "только справа" } },
        ],
      },
    ],
  });
  const select = () =>
    fireEvent.click(ui.getByRole("button", { name: "Выбрать строку 2 для чата" }));
  expect(ui.queryByText("последняя")).toBeNull();
  select();
  expect(onSelect.mock.calls[0]?.[0]).toBe("План, строка 2\nA\u00a0первая\tBL\u00a0граница");
  expect(ui.queryByRole("button", { name: "Выбрать строку 3 для чата" })).toBeNull();
  fireEvent.click(ui.getByLabelText("Следующие столбцы"));
  expect(ui.getByText("последняя")).toBeTruthy();
  select();
  expect(onSelect.mock.calls[1]?.[0]).toBe("План, строка 2\nBM\u00a0последняя");
  fireEvent.click(ui.getByLabelText("Выбрать строку 3 для чата"));
  expect(onSelect.mock.calls[2]?.[0]).toBe("План, строка 3\nBM\u00a0только справа");
});

test("источник XLSX — последняя цель до загрузки и переход на том же листе", () => {
  const blob = new Blob();
  const props = { name: "Продажи.xlsx", blob };
  const target = { kind: "cell", sheet: "Итог !", cell: "D6" } as const;
  const ui = render(<OfficePreview {...props} target={target} />);
  ui.rerender(<OfficePreview {...props} target={{ ...target, cell: "D701", endCell: "D702" }} />);
  worker.reply({
    kind: "xlsx",
    sheets: [
      { name: "Другое", columns: [], rows: [] },
      {
        name: target.sheet,
        columns: ["A", "D"],
        rows: Array.from({ length: 702 }, (_, i) => ({
          number: i + 1,
          cells: { D: `сумма ${i + 1}` },
        })),
      },
    ],
  });
  const hits = () =>
    [...ui.container.querySelectorAll("[data-source-hit]")].map((n) => n.textContent);
  expect(hits()).toEqual(["сумма 701", "сумма 702"]);
  ui.rerender(<OfficePreview {...props} target={target} />);
  expect(hits()).toEqual(["сумма 6"]);
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
});

test("источник DOCX — абзац после пустого и строка таблицы", () => {
  const props = { name: "a.docx", blob: new Blob() };
  const ui = render(<OfficePreview {...props} target={{ kind: "paragraph", paragraph: 2 }} />);
  worker.reply({
    kind: "docx",
    blocks: [
      { ...title("Тема"), number: 2 },
      { kind: "table", number: 1, rows: [["Итого"], ["42"]] },
    ],
  });
  expect(ui.container.querySelector("[data-source-hit]")?.textContent).toBe("Тема");
  ui.rerender(<OfficePreview {...props} target={{ kind: "table", table: 1, row: 2 }} />);
  expect(ui.container.querySelector("[data-source-hit]")?.textContent).toBe("42");
});

test("источник PPTX — пустой слайд сохраняет номер", () => {
  const ui = render(
    <OfficePreview name="a.pptx" blob={new Blob()} target={{ kind: "slide", slide: 2 }} />,
  );
  worker.reply({ kind: "pptx", slides: [[], [title("Продажи")]] });
  expect(ui.container.querySelector("[data-source-hit]")?.textContent).toBe("Продажи");
});
