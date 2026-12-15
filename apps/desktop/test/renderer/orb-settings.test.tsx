/** @jsxImportSource react */
import { beforeEach, expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { OrbSettings } from "../../src/renderer/src/orb/OrbSettings.tsx";
import { DEFAULT_ORB, type OrbCommand } from "../../src/shared/orb.ts";
import { withDom, withLunaMock } from "./setup.ts";

withDom();
withLunaMock();
const commands: OrbCommand[] = [];
beforeEach(() => {
  commands.length = 0;
  window.localStorage.clear();
  Object.defineProperty(window, "luna", {
    configurable: true,
    value: { orbCommand: (command: OrbCommand) => commands.push(command) },
  });
});

function setup(reduceMotion = false) {
  const ui = render(<OrbSettings reduceMotion={reduceMotion} />);
  const button = (name: string) => ui.getByRole("button", { name });
  const slider = (name: string) => ui.getByRole("slider", { name }) as HTMLInputElement;
  const move = (name: string, value: number) =>
    fireEvent.input(slider(name), { target: { value: String(value) } });
  return { ui, button, slider, move };
}

test("Включение сразу, оформление в черновике, сброс не активирует Луну", () => {
  const { ui, button, move, slider } = setup();
  const enable = ui.getByRole("switch", { name: /Показывать плавающую Луну/ });
  expect(ui.queryByText("Свернуть в Луну")).toBeNull();
  move("Размер значка", 112);
  fireEvent.click(button("Затмение"));
  fireEvent.click(enable);
  fireEvent.click(button("Свернуть в Луну"));
  expect(commands).toEqual([{ type: "collapse" }]);
  fireEvent.click(button("Отменить"));
  expect(slider("Размер значка").value).toBe(String(DEFAULT_ORB.size));
  expect(button("Сияние").getAttribute("aria-pressed")).toBe("true");
  move("Размер значка", 44);
  fireEvent.click(button("Жемчуг"));
  fireEvent.click(button("Применить"));
  fireEvent.click(enable);
  fireEvent.click(button("Сбросить вид"));
  expect(slider("Размер значка").value).toBe(String(DEFAULT_ORB.size));
  expect(ui.queryByText("Свернуть в Луну")).toBeNull();
  ui.unmount();
  const restored = setup();
  expect(restored.slider("Размер значка").value).toBe("44");
  expect(restored.button("Жемчуг").getAttribute("aria-pressed")).toBe("true");
  expect(restored.ui.queryByText("Свернуть в Луну")).toBeNull();
});

test("Предпросмотр открывается при изменении размеров, Esc перехватывается один раз", () => {
  const { button, move, slider } = setup(true);
  expect(slider("Интенсивность").disabled).toBe(true);
  move("Ширина окна", 620);
  move("Высота поля ввода", 5);
  expect(button("Ввод").getAttribute("aria-pressed")).toBe("true");
  move("Высота окна", 640);
  expect(button("Ответ").getAttribute("aria-pressed")).toBe("true");
  expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false);
  expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(true);
  const sphere = button("Плавающая Луна");
  fireEvent.contextMenu(sphere);
  expect(button("Показать меню").getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(sphere);
  expect(button("Ввод").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Ждёт вас"));
  expect(button("Ждёт вас").getAttribute("aria-pressed")).toBe("true");
  expect(commands).toEqual([]);
});

test("Вложение, ответ и выход из примера не вызывают команд окна", () => {
  const { ui, button } = setup();
  fireEvent.click(button("Показать панель"));
  fireEvent.click(button("Прикрепить файл"));
  expect(ui.getByText("Заметки.md")).toBeTruthy();
  fireEvent.click(button("Отправить"));
  expect(ui.getByText(/На встрече договорились/)).toBeTruthy();
  fireEvent.click(button("Копировать"));
  fireEvent.click(button("Показать меню"));
  fireEvent.click(button("Выйти из Луны"));
  expect(ui.getByText(/это действие отключено/)).toBeTruthy();
  expect(commands).toEqual([]);
});
