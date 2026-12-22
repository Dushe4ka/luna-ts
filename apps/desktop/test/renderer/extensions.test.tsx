/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { type LunaClient, ServerError } from "@luna/client";
import type { ExtensionChange, ExtensionList, ServiceRequest } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import { Extensions } from "../../src/renderer/src/views/settings/Extensions.tsx";
import { withDom } from "./setup.ts";

withDom();

async function mount(
  offline = false,
  fail = false,
  overrides: Partial<ExtensionList> = {},
  skillDocument?: LunaClient["skillDocument"],
  serviceSettings?: LunaClient["serviceSettings"],
) {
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
        revision: "a".repeat(64),
        shadowed: false,
      },
      { name: "docs", scope: "user", enabled: false, kind: "mcp", shadowed: true },
    ],
    ...overrides,
  };
  const client = {
    extensions: async () => list,
    skillDocument,
    serviceSettings,
    changeExtension: async (id: string, input: ExtensionChange) => {
      expect(id).toBe("s");
      calls.push(input);
      if (fail) throw new Error("HTTP 400: offline_skill");
      if (input.action === "builtin") {
        list.builtins = list.builtins?.map((item) =>
          item.kind === input.kind && item.name === input.name
            ? { ...item, enabled: input.enabled }
            : item,
        );
      }
      return { ...list };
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
    click("Проверить настройки");
    await act(async () => click(name));
  }
  return { ui, click, enter, confirm, calls };
}

test("ошибка запуска, совпадение имён и переключение по источнику", async () => {
  const { ui, calls } = await mount();
  expect(ui.getByText(/Ошибка подключения/)).toBeTruthy();
  expect(ui.queryByText("Встроенные")).toBeNull();
  const user = ui.getByRole("switch", { name: /docs.*Перекрыт/ });
  await act(async () => {
    fireEvent.click(user);
  });
  expect(calls).toEqual([
    { action: "toggle", kind: "mcp", scope: "user", name: "docs", enabled: true },
  ]);
});

for (const [mode, source, label, value] of [
  ["command", "У меня есть команда", "Программа", "npx"],
  ["fastmcp", "У меня есть скрипт FastMCP", "Путь к файлу .py", "/my folder/server.py"],
  ["url", "У меня есть ссылка", "Адрес MCP-сервера", "http://localhost:1234/mcp"],
] as const) {
  test(`MCP ${mode}: просмотр без записи, возврат и подтверждение`, async () => {
    const { ui, click, enter, calls, confirm } = await mount(true);
    click("Подключить сервис");
    click(source);
    enter("Имя сервера", "test");
    enter(label, value);
    if (mode === "command") {
      expect(ui.getByText(/пакет не скачан/)).toBeTruthy();
      click("Добавить аргумент");
      enter("Аргумент 1", "local folder");
    }
    click("Проверить настройки");
    expect(ui.container.querySelector("pre")?.textContent).toContain(value);
    click("Изменить");
    expect(calls).toHaveLength(0);
    await confirm("Подключить сервер");
    expect(calls).toEqual([
      {
        action: "connect",
        scope: "project",
        name: "test",
        mode,
        value,
        ...(mode === "command" ? { args: ["local folder"] } : {}),
      },
    ]);
  });
}

test("Настроить меняет только выбранную запись по версии", async () => {
  const { ui, click, enter, confirm, calls } = await mount();
  click("Настроить docs · project");
  click("У меня есть команда");
  expect(ui.getByLabelText("Имя сервера")).toHaveProperty("readOnly", true);
  enter("Программа", "node");
  await confirm("Сохранить");
  expect(calls).toEqual([
    {
      action: "connect",
      scope: "project",
      name: "docs",
      mode: "command",
      value: "node",
      args: [],
      replaceRevision: "a".repeat(64),
    },
  ]);
});

