/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import { fireEvent, render, waitFor } from "@testing-library/react";
import TextPreview from "../../src/renderer/src/preview/text/TextPreview.tsx";
import { withDom } from "./setup.ts";

withDom();

test("CSV сортируется в обе стороны, фильтруется и отправляет только выбранную строку", async () => {
  const select = mock((_quote: string) => {});
  const ui = render(
    <TextPreview
      blob={new Blob(["\ufeffГород;Сумма\nТула;11\nОрёл;2"])}
      name="A.CSV"
      onSelect={select}
    />,
  );
  const first = () => ui.container.querySelector("tbody tr td:nth-child(2)")?.textContent;
  fireEvent.click(await ui.findByText("Сумма"));
  await waitFor(() => expect(first()).toBe("Орёл"));
  fireEvent.click(ui.getByText("Сумма"));
  await waitFor(() => expect(first()).toBe("Тула"));
  fireEvent.input(ui.getByLabelText("Фильтр строк"), { target: { value: "орЁл" } });
  await ui.findByText("Строки · 1 из 2");
  expect(ui.queryByText("Тула")).toBeNull();
  fireEvent.click(ui.getByLabelText("Выбрать строку 3"));
  expect(select).not.toHaveBeenCalled();
  fireEvent.click(ui.getByText("Строка 3 в чат"));
  expect(select).toHaveBeenCalledWith("Орёл\t2");
  fireEvent.change(ui.getByLabelText("Разделитель"), { target: { value: "," } });
  await ui.findByText("Город;Сумма");
  expect(ui.queryByText("Строка 3 в чат")).toBeNull();
  fireEvent.click(ui.getByLabelText("Заголовок"));
  await ui.findByText("Столбец 1");
});

test("LOG отмечает ошибки, перелистывается и переключается на конец", async () => {
  const ui = render(
    <TextPreview
      name="импорт.log"
      blob={new Blob([`INFO старт\n${"загрузка\n".repeat(100)}ERROR сеть\nготово`])}
    />,
  );
  await ui.findByText("INFO старт");
  expect(ui.queryByText("готово")).toBeNull();
  fireEvent.click(ui.getByLabelText("Следующая страница"));
  expect((await ui.findByText("ERROR сеть")).parentElement?.dataset.error).toBe("true");
  fireEvent.click(ui.getByLabelText("Предыдущая страница"));
  await ui.findByText("INFO старт");
  fireEvent.click(ui.getByText("В конец"));
  await ui.findByText("готово");
  fireEvent.click(ui.getByText("Ошибки"));
  await ui.findByText("Строки · 1 из 103");
  expect(ui.queryByText("готово")).toBeNull();
  fireEvent.input(ui.getByLabelText("Поиск по строкам"), { target: { value: "ничего" } });
  await ui.findByText("Нет совпадений");
  expect(ui.queryByText("В чат")).toBeNull();
});

test("MD остаётся текстом без внешних ресурсов, цитата ограничена текущим файлом", async () => {
  const select = mock((_quote: string) => {});
  const ui = render(
    <TextPreview
      name="отчёт.md"
      blob={new Blob(['<img src="https://invalid.example/">\n# Сводка'])}
      onSelect={select}
    />,
  );
  const title = await ui.findByText("# Сводка");
  expect(ui.container.querySelector("img")).toBeNull();
  if (!title.firstChild) throw Error("Нет текста");
  const range = document.createRange();
  range.setStart(title.firstChild, 2);
  range.setEnd(title.firstChild, 8);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  fireEvent.mouseUp(title);
  fireEvent.click(ui.getByText("В чат"));
  expect(select).toHaveBeenCalledWith("Сводка");
  window.getSelection()?.removeAllRanges();
  ui.rerender(
    <TextPreview
      name="отчёт.md"
      blob={new Blob([`замена\n${"а".repeat(4001)}`])}
      onSelect={select}
    />,
  );
  await ui.findByText("замена");
  expect(ui.getByText("В чат").hasAttribute("disabled")).toBe(true);
  fireEvent.click(ui.getByLabelText("Выбрать строку 2"));
  expect(ui.getByText("До 4 000 символов").hasAttribute("disabled")).toBe(true);
  expect(select).toHaveBeenCalledTimes(1);
});

test("После ошибки двоичных данных доступна ручная смена кодировки", async () => {
  const ui = render(
    <TextPreview name="пример.txt" blob={new Blob([new Uint8Array([65, 0, 66, 0])])} />,
  );
  await ui.findByRole("alert");
  fireEvent.change(ui.getByLabelText("Кодировка"), { target: { value: "utf-16le" } });
  await ui.findByText("AB");
  expect(ui.queryByRole("alert")).toBeNull();
});

