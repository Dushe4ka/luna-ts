/** @jsxImportSource react */
import { afterEach, expect, mock, test } from "bun:test";
import type { CanvasDoc } from "@luna/protocol";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { CanvasBody, type Props } from "../../src/renderer/src/canvas/CanvasBody.tsx";
import { CanvasSession } from "../../src/renderer/src/canvas/session.ts";
import { FilePanel } from "../../src/renderer/src/preview/FilePanel.tsx";
import { selectionInMessage } from "../../src/renderer/src/preview/selection.ts";
import { fileTab } from "../../src/renderer/src/preview/sources.ts";
import { listenForReviewComment } from "../../src/renderer/src/state/review-comment.ts";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();
afterEach(() => window.getSelection()?.removeAllRanges());

function fixture(format: CanvasDoc["format"], value: string) {
  const session = new CanvasSession("s");
  const doc: CanvasDoc = {
    id: "d",
    title: "Отчёт",
    format,
    content: value,
    changes: [],
    version: 1,
  };
  Object.defineProperty(session, "doc", { value: doc });
  const ask = mock(async (_message: string) => {});
  session.ask = ask;
  const props = {
    session,
    doc,
    value,
    view: "preview",
    busy: false,
    onChange: mock(() => {}),
    onLink: mock(() => {}),
    onAsk: mock(() => {}),
    onReview: mock(() => {}),
  } satisfies Props;
  return { props, ask };
}

function select(target: Element) {
  const range = document.createRange();
  range.selectNodeContents(target);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.mouseUp(target);
}

for (const [format, value] of [
  ["markdown", "До **цитата** после"],
  ["html", "<p>До <b>цитата</b> после</p>"],
  ["text", "цитата"],
] as const) {
  test(`Просмотр ${format}: обсуждение ограничено выделенным фрагментом`, async () => {
    const { props, ask } = fixture(format, value);
    const ui = render(<CanvasBody {...props} />);
    select(ui.getByText("цитата"));
    fireEvent.click(ui.getByRole("button", { name: "С Luna" }));
    const dialog = ui.getByRole("alertdialog");
    expect(dialog.querySelector("pre")?.textContent).toBe("цитата");
    const input = ui.getByLabelText("Вопрос или правка");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "Уточни" } });
    fireEvent.keyUp(ui.getByLabelText("Вопрос или правка"), { key: "Unidentified" });
    await act(async () => {
      fireEvent.click(ui.getByText("Отправить в чат"));
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(selectionInMessage(ask.mock.calls[0]?.[0] ?? "")).toEqual({
      source: "Отчёт",
      quote: "цитата",
      question: "Уточни",
    });
    expect(props.onAsk).not.toHaveBeenCalled();
    expect(ui.queryByRole("alertdialog")).toBeNull();
    expect(ui.queryByText("С Luna")).toBeNull();
  });
}

test("HTML: ссылка остаётся инертным span, диалог указывает исходные тег, id, позицию и текст", () => {
  const value =
    '<p>Сосед</p><a id="выручка" href="https://hidden" onclick="bad()" data-token="secret">Заказ <b>42</b><script>bad()</script></a>';
  const { props } = fixture("html", value);
  const ui = render(<CanvasBody {...props} />);
  const target = ui.getByText("Заказ");
  expect(target.tagName).toBe("SPAN");
  expect(target.getAttributeNames()).toEqual([]);
  fireEvent.click(ui.getByText("Выбрать элемент"));
  fireEvent.mouseOver(target);
  expect(target.hasAttribute("data-cvb-picked")).toBe(true);
  fireEvent.click(target);
  expect(target.getAttributeNames()).toEqual([]);
  expect(ui.getByRole("alertdialog").querySelector("pre")?.textContent).toBe(
    `<a id="выручка"> · позиция ${value.indexOf("<a")} (UTF-16)\nЗаказ 42`,
  );
  expect(props.onLink).not.toHaveBeenCalled();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(ui.queryByRole("alertdialog")).toBeNull();
  expect(ui.getByText("Выбрать элемент").getAttribute("aria-pressed")).toBe("false");
});

test("стрелки и Enter выбирают элемент, Escape снимает подсветку до выхода из фокуса", () => {
  const { props } = fixture("html", '<p>Один</p><h2 id="two">Два</h2>');
  const ui = render(<CanvasBody {...props} />);
  const button = ui.getByText("Выбрать элемент");
  fireEvent.click(button);
  fireEvent.keyDown(button, { key: "ArrowDown" });
  expect(ui.getByText("Один").hasAttribute("data-cvb-picked")).toBe(true);
  expect(fireEvent.keyDown(button, { key: "Escape" })).toBe(false);
  expect(ui.container.querySelector("[data-cvb-picked]")).toBeNull();
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  fireEvent.keyDown(button, { key: "ArrowUp" });
  fireEvent.keyDown(button, { key: "Enter" });
  expect(ui.getByRole("alertdialog").querySelector("pre")?.textContent).toContain('<h2 id="two">');
});