test("относительная папка не превращается в репозиторий, сеть заблокирована офлайн", async () => {
  const { ui, click, enter, calls, confirm } = await mount(true);
  click("Научить Luna новому");
  click("Из интернета");
  enter("Ссылка или имя репозитория", "owner/repo");
  expect(ui.getByRole("alert").textContent).toContain("без интернета");
  expect(ui.getByRole("button", { name: "Проверить настройки" }).hasAttribute("disabled")).toBe(
    true,
  );
  click("Назад");
  click("С компьютера");
  enter("Путь к папке с SKILL.md", "owner/repo");
  await confirm("Установить скил");
  expect(calls).toEqual([{ action: "install", scope: "project", value: "./owner/repo" }]);
});

test("сетевой источник сохраняется как есть, offline_skill переведена", async () => {
  const { ui, click, enter, calls, confirm } = await mount(false, true);
  click("Научить Luna новому");
  click("Из интернета");
  fireEvent.click(ui.getByRole("radio", { name: /Все проекты/ }));
  enter("Ссылка или имя репозитория", "owner/repo");
  await confirm("Установить скил");
  expect(calls).toEqual([{ action: "install", scope: "user", value: "owner/repo" }]);
  expect(ui.getByRole("alert").textContent).toContain("без интернета");
});

