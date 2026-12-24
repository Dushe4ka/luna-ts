/** @jsxImportSource react */
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import * as loader from "../../src/renderer/src/preview/pdf/loadPdf.ts";
import { rasterScale } from "../../src/renderer/src/preview/pdf/PdfPage.tsx";
import PdfPreview from "../../src/renderer/src/preview/pdf/PdfPreview.tsx";
import { withDom } from "./setup.ts";

withDom();

let restore: () => void;
beforeEach(() => {
  const size = Object.getOwnPropertyDescriptor(HTMLDivElement.prototype, "clientWidth");
  Object.defineProperty(HTMLDivElement.prototype, "clientWidth", {
    configurable: true,
    value: 480,
  });
  const canvas = spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    {} as CanvasRenderingContext2D,
  );
  const load = spyOn(loader, "loadPdf");
  restore = () => {
    load.mockRestore();
    canvas.mockRestore();
    if (size) Object.defineProperty(HTMLDivElement.prototype, "clientWidth", size);
    else Reflect.deleteProperty(HTMLDivElement.prototype, "clientWidth");
  };
});
afterEach(() => restore());

function fixture(paint = Promise.resolve()) {
  const cleanup = mock();
  const cancel = mock();
  const getPage = mock(async (number: number) => ({
    getViewport: ({ scale }: { scale: number }) => ({
      scale,
      width: 600 * scale,
      height: 800 * scale,
    }),
    render: () => ({ promise: paint, cancel }),
    streamTextContent: () => `Лист ${number}`,
    cleanup,
  }));
  class TextLayer {
    constructor(private options: { container: HTMLElement; textContentSource: string }) {}
    async render() {
      const span = document.createElement("span");
      span.textContent = this.options.textContentSource;
      this.options.container.append(span);
    }
    cancel() {}
  }
  const pdf = { doc: { numPages: 3, getPage }, TextLayer } as unknown as loader.LoadedPdf;
  const close = mock();
  spyOn(loader, "loadPdf").mockImplementation(async (_blob, signal) => {
    signal.addEventListener("abort", close);
    return pdf;
  });
  return { cleanup, cancel, close, getPage, pdf };
}

