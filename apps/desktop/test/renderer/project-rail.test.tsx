/** @jsxImportSource react */
import { afterEach, expect, test } from "bun:test";
import { fireEvent, render } from "@testing-library/react";
import { ProjectRail } from "../../src/renderer/src/components/ProjectRail.tsx";
import { DEFAULT_APPEARANCE } from "../../src/renderer/src/state/appearance.ts";
import { useTheme } from "../../src/renderer/src/state/theme.ts";
import { Appearance } from "../../src/renderer/src/views/settings/Appearance.tsx";
import { withDom } from "./setup.ts";

withDom();

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
});

const props = { items: [], selected: null, onSelect() {}, onAdd() {} };

function Settings() {
  return (
    <Appearance
      theme={useTheme()}
      appearance={{ ...DEFAULT_APPEARANCE, background: false }}
      setAppearance={() => {}}
    />
  );
}

test("панель и настройки меняют одну тему, выбор сохраняется после повторного открытия", () => {
  window.localStorage.setItem("luna.theme", "light");
  const ui = render(
    <>
      <Settings />
      <ProjectRail {...props} />
    </>,
  );
  const toggle = (checked: boolean) => ui.getByRole("switch", { name: "Тёмная тема", checked });
  const dark = toggle(false);
  expect(dark.title).toBe("Включить тёмную тему");
  expect(ui.queryByRole("button", { name: /Свернуть/ })).toBeNull();
  fireEvent.click(dark);
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(window.localStorage.getItem("luna.theme")).toBe("dark");
  expect(ui.getByRole("radio", { name: "Ночь", checked: true })).toBeTruthy();
  expect(toggle(true)).toBe(dark);
  expect(dark.title).toBe("Включить светлую тему");
  fireEvent.click(ui.getByRole("radio", { name: "Рассвет" }));
  expect(toggle(false)).toBe(dark);
  fireEvent.click(ui.getByRole("radio", { name: "Система" }));
  const target = window.matchMedia("(prefers-color-scheme: dark)").matches ? "light" : "dark";
  fireEvent.click(dark);
  expect(window.localStorage.getItem("luna.theme")).toBe(target);
  ui.unmount();
  delete document.documentElement.dataset.theme;
  render(<ProjectRail {...props} />);
  expect(document.documentElement.getAttribute("data-theme")).toBe(target);
});

test("сворачивание, тема и настройки срабатывают независимо", () => {
  const calls: string[] = [];
  window.localStorage.setItem("luna.theme", "dark");
  const ui = render(
    <ProjectRail
      {...props}
      onCollapse={() => calls.push("collapse")}
      onSettings={() => calls.push("settings")}
    />,
  );
  const collapse = ui.getByRole("button", { name: "Свернуть в мини-Луну" });
  expect(collapse.title).toBe("Свернуть в мини-Луну");
  expect(collapse.querySelector('svg[aria-hidden="true"] rect')).not.toBeNull();
  fireEvent.click(collapse);
  expect(window.localStorage.getItem("luna.theme")).toBe("dark");
  fireEvent.click(ui.getByRole("switch", { name: "Тёмная тема", checked: true }));
  expect(window.localStorage.getItem("luna.theme")).toBe("light");
  fireEvent.click(ui.getByRole("button", { name: "Настройки" }));
  expect(calls).toEqual(["collapse", "settings"]);
});