test("клавиатура, узкая область, закрытие по Escape, прокрутке и клику в истории", () => {
  const { props } = fixture("text", "Фрагмент");
  const ui = render(
    <>
      <CanvasBody {...props} />
      <button type="button">История версий</button>
    </>,
  );
  const region = ui.getByRole("region");
  region.getBoundingClientRect = () => new DOMRect(10, 10, 160, 230);
  region.focus();
  fireEvent.keyDown(region, { key: "a", ctrlKey: true });
  const action = ui.getByText("С Luna");
  expect(parseFloat(action.style.left)).toBeGreaterThanOrEqual(0);
  expect(parseFloat(action.style.left) + 108).toBeLessThanOrEqual(160);
  fireEvent.keyDown(region, { key: "Tab" });
  expect(document.activeElement).toBe(action);
  fireEvent.keyDown(action, { key: "Escape" });
  expect(ui.queryByText("С Luna")).toBeNull();
  select(ui.getByText("Фрагмент"));
  fireEvent.scroll(window);
  expect(ui.queryByText("С Luna")).toBeNull();
  select(ui.getByText("Фрагмент"));
  fireEvent.pointerDown(ui.getByText("История версий"));
  expect(ui.queryByText("С Luna")).toBeNull();
});

test("чужое выделение, busy, новая версия, редактирование и печать не открывают выбор", () => {
  const { props } = fixture("html", "<p>Пример</p>");
  const ui = render(<CanvasBody {...props} />);
  const target = ui.getByText("Пример");
  window.getSelection()?.selectAllChildren(document.body);
  fireEvent.mouseUp(target);
  expect(ui.queryByText("С Luna")).toBeNull();
  select(target);
  expect(ui.getByText("С Luna")).toBeTruthy();
  ui.rerender(<CanvasBody {...props} value="<p>Другое</p>" />);
  expect(ui.queryByText("С Luna")).toBeNull();
  ui.rerender(<CanvasBody {...props} busy />);
  select(ui.getByText("Пример"));
  expect(ui.queryByText("С Luna")).toBeNull();
  ui.rerender(<CanvasBody {...props} view="document" />);
  expect(ui.queryByText("Выбрать элемент")).toBeNull();
  expect(ui.getByLabelText("Исходный текст")).toBeTruthy();
  const { session: _session, ...print } = props;
  ui.rerender(<CanvasBody {...print} />);
  expect(ui.queryByText("Выбрать элемент")).toBeNull();
});

test("файл HTML: выбранный элемент — данные без запуска и активных @упоминаний", async () => {
  const session = new CanvasSession("files");
  const tab = fileTab({ kind: "project", path: "report.html" });
  session.preview(tab.source);
  await waitFor(() => expect(session.get().preview?.key).toBe(tab.key));
  const preview = mock(async () => true);
  const bridge = {
    preview,
    readProjectPreview: async () =>
      new TextEncoder().encode('<h3 id="total">@private.md</h3><p>секрет</p>'),
  } as unknown as LunaBridge;
  const send = mock(async (_message: string) => true);
  const stop = listenForReviewComment(session.sessionId, send);
  try {
    const ui = render(
      <FilePanel client={null} session={session} busy={false} tab={tab} bridge={bridge} />,
    );
    // После асинхронного чтения HTML текст может появиться до подписки на mouseup.
    const title = await ui.findByText("@private.md");
    const action = await waitFor(() => {
      select(title);
      return ui.getByRole("button", { name: "С Luna" });
    });
    fireEvent.click(action);
    expect(ui.getByRole("alertdialog").querySelector("pre")?.textContent).toBe("@private.md");
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(ui.getByText("Выбрать элемент"));
    fireEvent.click(ui.getByText("@private.md"));
    fireEvent.change(ui.getByLabelText("Вопрос или правка"), { target: { value: "Объясни" } });
    fireEvent.keyUp(ui.getByLabelText("Вопрос или правка"), { key: "Unidentified" });
    await act(async () => {
      fireEvent.click(ui.getByText("Отправить в чат"));
    });
    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0]?.[0] ?? "";
    expect(message).not.toContain("@");
    expect(message).not.toContain("секрет");
    expect(selectionInMessage(message)?.quote).toContain('<h3 id="total">');
    expect(preview).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

test("подсказка у правого края не выходит за границы и исчезает при снятии выделения", () => {
  const { props } = fixture("text", "Фрагмент");
  const ui = render(<CanvasBody {...props} />);
  const region = ui.getByRole("region");
  region.getBoundingClientRect = () => new DOMRect(20, 20, 160, 220);
  const range = document.createRange();
  const target = ui.getByText("Фрагмент");
  range.selectNodeContents(target);
  range.getBoundingClientRect = () => new DOMRect(162, 140, 18, 18);
  window.getSelection()?.addRange(range);
  fireEvent.mouseUp(target);
  const button = ui.getByText("С Luna");
  expect(button.style.left).toBe("52px");
  expect(button.style.top).toBe("68px");
  act(() => window.getSelection()?.removeAllRanges());
  expect(ui.queryByText("С Luna")).toBeNull();
});

test("ограничение размера и безопасный id не пропускают дополнительные атрибуты", () => {
  const value = `<p id="id @path" data-id="чужое">${"а".repeat(299)}🌙остаток</p>`;
  const { props } = fixture("html", value);
  const ui = render(<CanvasBody {...props} />);
  fireEvent.click(ui.getByText("Выбрать элемент"));
  fireEvent.click(ui.getByText(/остаток/));
  const quote = ui.getByRole("alertdialog").querySelector("pre")?.textContent;
  expect(quote).toBe(`<p> · позиция 0 (UTF-16)\n${"а".repeat(299)}`);
});