test("PDF: одна страница, переход по номеру, границы и масштаб по ширине", async () => {
  const { getPage, cleanup, close } = fixture();
  const ui = render(<PdfPreview name="Тест.pdf" blob={new Blob()} />);
  await ui.findByText("Лист 1");
  expect(getPage).toHaveBeenCalledTimes(1);
  expect(ui.getByRole("region", { name: "Тест.pdf" })).toBeTruthy();
  expect(ui.getByLabelText("Предыдущая страница").hasAttribute("disabled")).toBe(true);
  const canvas = ui.container.querySelector("canvas");
  expect(canvas?.style.width).toBe("480px");
  fireEvent.click(ui.getByLabelText("Увеличить"));
  await ui.findByText("Лист 1");
  expect(canvas?.style.width).toBe("600px");
  fireEvent.click(ui.getByTitle("По ширине"));
  await ui.findByText("Лист 1");
  expect(canvas?.style.width).toBe("480px");
  fireEvent.click(ui.getByLabelText("Следующая страница"));
  await ui.findByText("Лист 2");
  expect(canvas?.width).toBe(0);
  expect(cleanup).toHaveBeenCalled();
  expect(ui.queryByText("Лист 1")).toBeNull();
  const input = ui.getByLabelText("Номер страницы") as HTMLInputElement;
  input.focus();
  fireEvent.input(input, { target: { value: "4" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input.value).toBe("2");
  fireEvent.input(input, { target: { value: "3" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await ui.findByText("Лист 3");
  expect(ui.container.querySelectorAll("canvas")).toHaveLength(1);
  expect(ui.getByLabelText("Следующая страница").hasAttribute("disabled")).toBe(true);
  ui.unmount();
  expect(close).toHaveBeenCalledTimes(1);
});

test("PDF: цитата берётся только из текстового слоя текущей страницы", async () => {
  fixture();
  const quote = mock();
  const ui = render(<PdfPreview name="Тест.pdf" blob={new Blob()} onSelect={quote} />);
  const text = await ui.findByText("Лист 1");
  const selection = window.getSelection();
  try {
    selection?.selectAllChildren(ui.getByTitle("По ширине"));
    fireEvent.mouseUp(text);
    expect(quote).not.toHaveBeenCalled();
    selection?.selectAllChildren(text);
    fireEvent.mouseUp(text);
    expect(quote).toHaveBeenCalledWith("Лист 1");
  } finally {
    selection?.removeAllRanges();
  }
});

test("PDF: замена Blob с тем же именем отменяет отрисовку и игнорирует старый ответ", async () => {
  const deferred = Promise.withResolvers<void>();
  const { cancel, close, getPage } = fixture(deferred.promise);
  const ui = render(<PdfPreview name="Тест.pdf" blob={new Blob()} />);
  await ui.findByLabelText("Номер страницы");
  expect(getPage).toHaveBeenCalledTimes(1);
  spyOn(loader, "loadPdf").mockRejectedValueOnce({ name: "PasswordException" });
  ui.rerender(<PdfPreview name="Тест.pdf" blob={new Blob()} />);
  const message = await ui.findByRole("alert");
  expect(message.textContent).toContain("паролем");
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  await act(async () => deferred.resolve());
  expect(ui.queryByText("Лист 1")).toBeNull();
});

test("PDF: лимит площади и стороны растра не увеличивает плотность экрана", () => {
  expect(rasterScale(300, 600, 2)).toBe(2);
  expect(rasterScale(6000, 8000, 2)).toBe(0.5);
  expect(rasterScale(100, 16384, 1)).toBe(0.5);
});

test("PDF: Ctrl+A выделяет только страницу, а переход по номеру сохраняет фокус", async () => {
  fixture();
  const quote = mock();
  const ui = render(<PdfPreview name="Тест.pdf" blob={new Blob()} onSelect={quote} />);
  await ui.findByText("Лист 1");
  const input = ui.getByLabelText("Номер страницы");
  input.focus();
  fireEvent.input(input, { target: { value: "3" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await ui.findByText("Лист 3");
  expect(document.activeElement).toBe(input);
  const scroll = ui.getByLabelText("Страница 3 из 3");
  scroll.focus();
  try {
    fireEvent.keyDown(scroll, { key: "a", ctrlKey: true });
    fireEvent.keyUp(scroll, { key: "a", ctrlKey: true });
    expect(quote).toHaveBeenCalledWith("Лист 3");
  } finally {
    window.getSelection()?.removeAllRanges();
  }
});

test("PDF: ошибка worker закрывает документ и освобождает холст", async () => {
  const { pdf, close } = fixture();
  let fail = () => {};
  spyOn(loader, "loadPdf").mockImplementationOnce(async (_blob, signal, onFailure) => {
    signal.addEventListener("abort", close);
    fail = () => onFailure("worker");
    return pdf;
  });
  const ui = render(<PdfPreview name="Тест.pdf" blob={new Blob()} />);
  await ui.findByText("Лист 1");
  const canvas = ui.container.querySelector("canvas");
  act(() => fail());
  expect(ui.getByRole("alert").textContent).toContain("просмотр PDF");
  expect(close).toHaveBeenCalledTimes(1);
  expect(canvas?.width).toBe(0);
});

test("PDF: у двух вкладок с одним Blob независимые страница, масштаб и прокрутка", async () => {
  fixture();
  const blob = new Blob(["содержимое документа"]);
  const first = new Map<string, string | number | boolean>([["other", true]]);
  const second = new Map<string, string | number | boolean>();
  const tab = (memory: typeof first) => <PdfPreview name="Тест.pdf" blob={blob} memory={memory} />;
  const ui = render(tab(first));
  await ui.findByText("Лист 1");
  fireEvent.click(ui.getByLabelText("Следующая страница"));
  await ui.findByText("Лист 2");
  fireEvent.click(ui.getByLabelText("Увеличить"));
  await ui.findByText("Лист 2");
  const scroll = ui.getByLabelText("Страница 2 из 3");
  // PDF.js добавляет текст в DOM до завершения отрисовки. Позиция
  // восстанавливается в layout effect только после снятия aria-busy.
  await waitFor(() => expect(scroll.getAttribute("aria-busy")).toBe("false"));
  scroll.scrollTop = 123;
  scroll.scrollLeft = 32;
  fireEvent.scroll(scroll);
  expect(Object.fromEntries(first)).toEqual({
    other: true,
    "pdf.page": 2,
    "pdf.zoom": 125,
    "pdf.top": 123,
    "pdf.left": 32,
  });
  ui.rerender(tab(second));
  await ui.findByText("Лист 1");
  expect(ui.getByTitle("По ширине").textContent).toBe("100%");
  ui.rerender(tab(first));
  await ui.findByText("Лист 2");
  const restored = ui.getByLabelText("Страница 2 из 3");
  await waitFor(() => expect(restored.getAttribute("aria-busy")).toBe("false"));
  expect(restored.scrollTop).toBe(123);
  expect(restored.scrollLeft).toBe(32);
  expect(ui.getByTitle("По ширине").textContent).toBe("125%");
  fireEvent.click(ui.getByLabelText("Следующая страница"));
  await ui.findByText("Лист 3");
  expect(first.get("pdf.top")).toBe(0);
  expect(first.get("pdf.left")).toBe(0);
  expect(second.get("pdf.page")).toBe(1);
});

test("PDF: досрочное закрытие при восстановлении не обнуляет координаты", async () => {
  const paint = Promise.withResolvers<void>();
  fixture(paint.promise);
  const memory = new Map([
    ["pdf.page", 2],
    ["pdf.top", 240],
  ]);
  const ui = render(<PdfPreview name="Тест.pdf" blob={new Blob()} memory={memory} />);
  await ui.findByLabelText("Страница 2 из 3");
  ui.unmount();
  expect(memory.get("pdf.top")).toBe(240);
  await act(async () => paint.resolve());
});

test("PDF: пустая заглушка не перезапускает загрузку, замена range отменяет прежний документ", async () => {
  const { pdf } = fixture();
  const first = { size: 10, read: mock(async () => new Blob()) };
  const second = { ...first };
  const pending = Promise.withResolvers<loader.LoadedPdf>();
  const load = spyOn(loader, "loadPdf").mockReturnValueOnce(pending.promise);
  const tab = (range: typeof first) => (
    <PdfPreview name="Тест.pdf" blob={new Blob()} range={range} />
  );
  const ui = render(tab(first));
  expect(ui.getByRole("status").textContent).toContain("Открываю PDF");
  ui.rerender(tab(first));
  expect(load).toHaveBeenCalledTimes(1);
  expect(load.mock.calls[0]?.[0]).toBe(first);
  ui.rerender(tab(second));
  expect(load.mock.calls[0]?.[1].aborted).toBe(true);
  expect(load.mock.calls[1]?.[0]).toBe(second);
  await ui.findByText("Лист 1");
  await act(async () => {
    load.mock.calls[0]?.[2]("read");
    pending.resolve(pdf);
  });
  expect(ui.queryByRole("alert")).toBeNull();
  const canvas = ui.container.querySelector("canvas");
  act(() => load.mock.calls[1]?.[2]("read"));
  expect(ui.getByRole("alert").textContent).toContain("прочитать часть PDF");
  expect(load.mock.calls[1]?.[1].aborted).toBe(true);
  expect(canvas?.width).toBe(0);
});

test("источник PDF — после готовности слоя, только уникальная цитата", async () => {
  const { getPage } = fixture();
  const props = { name: "a.pdf", blob: new Blob() };
  const ui = render(<PdfPreview {...props} target={{ kind: "page", page: 3, quote: "Лист 3" }} />);
  await waitFor(() =>
    expect(ui.container.querySelector("[data-source-hit]")?.textContent).toBe("Лист 3"),
  );
  expect(getPage).toHaveBeenCalledTimes(1);
  ui.rerender(<PdfPreview {...props} target={{ kind: "page", page: 3, quote: "Нет" }} />);
  expect(ui.container.querySelector("[data-source-hit]")).toBeNull();
  expect(ui.getByText(/точно выделить/)).toBeTruthy();
});