test("Карта вкладки восстанавливает страницу, фильтр, порядок и прокрутку с новым Blob без содержимого и цитаты", async () => {
  const memory = new Map<string, string | number | boolean>([["other", true]]);
  const select = mock((_quote: string) => {});
  const blob = () =>
    new Blob([
      `Имя|Число\n${Array.from({ length: 110 }, (_, i) => `Частные данные|${i}`).join("\n")}`,
    ]);
  const first = render(
    <TextPreview memory={memory} blob={blob()} name="test.csv" onSelect={select} />,
  );
  await first.findByText("Число");
  fireEvent.change(first.getByLabelText("Разделитель"), { target: { value: "|" } });
  await first.findByText("Число");
  fireEvent.click(first.getByText("Число"));
  fireEvent.input(first.getByLabelText("Фильтр строк"), { target: { value: "дан" } });
  await waitFor(() => expect(first.container.querySelector("mark")?.textContent).toBe("дан"));
  fireEvent.click(first.getByLabelText("Следующая страница"));
  await first.findByText("101–110 из 110");
  fireEvent.click(first.getByLabelText("Выбрать строку 108"));
  const body = first.container.querySelector(".tp-body");
  if (!body) throw Error("Нет области прокрутки");
  body.scrollTop = 75;
  body.scrollLeft = 23;
  fireEvent.scroll(body);
  first.unmount();
  expect([...memory.values()].join(" ")).not.toContain("Частные");
  expect(memory.get("other")).toBe(true);
  const second = render(
    <TextPreview memory={memory} blob={blob()} name="test.csv" onSelect={select} />,
  );
  await second.findByText("101–110 из 110");
  expect(second.getByText("Число").closest("th")?.getAttribute("aria-sort")).toBe("ascending");
  expect(second.container.querySelector("input")?.value).toBe("дан");
  expect(
    second.container.querySelector<HTMLSelectElement>('[aria-label="Разделитель"]')?.value,
  ).toBe("|");
  expect(memory.get("text.separator")).toBe("|");
  expect(second.container.querySelector(".tp-body")?.scrollTop).toBe(75);
  expect(second.container.querySelector(".tp-body")?.scrollLeft).toBe(23);
  expect(second.getByText("В чат").hasAttribute("disabled")).toBe(true);
});

test("LOG запоминает конец, ошибки и введённый перед сменой вкладки запрос, не меняет другую вкладку", async () => {
  const memory = new Map<string, string | number | boolean>();
  const blob = new Blob(["INFO начало\nFATAL сбой\nERROR сеть"]);
  const ui = render(<TextPreview memory={memory} blob={blob} name="test.log" />);
  await ui.findByText("INFO начало");
  fireEvent.click(ui.getByText("В конец"));
  await ui.findByText("ERROR сеть");
  fireEvent.click(ui.getByText("Ошибки"));
  await ui.findByText("Строки · 2 из 3");
  fireEvent.input(ui.getByLabelText("Поиск по строкам"), { target: { value: "сеть" } });
  ui.rerender(<TextPreview memory={new Map()} blob={blob} name="test.log" />);
  await ui.findByText("INFO начало");
  expect(ui.container.querySelector("input")?.value).toBe("");
  ui.rerender(<TextPreview memory={memory} blob={blob} name="test.log" />);
  await ui.findByText("Строки · 1 из 3");
  expect(ui.getByText("Ошибки").getAttribute("aria-pressed")).toBe("true");
  expect(ui.getByText("В начало")).toBeTruthy();
  expect(ui.container.querySelector("mark")?.textContent).toBe("сеть");
});

test("CSV передаёт только подтверждённые параметры, сбрасывает на авто и при ошибке", async () => {
  const onReading = mock((_value: unknown) => {});
  const ui = render(
    <TextPreview name="данные.csv" blob={new Blob(["a;b\n1;2"])} onReading={onReading} />,
  );
  await ui.findByText("b");
  expect(onReading).toHaveBeenLastCalledWith(null);
  fireEvent.change(ui.getByLabelText("Кодировка"), { target: { value: "utf-8" } });
  await ui.findByText("b");
  expect(onReading).toHaveBeenLastCalledWith({ encoding: "utf-8", separator: ";", header: true });
  fireEvent.change(ui.getByLabelText("Кодировка"), { target: { value: "auto" } });
  await ui.findByText("b");
  expect(onReading).toHaveBeenLastCalledWith(null);
  fireEvent.click(ui.getByLabelText("Заголовок"));
  await ui.findByText("Столбец 2");
  expect(onReading).toHaveBeenLastCalledWith({ encoding: "utf-8", separator: ";", header: false });
  fireEvent.change(ui.getByLabelText("Разделитель"), { target: { value: "|" } });
  await ui.findByText("a;b");
  expect(onReading).toHaveBeenLastCalledWith({ encoding: "utf-8", separator: "|", header: false });
  ui.rerender(
    <TextPreview
      name="данные.csv"
      blob={new Blob(["a\0b"])}
      onReading={onReading}
      memory={new Map([["text.separator", "|"]])}
    />,
  );
  await ui.findByRole("alert");
  expect(onReading).toHaveBeenLastCalledWith(null);
});

