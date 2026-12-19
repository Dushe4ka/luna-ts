import { expect, test } from "bun:test";
import type { Menu } from "electron";
import { setAppMenu } from "../src/main/window.ts";

function configure(platform: NodeJS.Platform, isPackaged = true) {
  const built = {} as Menu;
  const calls: (Menu | null)[] = [];
  const template: Parameters<typeof Menu.buildFromTemplate>[0] = [];
  setAppMenu(
    platform,
    { name: "Luna", isPackaged },
    {
      buildFromTemplate(items) {
        template.push(...items);
        return built;
      },
      setApplicationMenu(menu) {
        calls.push(menu);
      },
    },
  );
  return { built, calls, template };
}

test("Windows отключает стандартное меню приложения для всех окон", () => {
  for (const packaged of [true, false]) {
    const { calls, template } = configure("win32", packaged);
    expect(calls).toEqual([null]);
    expect(template).toHaveLength(0);
  }
});

test("macOS сохраняет меню приложения, системные роли и Вид в разработке", () => {
  for (const packaged of [true, false]) {
    const { calls, built, template } = configure("darwin", packaged);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(built);
    expect(template[0]?.label).toBe("Luna");
    expect(template[0]?.submenu).toContainEqual({ role: "quit", label: "Выйти" });
    expect(template.slice(1).map((item) => item.role)).toEqual(
      packaged ? ["editMenu", "windowMenu"] : ["editMenu", "viewMenu", "windowMenu"],
    );
  }
});

test("Linux оставляет системную настройку меню", () => {
  expect(configure("linux").calls).toEqual([]);
});
