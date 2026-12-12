/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { ExtensionChange, ExtensionList } from "@luna/protocol";
import { act, fireEvent, render, within } from "@testing-library/react";
import { Extensions } from "../../src/renderer/src/views/settings/Extensions.tsx";
import { withDom } from "./setup.ts";

withDom();

async function mount(offline = false, fail = false) {
  const calls: ExtensionChange[] = [];
  const list: ExtensionList = {
    offline,
    items: [
      {
        name: "docs",
        scope: "project",
        enabled: true,
        kind: "mcp",
        status: "error",
        shadowed: false,
      },
      { name: "docs", scope: "user", enabled: false, kind: "mcp", shadowed: true },
    ],
  };
  const client = {
    extensions: async () => list,
    changeExtension: async (id: string, input: ExtensionChange) => {
      expect(id).toBe("s");
      calls.push(input);
      if (fail) throw new Error("HTTP 400: offline_skill");
      return list;
    },
  } as unknown as LunaClient;
  const ui = render(
    <Extensions client={client} task={{ id: "s", workdir: "/project" }} onClose={() => {}} />,
  );
  await act(async () => {});
  function click(name: string) {
    fireEvent.click(ui.getByRole("button", { name }));
  }
  function enter(label: string, value: string) {
    const field = ui.getByLabelText(label);
    field.focus();
    fireEvent.change(field, { target: { value } });
    fireEvent.keyUp(field, { key: "Unidentified" });
  }
  async function confirm(name: string) {
    click("Проверить");
    const dialog = within(ui.getByRole("alertdialog"));
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name }));
    });
  }
  return { ui, click, enter, confirm, calls };
}

test("ошибка запуска, совпадение имён и переключение по источнику", async () => {
  const { ui, calls } = await mount();
  expect(ui.getByText(/Ошибка подключения/)).toBeTruthy();
  const user = ui.getByRole("switch", { name: /docs.*Перекрыт/ });
  await act(async () => {
    fireEvent.click(user);
  });
  expect(calls).toEqual([
    { action: "toggle", kind: "mcp", scope: "user", name: "docs", enabled: true },
  ]);
});

for (const [mode, label, value] of [
  ["command", "Команда с аргументами", "npx local --flag"],
  ["fastmcp", "Путь к скрипту", "/my folder/server.py"],
  ["url", "URL сервера", "http://localhost:1234/mcp"],
] as const) {
  test(`MCP ${mode}: проверка, Esc и подтверждение`, async () => {
    const { ui, click, enter, calls, confirm } = await mount(true);
    click("Подключить");
    expect(document.activeElement).toBe(ui.getByLabelText("Способ"));
    enter("Способ", mode);
    enter("Имя сервера", "test");
    enter(label, value);
    if (mode === "command") expect(ui.getByText(/пакет не скачан/)).toBeTruthy();
    click("Проверить");
    expect(ui.getByRole("alertdialog").textContent).toContain(value);
    expect(document.activeElement?.textContent).toBe("Отмена");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(ui.queryByRole("alertdialog")).toBeNull();
    expect(calls).toHaveLength(0);
    await confirm("Подключить");
    expect(calls).toEqual([{ action: "connect", scope: "project", name: "test", mode, value }]);
  });
}

test("относительная папка не превращается в репозиторий, сеть заблокирована офлайн", async () => {
  const { ui, click, enter, calls, confirm } = await mount(true);
  click("Подключить");
  enter("Способ", "network");
  enter("Источник скила", "owner/repo");
  expect(ui.getByRole("alert").textContent).toContain("без интернета");
  expect(ui.getByRole("button", { name: "Проверить" }).hasAttribute("disabled")).toBe(true);
  enter("Способ", "install");
  enter("Путь к папке", "owner/repo");
  await confirm("Установить");
  expect(calls).toEqual([{ action: "install", scope: "project", value: "./owner/repo" }]);
});

test("сетевой источник сохраняется как есть, offline_skill переведена", async () => {
  const { ui, click, enter, calls, confirm } = await mount(false, true);
  click("Подключить");
  enter("Способ", "network");
  enter("Где использовать", "user");
  enter("Источник скила", "owner/repo");
  await confirm("Установить");
  expect(calls).toEqual([{ action: "install", scope: "user", value: "owner/repo" }]);
  expect(ui.getByRole("alert").textContent).toContain("без интернета");
});

test("смена задачи убирает старый список и форму до ответа нового проекта", async () => {
  const { ui, click, enter } = await mount();
  click("Подключить");
  enter("Имя сервера", "old");
  const client = {
    extensions: async () => ({ offline: false, items: [] }),
  } as unknown as LunaClient;
  ui.rerender(
    <Extensions
      key="next"
      client={client}
      task={{ id: "next", workdir: "/next" }}
      onClose={() => {}}
    />,
  );
  expect(ui.queryByLabelText("Имя сервера")).toBeNull();
  expect(ui.queryAllByRole("switch")).toHaveLength(0);
  await act(async () => {});
  expect(ui.getByText("Пока нет скилов и MCP.")).toBeTruthy();
});