test("Range в worker: TSV без сортировки ищет по всему файлу, не передаёт функции", async () => {
  const blob = new Blob(["a\tb\n", "1\tзначение\n".repeat(110000), "2\tконец"]);
  const read = mock(async (offset: number, length: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    return blob.slice(offset, offset + length);
  });
  const onReading = mock((_value: unknown) => {});
  const ui = render(
    <TextPreview
      name="база.tsv"
      blob={new Blob()}
      range={{ size: blob.size, read }}
      memory={new Map([["text.separator", "\t"]])}
      onReading={onReading}
    />,
  );
  await ui.findByText(/велика для сортировки/, {}, { timeout: 3000 });
  expect(ui.getByText("a").closest("button")).toBeNull();
  expect(onReading).toHaveBeenLastCalledWith({ encoding: "utf-8", separator: "\t", header: true });
  expect(read).toHaveBeenCalledTimes(Math.ceil(blob.size / (1024 * 1024)));
  fireEvent.input(ui.getByLabelText("Фильтр строк"), { target: { value: "конец" } });
  await ui.findByText("Строки · 1 из 110001");
  expect(ui.getByText("110002")).toBeTruthy();
  expect(ui.container.querySelector("mark")?.textContent).toBe("конец");
});

test("Смена Range отменяет запрос и ошибка чтения не раскрывает данные источника", async () => {
  let signal: AbortSignal | undefined;
  const read = (_offset: number, _length: number, abort: AbortSignal) => {
    signal = abort;
    return new Promise<Blob>((_, reject) =>
      abort.addEventListener("abort", () => reject(Error("отмена"))),
    );
  };
  const blob = new Blob();
  const ui = render(<TextPreview name="a.txt" blob={blob} range={{ size: 15, read }} />);
  await waitFor(() => expect(signal?.aborted).toBe(false));
  const failure = async () => {
    throw Error("Закрытые данные");
  };
  ui.rerender(<TextPreview name="a.txt" blob={blob} range={{ size: 15, read: failure }} />);
  expect(signal?.aborted).toBe(true);
  expect((await ui.findByRole("alert")).textContent).not.toContain("Закрытые данные");
});

test("Локальный LOG читает Blob.slice в worker и не строит индекс заново при переходе в конец", async () => {
  const blob = new Blob(["INFO старт\n", `${"x".repeat(1023)}\n`.repeat(2200), "ERROR хвост"]);
  const slice = blob.slice.bind(blob);
  const offsets: number[] = [];
  blob.slice = (start = 0, end = blob.size) => {
    offsets.push(start);
    return slice(start, end);
  };
  const ui = render(<TextPreview name="app.log" blob={blob} />);
  await ui.findByText("INFO старт");
  expect(offsets).toHaveLength(3);
  fireEvent.click(ui.getByText("В конец"));
  await ui.findByText("ERROR хвост");
  expect(offsets.filter((x) => x === 0)).toHaveLength(1);
  fireEvent.click(ui.getByText("В начало"));
  await ui.findByText("INFO старт");
  expect(offsets.filter((x) => x === 0)).toHaveLength(1);
});

test("Ссылка на вторую строку LOG после длинной первой сохраняет подсветку и ограничивает DOM", async () => {
  const blob = new Blob(["x".repeat(262_145), "\nERROR оплата"]);
  const ui = render(
    <TextPreview blob={blob} name="checkout.log" target={{ kind: "lines", start: 2, end: 2 }} />,
  );
  await ui.findByText("ERROR оплата");
  expect(ui.container.querySelector("[data-source-hit]")?.textContent).toBe("2ERROR оплата");
  expect(ui.container.textContent.length).toBeLessThan(8192);
});

test("LOG открывает продолжение строки и находит значение после 4096 символов", async () => {
  const blob = new Blob(["x".repeat(4095), "🌙Цена 18742", "y".repeat(10000), "\nконец"]);
  const ui = render(
    <TextPreview name="a.log" blob={blob} target={{ kind: "lines", start: 1, end: 1 }} />,
  );
  const hit = () => ui.container.querySelector("[data-source-hit]")?.textContent ?? "";
  await waitFor(() => expect(hit().startsWith("1xxx")).toBe(true));
  fireEvent.click(ui.getByLabelText("Следующая страница"));
  await waitFor(() => expect(hit().includes("🌙Цена 18742")).toBe(true));
  fireEvent.click(ui.getByLabelText("Предыдущая страница"));
  await waitFor(() => expect(hit().startsWith("1xxx")).toBe(true));
  fireEvent.input(ui.getByLabelText("Поиск по строкам"), { target: { value: "🌙цена 18742" } });
  await waitFor(() => expect(ui.container.querySelector("mark")?.textContent).toBe("🌙Цена 18742"));
  expect(ui.container.textContent.length).toBeLessThan(8192);
});
