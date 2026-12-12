/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { CommandPalette } from "../../src/renderer/src/components/CommandPalette.tsx";
import { withDom } from "./setup.ts";

withDom();

function setup() {
  const calls: string[] = [];
  const commands = ["Новая задача", "Открыть проект", "Открыть настройки"].map((label) => ({
    label,
    run: () => {
      calls.push(label);
    },
  }));
  function view(disabled = false) {
    return (
      <>
        <button type="button">Чат</button>
        <CommandPalette commands={commands} disabled={disabled} />
      </>
    );
  }
  const ui = render(view());
  const chat = ui.getByText("Чат");
  chat.focus();
  return { ...ui, chat, calls, view };
}

test("⌘K, поиск и циклическая навигация сохраняют фокус в поиске до Enter", () => {
  const ui = setup();
  fireEvent.keyDown(document, { key: "k", metaKey: true });
  const input = ui.getByRole("combobox");
  expect(document.activeElement === input).toBe(true);
  fireEvent.input(input, { target: { value: " ОТКРЫТЬ " } });
  expect(ui.getAllByRole("option")).toHaveLength(2);
  for (const key of ["ArrowUp", "ArrowDown", "ArrowDown"]) fireEvent.keyDown(input, { key });
  const selected = ui.getByRole("option", { selected: true });
  expect(selected.textContent).toBe("Открыть настройки");
  expect(input.getAttribute("aria-activedescendant")).toBe(selected.id);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ui.calls).toEqual(["Открыть настройки"]);
  expect(ui.queryByRole("dialog")).toBeNull();
  expect(document.activeElement === ui.chat).toBe(true);
});

test("Ctrl+K в русской раскладке, пустой поиск, Escape и повторное открытие", () => {
  const ui = setup();
  const open = () => fireEvent.keyDown(document, { key: "л", code: "KeyK", ctrlKey: true });
  open();
  const input = ui.getByRole("combobox");
  fireEvent.input(input, { target: { value: "xyz" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(ui.getByRole("status").textContent).toBe("Команды не найдены");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(document.activeElement === ui.chat).toBe(true);
  open();
  fireEvent.click(ui.getByText("Новая задача"));
  expect(ui.calls).toEqual(["Новая задача"]);
});

test("не перехватывает сочетание при disabled или другом диалоге", () => {
  const ui = setup();
  const open = () => fireEvent.keyDown(document, { key: "k", ctrlKey: true });
  ui.rerender(ui.view(true));
  expect(open()).toBe(true);
  ui.rerender(ui.view());
  ui.chat.setAttribute("role", "dialog");
  expect(open()).toBe(true);
  ui.chat.removeAttribute("role");
  open();
  expect(ui.getByRole("combobox")).toBeTruthy();
  ui.rerender(ui.view(true));
  expect(ui.queryByRole("dialog")).toBeNull();
  expect(ui.calls).toEqual([]);
});

test("команда может передать фокус следующему диалогу", () => {
  const ui = render(
    <>
      <button type="button">Чат</button>
      <CommandPalette
        disabled={false}
        commands={[{ label: "Открыть", run: () => ui.getByText("Далее").focus() }]}
      />
      <button type="button">Далее</button>
    </>,
  );
  ui.getByText("Чат").focus();
  fireEvent.keyDown(document, { key: "k", ctrlKey: true });
  fireEvent.keyDown(ui.getByRole("combobox"), { key: "Enter" });
  expect(document.activeElement === ui.getByText("Далее")).toBe(true);
});