test("смена задачи убирает старый список и форму до ответа нового проекта", async () => {
  const { ui, click, enter } = await mount();
  click("Подключить сервис");
  click("У меня есть команда");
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

test("встроенные работают офлайн, установленные остаются выше, тумблеры различают тип", async () => {
  const { ui, calls } = await mount(true, false, {
    builtins: [
      {
        kind: "mcp",
        name: "docs",
        title: "Поиск",
        description: "Ищет файлы",
        enabled: false,
        shadowed: true,
      },
      {
        kind: "skill",
        name: "docs",
        title: "Отчёт",
        description: "Составляет отчёт",
        enabled: true,
        shadowed: false,
      },
    ],
  });
  expect(ui.getByText(/установлены вместе с Luna.*всех проектов/i)).toBeTruthy();
  expect(ui.getAllByRole("switch")).toHaveLength(4);
  expect(ui.getAllByRole("switch")[0]?.closest("label")?.textContent).toContain("docs");
  const skill = ui.getByRole("switch", { name: /Отчёт.*Составляет/ });
  const mcp = ui.getByRole("switch", { name: /Поиск.*Ищет.*«docs»/ });
  expect(skill.closest("fieldset")?.querySelector("legend")?.textContent).toBe("Скилы");
  expect(mcp.closest("fieldset")?.querySelector("legend")?.textContent).toBe("MCP");
  expect(skill.getAttribute("aria-checked")).toBe("true");
  expect(mcp.getAttribute("aria-checked")).toBe("false");
  await act(async () => {
    fireEvent.click(skill);
  });
  await act(async () => {
    fireEvent.click(mcp);
  });
  expect(skill.getAttribute("aria-checked")).toBe("false");
  expect(mcp.getAttribute("aria-checked")).toBe("true");
  expect(calls).toEqual([
    { action: "builtin", kind: "skill", name: "docs", enabled: false },
    { action: "builtin", kind: "mcp", name: "docs", enabled: true },
  ]);
});

test("редактор встроенного скила восстанавливает оригинал после подтверждения", async () => {
  const skill = {
    kind: "skill" as const,
    name: "sample",
    title: "Пример",
    description: "Тестовый скил",
    enabled: false,
    shadowed: false,
  };
  const revision = "a".repeat(64);
  const { ui, click } = await mount(
    true,
    false,
    { items: [], builtins: [skill] },
    async (id, op) => {
      expect(id).toBe("s");
      const ref = { scope: "builtin", name: skill.name } as const;
      if (op.action === "read") {
        expect(op).toEqual({ ...ref, action: "read" });
        return { body: "Моя версия", revision, customized: true };
      }
      expect(op).toEqual({ ...ref, action: "reset", revision });
      return { body: "Оригинал", revision: "b".repeat(64), customized: false };
    },
  );
  await act(async () => click("Открыть скил «Пример» · Встроенный"));
  const instructions = ui.getByLabelText("Инструкции для Luna");
  expect(instructions).toHaveProperty("value", "Моя версия");
  click("Вернуть оригинал");
  await act(async () => click("Восстановить"));
  expect(instructions).toHaveProperty("value", "Оригинал");
  expect(ui.queryByText("Вернуть оригинал")).toBeNull();
});

test("только встроенный MCP: виден статус, нет пустой группы скилов", async () => {
  const { ui } = await mount(false, false, {
    items: [],
    builtins: [
      {
        kind: "mcp",
        name: "files",
        title: "Файлы",
        description: "Читает файлы",
        enabled: true,
        shadowed: false,
        status: "connected",
      },
    ],
  });
  expect(ui.getByRole("switch", { name: /Файлы.*Подключён/ })).toBeTruthy();
  expect(ui.queryByText("Скилы")).toBeNull();
  expect(ui.queryByText("Пока нет скилов и MCP.")).toBeNull();
});

async function openService(saved = false, failures: string[] = []) {
  const operations: ServiceRequest[] = [];
  const fields = {
    url: "https://test.invalid",
    auth: "password" as const,
    user: saved ? "test" : "",
    verify: true,
    ca: "",
    timeout: 120,
  };
  const { ui, click, calls, enter } = await mount(
    true,
    false,
    {
      items: [],
      builtins: [
        {
          name: "sample",
          title: "Сервис",
          kind: "mcp",
          enabled: false,
          shadowed: false,
          configurable: true,
          description: "Пример",
        },
      ],
    },
    undefined,
    async (_, op) => {
      operations.push(op);
      const code = op.action !== "read" && failures.shift();
      if (code) throw new ServerError("private detail", { code });
      return { ...fields, revision: "test", saved, hasSecret: saved };
    },
  );
  await act(async () => fireEvent.click(ui.getByRole("switch", { name: /Сервис/ })));
  return { ui, click, calls, enter, fields, operations };
}

test("настройки встроенного MCP: включение открывает форму, проверка отделена от записи", async () => {
  const { ui, click, calls, enter, fields, operations } = await openService();
  expect(calls).toEqual([]);
  expect(ui.getByLabelText("Адрес сервера")).toHaveProperty("value", fields.url);
  click("Проверить");
  expect(ui.getByRole("alert").textContent).toContain("логин");
  enter("Логин", "test");
  enter("Пароль", "old");
  enter("Адрес сервера", "https://other.invalid");
  expect(ui.getByLabelText("Пароль")).toHaveProperty("value", "");
  fireEvent.change(ui.getByLabelText("Способ входа"), { target: { value: "token" } });
  enter("Токен", "sample");
  const data = {
    ...fields,
    auth: "token" as const,
    secret: "sample",
    revision: "test",
    url: "https://other.invalid",
  };
  await act(async () => click("Проверить"));
  expect(operations).toEqual([{ action: "read" }, { action: "test", ...data }]);
  expect(ui.getByText(/Сервис ответил/)).toBeTruthy();
  await act(async () => click("Сохранить и включить"));
  expect(operations.at(-1)).toEqual({ action: "save", ...data });
  expect(ui.queryByRole("dialog")).toBeNull();
});

test("ошибка TLS открывает CA, введённый пароль остаётся до закрытия формы", async () => {
  const { ui, click, enter, operations } = await openService(true, ["service_tls", "service_auth"]);
  const password = ui.getByLabelText("Пароль");
  enter("Пароль", "draft");
  click("Показать пароль");
  await act(async () => click("Проверить"));
  const ca = ui.getByLabelText(/Путь к сертификату CA/);
  expect(ca.closest("details")?.open).toBe(true);
  expect(document.activeElement === ca).toBe(true);
  expect(ca.getAttribute("aria-describedby")).toBe(ui.getByRole("alert").id);
  expect(ui.getByRole("alert").textContent).toContain("CA");
  expect(ui.queryByText(/private detail/)).toBeNull();
  const verify = ui.getByLabelText("Проверять сертификат сервера");
  expect(verify).toHaveProperty("checked", true);
  expect(password).toHaveProperty("type", "password");
  expect(password).toHaveProperty("value", "draft");
  fireEvent.click(verify);
  expect(password).toHaveProperty("value", "draft");
  fireEvent.click(verify);
  enter("Путь к сертификату CA · необязательно", "ca.pem");
  await act(async () => click("Сохранить и включить"));
  expect(operations.at(-1)).toMatchObject({
    action: "save",
    verify: true,
    ca: "ca.pem",
    secret: "draft",
  });
  expect(ui.getByRole("alert").textContent).toContain("вход");
  expect(password).toHaveProperty("value", "draft");
  click("Закрыть настройки подключения");
  click("Закрыть");
  await act(async () => fireEvent.click(ui.getByRole("switch", { name: /Сервис/ })));
  expect(ui.getByLabelText("Пароль")).toHaveProperty("value", "");
});

test("ошибка TLS без проверки ведёт к переключателю, затем можно повторить с CA", async () => {
  const { ui, click, enter, operations } = await openService(false, ["service_tls"]);
  enter("Логин", "test");
  enter("Пароль", "draft");
  const summary = ui.getByText("Сертификат и время ожидания");
  fireEvent.click(summary);
  const verify = ui.getByLabelText("Проверять сертификат сервера");
  fireEvent.click(verify);
  fireEvent.click(summary);
  await act(async () => click("Проверить"));
  expect(document.activeElement === verify).toBe(true);
  expect(ui.getByText(/Включите проверку сертификата/)).toBeTruthy();
  fireEvent.click(verify);
  enter("Путь к сертификату CA · необязательно", "ca.pem");
  await act(async () => click("Проверить"));
  expect(operations.at(-1)).toMatchObject({
    action: "test",
    verify: true,
    ca: "ca.pem",
    secret: "draft",
  });
  expect(ui.getByText(/Сервис ответил/)).toBeTruthy();
});

test("сохранённый секрет доступен только для прежнего адреса, входа и TLS", async () => {
  const { ui, click, enter, fields, operations } = await openService(true);
  await act(async () => click("Проверить"));
  expect(operations.at(-1)).toMatchObject({ action: "test", secret: "" });
  function requireSecret(label = "Пароль") {
    expect(ui.getByLabelText(label)).toHaveProperty("value", "");
    click("Проверить");
    expect(document.activeElement === ui.getByLabelText(label)).toBe(true);
    click("Сохранить и включить");
    expect(operations).toHaveLength(2);
  }
  fireEvent.click(ui.getByText("Сертификат и время ожидания"));
  const verify = ui.getByLabelText("Проверять сертификат сервера");
  fireEvent.click(verify);
  requireSecret();
  fireEvent.click(verify);
  enter("Путь к сертификату CA · необязательно", "ca.pem");
  requireSecret();
  enter("Путь к сертификату CA · необязательно", "");
  enter("Адрес сервера", "https://other.invalid");
  requireSecret();
  enter("Адрес сервера", fields.url);
  enter("Пароль", "draft");
  enter("Логин", "other");
  requireSecret();
  enter("Логин", fields.user);
  enter("Пароль", "draft");
  fireEvent.change(ui.getByLabelText("Способ входа"), { target: { value: "token" } });
  requireSecret("Токен");
});

test("глаз показывает только введённые данные и меняет доступное имя", async () => {
  const { ui, click, enter } = await openService(true);
  const password = ui.getByLabelText("Пароль");
  const eye = ui.getByRole("button", { name: "Показать пароль" });
  expect(eye).toHaveProperty("disabled", true);
  enter("Пароль", "draft");
  eye.focus();
  expect(document.activeElement === eye).toBe(true);
  click("Показать пароль");
  expect(password).toHaveProperty("type", "text");
  click("Скрыть пароль");
  expect(password).toHaveProperty("type", "password");
  click("Показать пароль");
  enter("Пароль", "");
  expect(password).toHaveProperty("type", "password");
  for (const [auth, name] of [
    ["token", "токен"],
    ["cookie", "Cookie"],
  ] as const) {
    fireEvent.change(ui.getByLabelText("Способ входа"), { target: { value: auth } });
    expect(ui.getByRole("button", { name: `Показать ${name}` })).toHaveProperty("disabled", true);
  }
});

test("для встроенного MCP показываем подключение отдельно от наличия программы", async () => {
  const { ui } = await mount(true, false, {
    builtins: [
      {
        kind: "mcp",
        name: "wireshark",
        description: "Трафик",
        title: "Wireshark",
        enabled: true,
        shadowed: false,
        status: "connected",
        programStatus: "missing",
      },
      {
        kind: "mcp",
        name: "ida",
        description: "Локально",
        title: "IDA",
        enabled: true,
        shadowed: false,
        status: "pending",
        programStatus: "found",
      },
    ],
  });
  expect(ui.getByRole("switch", { name: /Wireshark.*TShark не найден.*Подключён/ })).toBeTruthy();
  expect(ui.getByRole("switch", { name: /IDA.*IDALib найдены.*следующем сообщении/ })).toBeTruthy();
});

test("единый поиск оставляет подходящие скилы и настройки MCP", async () => {
  const { ui } = await mount(true, false, {
    items: [
      { name: "итоги встречи", scope: "user", kind: "skill", enabled: true, shadowed: false },
      { name: "docs", scope: "project", kind: "mcp", enabled: false, shadowed: false },
    ],
  });
  const search = ui.getByRole("searchbox", { name: "Поиск по названию или задаче" });
  fireEvent.input(search, { target: { value: "итоги встречи" } });
  expect(ui.queryByRole("switch", { name: /docs/ })).toBeNull();
  expect(ui.getByRole("button", { name: /Открыть скил «итоги встречи»/ })).toBeTruthy();
  fireEvent.input(search, { target: { value: "" } });
  expect(ui.getByRole("switch", { name: /docs/ })).toBeTruthy();
});

test("возврат от подключения сервиса сохраняет локальный поиск без повторной загрузки", async () => {
  const queries: string[] = [];
  const client = {
    extensions: async () => ({ offline: true, items: [] }),
    listPlugins: async (_: string, { query }: { query: string }) => {
      queries.push(query);
      return {
        mode: "local",
        sources: [],
        items: query
          ? []
          : [{ id: "other", name: "Посторонний", scope: "user", parts: [], profiles: [] }],
      };
    },
  } as unknown as LunaClient;
  const ui = render(
    <Extensions client={client} task={{ id: "s", workdir: "/project" }} onClose={() => {}} />,
  );
  await act(async () => {});
  await ui.findByRole("searchbox");
  await act(async () => {
    fireEvent.input(ui.getByRole("searchbox"), { target: { value: "итоги встречи" } });
  });
  fireEvent.click(ui.getByRole("button", { name: "Добавить вручную" }));
  fireEvent.click(ui.getByRole("button", { name: "Подключить сервис" }));
  queries.length = 0;
  await act(async () => {
    fireEvent.click(ui.getByRole("button", { name: "К расширениям" }));
  });
  expect(queries).toEqual([]);
  expect(ui.getByRole("searchbox")).toHaveProperty("value", "итоги встречи");
  expect(ui.queryByRole("button", { name: "Открыть Посторонний" })).toBeNull();
});
