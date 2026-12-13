/** @jsxImportSource react */
import { expect, test } from "bun:test";
import type { ExtensionChange, ExtensionItem } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import { ExtensionForm } from "../../src/renderer/src/views/settings/ExtensionForm.tsx";
import { withDom } from "./setup.ts";

withDom();

type Props = Parameters<typeof ExtensionForm>[0];
function mount(source: Props["source"], options: Partial<Props> = {}) {
  const calls: ExtensionChange[] = [];
  const noop = () => {};
  const ui = render(
    <ExtensionForm
      source={source}
      workdir="/my site"
      offline={false}
      busy={false}
      items={[]}
      onBack={noop}
      onCancel={noop}
      onAsk={noop}
      onSave={async (input) => {
        calls.push(input);
      }}
      {...options}
    />,
  );
  const click = (name: string) => fireEvent.click(ui.getByRole("button", { name }));
  function fill(name: string, value: string) {
    const field = ui.getByLabelText(name);
    field.focus();
    fireEvent.change(field, { target: { value } });
    fireEvent.keyUp(field, { key: "Unidentified" });
  }
  const review = () => click("Проверить настройки");
  async function save(label = "Подключить сервер") {
    review();
    expect(calls).toHaveLength(0);
    await act(async () => {
      click(label);
    });
    expect(calls).toHaveLength(1);
    return calls[0];
  }
  return { ui, calls, click, fill, review, save };
}
test("GitHub — HTTPS, ссылка на переменную для полного заголовка", async () => {
  const { ui, save } = mount("github");
  expect(ui.getByText(/Bearer <токен>/)).toBeTruthy();
  expect(ui.getByText(/\$\{GITHUB_MCP_AUTHORIZATION\}/)).toBeTruthy();
  expect(await save()).toEqual({
    action: "connect",
    scope: "project",
    name: "github",
    mode: "url",
    value: "https://api.githubcopilot.com/mcp/",
    refs: { Authorization: "GITHUB_MCP_AUTHORIZATION" },
  });
});
test("Файлы — порядок аргументов и путь с пробелами после изменения", async () => {
  const { review, click, fill, save } = mount("files");
  review();
  click("Изменить");
  click("Добавить аргумент");
  fill("Аргумент 4", "/another dir");
  expect(await save()).toEqual({
    action: "connect",
    scope: "project",
    mode: "command",
    name: "filesystem",
    value: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/my site", "/another dir"],
  });
});
const item: ExtensionItem = {
  name: "docs",
  scope: "user",
  kind: "mcp",
  enabled: true,
  shadowed: false,
  revision: "a".repeat(64),
};
test("Замена — фиксированные имя и область, полная замена, пустой argv", async () => {
  const { ui, save, fill } = mount("cmd", { items: [item], replace: item });
  expect((ui.getByLabelText("Имя сервера") as HTMLInputElement).readOnly).toBe(true);
  expect(ui.getAllByRole("radio").every((el) => el.hasAttribute("disabled"))).toBe(true);
  fill("Программа", "/my bin/run");
  expect(await save("Сохранить")).toEqual({
    action: "connect",
    scope: "user",
    name: "docs",
    mode: "command",
    value: "/my bin/run",
    args: [],
    replaceRevision: item.revision,
  });
});
test("FastMCP с переменной окружения", async () => {
  const { fill, click, save, review, ui } = mount("py");
  fill("Имя сервера", "docs");
  fill("Путь к файлу .py", "server.py");
  click("Добавить аргумент");
  fill("Аргумент 1", "--verbose");
  click("Добавить переменную");
  fill("Имя для сервера 1", "KEY");
  fill("Переменная на компьютере 1", "bad-key");
  review();
  expect(ui.getByRole("alert")).toBeTruthy();
  fill("Переменная на компьютере 1", "MY_KEY");
  expect(await save()).toEqual({
    action: "connect",
    scope: "project",
    name: "docs",
    mode: "fastmcp",
    value: "server.py",
    args: ["--verbose"],
    refs: { KEY: "MY_KEY" },
  });
});
test("URL — дубликат, пароль и повтор заголовка не проходят проверку", async () => {
  const { fill, click, review, ui, save } = mount("url", { items: [item] });
  fill("Имя сервера", "docs");
  fill("Адрес MCP-сервера", "https://user:pass@example.org");
  fireEvent.click(ui.getByRole("radio", { name: "Все проекты на этом компьютере" }));
  review();
  expect(ui.getByRole("alert").textContent).toContain("уже есть");
  fill("Имя сервера", "docs2");
  review();
  expect(ui.getByRole("alert").textContent).toContain("пароля");
  fill("Адрес MCP-сервера", "https://example.org");
  for (const i of [1, 2]) {
    click("Добавить заголовок");
    fill(`Заголовок ${i}`, i === 1 ? "Token" : "token");
    fill(`Переменная на компьютере ${i}`, "KEY");
  }
  review();
  expect(ui.getByRole("alert").textContent).toContain("уникальными");
  click("Удалить параметр 2");
  expect(await save()).toMatchObject({ scope: "user", refs: { Token: "KEY" } });
});
for (const source of ["repo", "folder"] as const)
  test(`Установка без имени ${source}`, async () => {
    const { fill, save } = mount(source, { offline: source === "folder" });
    fill(source === "repo" ? "Ссылка или имя репозитория" : "Путь к папке с SKILL.md", "org/docs");
    expect(await save("Установить скил")).toEqual({
      action: "install",
      scope: "project",
      value: source === "repo" ? "org/docs" : "./org/docs",
    });
  });
test("Офлайн блокирует установку из репозитория", () => {
  const { ui } = mount("repo", { offline: true });
  expect(ui.getByRole("button", { name: "Проверить настройки" }).hasAttribute("disabled")).toBe(
    true,
  );
});

test("GitHub — не показывать вставленный вместо имени токен в JSON", () => {
  const { ui, fill, review, calls } = mount("github");
  fill("Переменная на компьютере 1", "github_pat_example");
  review();
  expect(ui.getByRole("alert").textContent).toContain("Не вставляйте сам ключ");
  expect(ui.container.querySelector("pre")?.textContent).not.toContain("github_pat_example");
  expect(calls).toHaveLength(0);
});
