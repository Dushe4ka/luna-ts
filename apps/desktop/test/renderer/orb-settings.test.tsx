/** @jsxImportSource react */
import { beforeEach, expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { DEFAULT_APPEARANCE } from "../../src/renderer/src/state/appearance.ts";
import { Appearance } from "../../src/renderer/src/views/settings/Appearance.tsx";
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
  const ui = render(
    <Appearance
      theme={{ mode: "light", setMode: () => {} }}
      appearance={{ ...DEFAULT_APPEARANCE, reduceMotion }}
      setAppearance={() => {}}
    />,
  );
  fireEvent.click(ui.getByRole("button", { name: "Значок" }));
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
  fireEvent.click(button("Быстрая панель"));
  move("Ширина окна", 620);
  move("Высота поля ввода", 5);
  expect(button("Ввод").getAttribute("aria-pressed")).toBe("true");
  move("Высота окна", 640);
  expect(button("Ответ").getAttribute("aria-pressed")).toBe("true");
  expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false);
  expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(true);
  const sphere = button("Плавающая Луна");
  fireEvent.contextMenu(sphere);
  expect(button("Меню").getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(sphere);
  expect(button("Ввод").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Значок"));
  fireEvent.click(button("Ждёт вас"));
  expect(button("Ждёт вас").getAttribute("aria-pressed")).toBe("true");
  expect(commands).toEqual([]);
});

test("Вложение, ответ и выход из примера не вызывают команд окна", () => {
  const { ui, button } = setup();
  fireEvent.click(button("Быстрая панель"));
  fireEvent.click(button("Прикрепить файл"));
  fireEvent.click(ui.getByRole("button", { name: /^Вложения.*Заметки\.md/ }));
  const preview = button("Посмотреть Заметки.md");
  fireEvent.click(preview);
  const dialog = ui.getByRole("dialog", { name: "Заметки.md" });
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(ui.getByRole("textbox")).toBeTruthy();
  fireEvent.click(button("Закрыть просмотр"));
  expect(ui.queryByRole("dialog")).toBeNull();
  fireEvent.input(ui.getByRole("slider", { name: "Ширина окна" }), { target: { value: "340" } });
  expect(button("Посмотреть Заметки.md")).toBe(preview);
  fireEvent.click(button("Отправить"));
  expect(ui.getByText(/На встрече договорились/)).toBeTruthy();
  fireEvent.click(button("Копировать"));
  fireEvent.click(button("Меню"));
  fireEvent.click(button("Выйти из Луны"));
  expect(ui.getByText(/это действие отключено/)).toBeTruthy();
  expect(commands).toEqual([]);
});

test("Черновик значка и панели общий и сохраняется при просмотре фона", () => {
  const { button, move, slider, ui } = setup();
  move("Размер значка", 96);
  fireEvent.click(button("Быстрая панель"));
  move("Высота окна", 320);
  expect(button("Ответ").getAttribute("aria-pressed")).toBe("true");
  move("Высота поля ввода", 4);
  expect(ui.getByRole("textbox").getAttribute("rows")).toBe("4");
  expect(button("Ввод").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Окно и фон"));
  expect(ui.queryByRole("textbox")).toBeNull();
  fireEvent.click(button("Значок"));
  expect(slider("Размер значка").value).toBe("96");
  fireEvent.click(button("Быстрая панель"));
  expect(slider("Высота окна").value).toBe("320");
  fireEvent.click(button("Применить"));
  ui.unmount();
  const again = setup();
  expect(again.slider("Размер значка").value).toBe("96");
  fireEvent.click(again.button("Быстрая панель"));
  expect(again.slider("Высота поля ввода").value).toBe("4");
});
