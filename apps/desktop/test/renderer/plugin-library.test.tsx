/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { type LunaClient, ServerError } from "@luna/client";
import type { PluginAction, PluginCard, PluginInspect, ProfileRef } from "@luna/protocol";
import { act, fireEvent, render } from "@testing-library/react";
import { Extensions } from "../../src/renderer/src/views/settings/Extensions.tsx";
import { withDom, withLunaMock } from "./setup.ts";

withDom();
withLunaMock();

const item: PluginCard = {
  id: "catalog/notes",
  name: "Итоги встречи",
  version: "1.0",
  scope: "user",
  origin: "Архив",
  revision: "r1",
  installed: false,
  profiles: [],
  enabled: false,
  favorite: false,
  rollback: false,
  format: "portable",
  description: "Решения",
  issues: [],
  parts: [
    { kind: "skill", name: "decisions" },
    {
      kind: "mcp",
      name: "local",
      issue: "Не найден исполнитель",
      server: { type: "stdio", command: "node", args: ["tool.js", "--token", "PRIVATE"] },
    },
  ],
};
function projectRow(kind: "personal" | "project", workdir = "/test") {
  return {
    kind,
    workdir,
    name: "Тест",
    exists: true,
    counts: { running: 0, queued: 0, waiting: 0, done: 0, error: 0 },
  };
}

async function mount(
  extra: Partial<LunaClient> = {},
  card = item,
  task: { id: string; workdir: string; projectRoot?: string } = { id: "s", workdir: "/test" },
) {
  const inspections: PluginInspect[] = [];
  const changes: PluginAction[] = [];
  const previews: PluginAction[] = [];
  const response = { message: "Готово", issues: [], profiles: [] };
  const client = {
    extensions: async () => ({ offline: true, items: [] }),
    listProjects: async () => [projectRow("project")],
    listPlugins: async () => ({ items: [card], sources: [], mode: "local", total: 1 }),
    profiles: async () => ({
      cards: [{ record: { spec: { name: "Аналитик" }, ref: { scope: "user", id: "analyst" } } }],
    }),
    inspectPlugin: async (_id: string, input: PluginInspect) => {
      inspections.push(input);
      return { ...item, reviewId: "review", expiresAt: Date.now() + 60000 };
    },
    previewPluginChange: async (_id: string, input: PluginAction) => {
      previews.push(input);
      return response;
    },
    applyPlugin: async (_id: string, input: PluginAction) => {
      changes.push(input);
      return response;
    },
    ...extra,
  } as unknown as LunaClient;
  const ui = render(<Extensions client={client} task={task} onClose={() => {}} />);
  await act(async () => {});
  const button = (name: string | RegExp) => ui.getByRole("button", { name }) as HTMLButtonElement;
  const click = async (name: string | RegExp) => {
    await act(async () => {
      fireEvent.click(button(name));
    });
  };
  const input = (name: string, value: string) =>
    fireEvent.input(ui.getByLabelText(name), { target: { value } });
  // Компактный вид даёт прямой доступ к составу пакета и переключателям.
  await ui.findByRole("button", { name: "Список" });
  await click("Список");
  return { ui, click, input, button, inspections, changes, previews };
}

test("локальный каталог: проверка записи и установка только навыка без прав", async () => {
  const { ui, click, button, input, inspections, changes } = await mount();
  await act(async () => {
    input("Поиск плагинов", "итоги встречи");
  });
  await click("Открыть Итоги встречи");
  await click("Посмотреть состав");
  expect(inspections).toEqual([{ scope: "user", source: { kind: "entry", id: item.id } }]);
  expect(ui.container.textContent).toContain("tool.js");
  expect(ui.container.textContent).not.toContain("PRIVATE");
  expect(
    (ui.getByRole("checkbox", { name: /Не найден исполнитель/ }) as HTMLInputElement).disabled,
  ).toBe(true);
  expect(button("Добавить в библиотеку").disabled).toBe(true);
  fireEvent.click(ui.getByRole("checkbox", { name: /decisions/ }));
  await click("Добавить в библиотеку");
  expect(changes).toEqual([{ action: "install", reviewId: "review", parts: ["skill:decisions"] }]);
});
test("папка по билету без интернета и отмена просмотра", async () => {
  Object.defineProperty(window, "luna", {
    configurable: true,
    value: {
      choosePluginSource: async (id: string, kind: string) => ({
        ticket: id + kind,
        name: "папка",
      }),
    },
  });
  const { ui, click, inspections, changes } = await mount();
  await click("Добавить вручную");
  expect(ui.queryByLabelText("Адрес каталога")).toBeNull();
  await click("Из папки");
  expect(inspections).toEqual([{ scope: "user", source: { kind: "folder", ticket: "sfolder" } }]);
  await click("Отмена");
  expect(changes).toHaveLength(0);
});
test("выдача прав требует подтверждения конкретной ревизии, конфликт не повторяется", async () => {
  const { ui, click, previews } = await mount(
    {
      applyPlugin: async () => {
        throw new ServerError("PRIVATE", { status: 409, code: "plugin_conflict" });
      },
    },
    { ...item, installed: true },
  );
  await click("Открыть Итоги встречи");
  fireEvent.change(ui.getByLabelText("Профиль"), { target: { value: "user:analyst" } });
  await click("Включить для профиля");
  expect(previews).toEqual([
    {
      action: "enable",
      id: item.id,
      expectedRevision: "r1",
      profile: { scope: "user", id: "analyst" },
    },
  ]);
  await click("Подтвердить");
  expect(ui.getByRole("alert").textContent).toContain("измен");
  expect(ui.container.textContent).not.toContain("PRIVATE");
  expect(ui.queryByRole("button", { name: "Подтвердить" })).toBeNull();
});
test("проверка MCP, отмена входа и повтор, изменение адреса сбрасывает probeId", async () => {
  let login = 0;
  let signal: AbortSignal | undefined;
  const { ui, click, input, inspections } = await mount({
    probeMcp: async (_id, request, s) => {
      if (!request.login) return { status: "needs_login", tools: [] };
      if (++login === 1) {
        signal = s;
        return new Promise(() => {});
      }
      return { status: "connected", tools: ["lookup"], probeId: "checked" };
    },
  });
  await click("Добавить вручную");
  await click("По адресу MCP");
  input("Имя сервера", "notes");
  input("Адрес MCP-сервера", "http://localhost:3000/mcp");
  fireEvent.click(ui.getByLabelText("Использовать OAuth"));
  await click("Проверить подключение");
  await click("Войти");
  await click("Отменить проверку");
  expect(signal?.aborted).toBe(true);
  await click("Войти");
  expect(ui.container.textContent).toContain("lookup");
  input("Адрес MCP-сервера", "http://localhost:3001/mcp");
  expect(ui.queryByRole("button", { name: "Посмотреть состав" })).toBeNull();
  await click("Проверить подключение");
  await click("Войти");
  await click("Посмотреть состав");
  expect(inspections).toEqual([
    {
      scope: "user",
      source: {
        kind: "direct",
        oauth: true,
        url: "http://localhost:3001/mcp",
        name: "notes",
        probeId: "checked",
      },
    },
  ]);
});

test("обновление из ZIP показывает влияние на профили до записи", async () => {
  Object.defineProperty(window, "luna", {
    configurable: true,
    value: { choosePluginSource: async () => ({ ticket: "zip", name: "v2.zip" }) },
  });
  const { ui, click, previews, changes, inspections } = await mount(
    {},
    { ...item, installed: true, version: "0.9" },
  );
  await click("Открыть Итоги встречи");
  await click("Обновить из файла");
  await click("Из ZIP");
  expect(inspections[0]?.replaceId).toBe(item.id);
  expect(ui.container.textContent).toContain("0.9 → 1.0");
  fireEvent.click(ui.getByRole("checkbox", { name: /decisions/ }));
  await click("Сравнить версии");
  expect(previews).toEqual([{ action: "install", reviewId: "review", parts: ["skill:decisions"] }]);
  expect(changes).toHaveLength(0);
  await click("Подтвердить");
  expect(changes).toEqual(previews);
});

test("MCP без подтверждения не допускает установку, при запрете сохраняет адрес", async () => {
  let attempt = 0;
  const { ui, click, input, button } = await mount({
    probeMcp: async () => {
      if (++attempt === 1) throw new ServerError("PRIVATE", { status: 403 });
      return { status: "connected", tools: ["tool"] };
    },
  });
  await click("Добавить вручную");
  await click("По адресу MCP");
  input("Имя сервера", "с пробелом");
  input("Адрес MCP-сервера", "http://localhost:3000/mcp");
  expect(button("Проверить подключение").disabled).toBe(true);
  input("Имя сервера", "notes");
  await click("Проверить подключение");
  expect(ui.getByText("Нет доступа к адресу")).toBeTruthy();
  expect((ui.getByLabelText("Адрес MCP-сервера") as HTMLInputElement).value).toBe(
    "http://localhost:3000/mcp",
  );
  await click("Проверить подключение");
  expect(ui.getByText(/Подтверждение не получено/)).toBeTruthy();
  expect(ui.queryByRole("button", { name: "Посмотреть состав" })).toBeNull();
});

test("фильтр избранного применяется и к следующей странице без сетевого обновления", async () => {
  let refreshed = 0;
  const { ui, click, button } = await mount({
    listPlugins: async (_id, params) => ({
      items: params?.cursor
        ? [{ ...item, id: "pkg", name: "Личный", installed: true, favorite: true }]
        : [item],
      ...(!params?.cursor ? { next: 1 } : {}),
      mode: "local",
      total: 2,
      sources: [{ name: "Индекс", id: "index" }],
    }),
    refreshPluginSource: async () => {
      refreshed++;
      return { message: "ok", issues: [], profiles: [] };
    },
  });
  await click("Избранное");
  expect(ui.queryByRole("button", { name: "Открыть Итоги встречи" })).toBeNull();
  await click(/Загрузить ещё/);
  expect(button("Открыть Личный")).toBeTruthy();
  expect(refreshed).toBe(0);
});

test("Escape из подтверждения возвращает карточку без отзыва прав", async () => {
  const profile = { id: "analyst", scope: "user" } as const;
  const { ui, click, button, changes, previews } = await mount(
    {},
    { ...item, installed: true, profiles: [profile] },
  );
  button("Открыть Итоги встречи").focus();
  await click("Открыть Итоги встречи");
  await click("Отключить у профиля");
  expect(previews[0]).toEqual({
    action: "disable",
    id: item.id,
    expectedRevision: item.revision,
    profile,
  });
  fireEvent.keyDown(button("Подтвердить"), { key: "Escape" });
  expect(changes).toHaveLength(0);
  await click("Отключить везде");
  await click("Подтвердить");
  expect(changes).toEqual([{ action: "disable", id: item.id, expectedRevision: item.revision }]);
  expect(document.activeElement === ui.getByRole("button", { name: "Открыть Итоги встречи" })).toBe(
    true,
  );
});

test("отмена проверки источника игнорирует опоздавший результат", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<LunaClient["inspectPlugin"]>>>();
  let signal: AbortSignal | undefined;
  const { ui, click, changes } = await mount({
    inspectPlugin: async (_, __, s) => {
      signal = s;
      return pending.promise;
    },
  });
  await click("Открыть Итоги встречи");
  await click("Посмотреть состав");
  await click("Отменить просмотр");
  expect(signal?.aborted).toBe(true);
  await act(async () =>
    pending.resolve({ ...item, reviewId: "old", expiresAt: Date.now() + 1000 }),
  );
  expect(ui.queryByRole("button", { name: "Добавить в библиотеку" })).toBeNull();
  expect(changes).toHaveLength(0);
});

test("подтверждение показывает имя профиля и область, после выдачи есть пример запроса", async () => {
  const profile = { scope: "user", id: "analyst" } as const;
  const { ui, click, changes } = await mount(
    {
      previewPluginChange: async () => ({
        message: "Выдать доступ",
        profiles: [profile],
        issues: [],
      }),
    },
    { ...item, installed: true },
  );
  await click("Открыть Итоги встречи");
  fireEvent.change(ui.getByLabelText("Профиль"), { target: { value: "user:analyst" } });
  await click("Включить для профиля");
  expect(ui.container.textContent).toContain("Аналитик · Личный");
  expect(changes).toHaveLength(0);
  await click("Подтвердить");
  expect(changes[0]).toEqual({ action: "enable", id: item.id, expectedRevision: "r1", profile });
  expect(ui.container.textContent).toContain("Пример запроса");
});

test("обновление сетевого каталога только явно, до этого адрес доступен для проверки", async () => {
  const calls: unknown[] = [];
  const { ui, click, input, button } = await mount({
    listPlugins: async () => ({ items: [], sources: [], mode: "online", total: 0 }),
    refreshPluginSource: async (id, input) => {
      calls.push([id, input]);
      return { message: "Индекс обновлён", profiles: [], issues: [] };
    },
  });
  await click("Добавить вручную");
  await click("Каталог по адресу");
  input("Адрес каталога", "https://example.test/index?key=PRIVATE");
  expect(button("Загрузить и проверить").disabled).toBe(true);
  input("Адрес каталога", "https://example.test/index");
  expect(ui.container.textContent).toContain("https://example.test/index");
  expect(calls).toHaveLength(0);
  await click("Загрузить и проверить");
  expect(calls).toEqual([["s", { url: "https://example.test/index" }]]);
});

test("личный пакет с доступом только в других проектах можно отключить везде", async () => {
  const { ui, click, changes } = await mount(
    {
      previewPluginChange: async () => ({
        message: "Отключить плагин",
        profiles: [],
        issues: ["Затронуты другие проекты"],
        confirmation: "once",
      }),
    },
    { ...item, installed: true, hasOtherGrants: true },
  );
  expect(ui.container.textContent).toContain("в других проектах");
  await click("Открыть Итоги встречи");
  expect(ui.container.textContent).toContain("в других проектах");
  expect(ui.container.textContent).not.toContain("ни у одного");
  await click("Отключить везде");
  expect(ui.getByText("Затронуты другие проекты")).toBeTruthy();
  expect(changes).toHaveLength(0);
  await click("Подтвердить");
  expect(changes).toEqual([
    { action: "disable", id: item.id, expectedRevision: "r1", confirmation: "once" },
  ]);
});

const remoteUrl = "https://example.test/releases/notes.zip";
for (const installed of [true, false]) {
  test(`ZIP из сети только по явному запросу, установлен — ${installed}`, async () => {
    const picks: string[] = [];
    Object.defineProperty(window, "luna", {
      configurable: true,
      value: {
        choosePluginSource: async (_: string, kind: string) => {
          picks.push(kind);
          return null;
        },
      },
    });
    const card = {
      ...item,
      installed,
      remoteUrl,
      ...(installed ? { update: "2", updateEntry: "v2" } : {}),
    };
    const { ui, click, inspections } = await mount({
      listPlugins: async () => ({ items: [card], sources: [], mode: "online", total: 1 }),
    });
    await click("Открыть Итоги встречи");
    if (installed) {
      await click("Обновить из файла");
      expect(inspections).toHaveLength(0);
      await click("Из ZIP");
      expect(picks).toEqual(["zip"]);
      await click("Отмена");
      await click("Открыть Итоги встречи");
    }
    expect(inspections).toHaveLength(0);
    expect(ui.container.textContent).toContain(remoteUrl);
    expect(ui.queryByRole("button", { name: "Посмотреть состав" })).toBeNull();
    await click("Скачать ZIP и посмотреть состав");
    expect(inspections).toEqual([
      {
        scope: "user",
        source: { kind: "entry", id: installed ? "v2" : item.id },
        ...(installed ? { replaceId: item.id } : {}),
      },
    ]);
  });
}

test("отказ IPC, отмена, устаревший билет и успешный повтор без утечки пути", async () => {
  let count = 0;
  Object.defineProperty(window, "luna", {
    configurable: true,
    value: {
      choosePluginSource: async () => {
        count++;
        if (count === 1) throw new Error("/PRIVATE/token");
        if (count === 2) return null;
        return { ticket: String(count), name: "notes.zip" };
      },
    },
  });
  const { ui, click } = await mount({
    inspectPlugin: async (_, input) => {
      if (input.source.kind === "zip" && input.source.ticket === "3")
        throw new ServerError("PRIVATE", { status: 409 });
      return { ...item, reviewId: "new", expiresAt: Date.now() + 60000 };
    },
  });
  await click("Добавить вручную");
  await click("Из ZIP");
  expect(ui.getByRole("alert").textContent).toContain("Выберите источник заново");
  expect(ui.container.textContent).not.toContain("PRIVATE");
  await click("Из ZIP");
  expect(ui.queryByRole("alert")).toBeNull();
  await click("Из ZIP");
  expect(ui.getByRole("alert").textContent).toContain("Заново выберите");
  expect(ui.container.textContent).not.toContain("PRIVATE");
  await click("Добавить вручную");
  await click("Из ZIP");
  expect(ui.getByText("Состав пакета")).toBeTruthy();
});

for (const rollback of [true, false]) {
  test(`сравнение команд отдельной строкой до подтверждения, откат — ${rollback}`, async () => {
    const diff = rollback
      ? "node b.js --token ••• → node a.js --token •••"
      : "node a.js --token ••• → node b.js --token •••";
    Object.defineProperty(window, "luna", {
      configurable: true,
      value: { choosePluginSource: async () => ({ ticket: "zip", name: "v2.zip" }) },
    });
    const { ui, click, changes } = await mount(
      {
        previewPluginChange: async () => ({
          message: "Смена версии",
          profiles: [],
          issues: [diff, "Потребуется повторный доступ"],
          confirmation: "checked",
        }),
      },
      { ...item, installed: true, rollback },
    );
    await click("Открыть Итоги встречи");
    if (rollback) await click("Откатить");
    else {
      await click("Обновить из файла");
      await click("Из ZIP");
      fireEvent.click(ui.getByRole("checkbox", { name: /decisions/ }));
      await click("Сравнить версии");
    }
    expect(ui.getByText(diff)).toBeTruthy();
    expect(ui.container.textContent).not.toContain("PRIVATE");
    await click("Подтвердить");
    expect(changes[0]?.confirmation).toBe("checked");
  });
}

test("проверка установленного MCP привязана к packageId", async () => {
  const ids: (string | undefined)[] = [];
  const { click } = await mount(
    {
      probeMcp: async (_, request) => {
        ids.push(request.packageId);
        return { status: "connected", tools: ["notes"] };
      },
    },
    {
      ...item,
      installed: true,
      parts: [
        { name: "notes", kind: "mcp", server: { type: "http", url: "https://example.test/mcp" } },
      ],
    },
  );
  await click("Открыть Итоги встречи");
  await click("Проверить подключение");
  expect(ids).toEqual([item.id]);
});

test("сравнение выбранного MCP показывает оба запуска и скрывает значения токенов", async () => {
  const part = (file: string): PluginCard["parts"][number] => ({
    kind: "mcp",
    name: "scripts",
    server: { type: "stdio", command: "node", args: [file, "--token", "PRIVATE"] },
  });
  Object.defineProperty(window, "luna", {
    configurable: true,
    value: { choosePluginSource: async () => ({ ticket: "zip", name: "v2.zip" }) },
  });
  const { ui, click } = await mount(
    {
      inspectPlugin: async () => ({
        ...item,
        parts: [part("b.js")],
        version: "2",
        reviewId: "review",
        expiresAt: Date.now() + 60000,
      }),
    },
    { ...item, installed: true, parts: [part("a.js")] },
  );
  await click("Открыть Итоги встречи");
  await click("Обновить из файла");
  await click("Из ZIP");
  fireEvent.click(ui.getByRole("checkbox", { name: /scripts/ }));
  await click("Сравнить версии");
  expect(ui.container.textContent).toMatch(/a\.js.*→.*b\.js/);
  expect(ui.container.textContent).not.toContain("PRIVATE");
});

test("в локальном режиме сетевой архив недоступен", async () => {
  const { ui, click, inspections } = await mount({}, { ...item, remoteUrl });
  await click("Открыть Итоги встречи");
  expect(ui.queryByRole("button", { name: "Посмотреть состав" })).toBeNull();
  expect(ui.queryByRole("button", { name: "Скачать ZIP и посмотреть состав" })).toBeNull();
  expect(inspections).toHaveLength(0);
});

test("права вне проекта не скрывают число видимых профилей", async () => {
  const { ui } = await mount(
    {},
    { ...item, installed: true, profiles: [{ scope: "user", id: "one" }], hasOtherGrants: true },
  );
  expect(ui.container.textContent).toContain("Профилей с доступом — 1");
  expect(ui.container.textContent).toContain("в других проектах");
});

test("при откате видна текущая команда даже если сервер сообщает только позиции изменений", async () => {
  const { ui, click } = await mount(
    {
      previewPluginChange: async () => ({
        message: "Вернуть версию 0.9",
        profiles: [],
        issues: ["local · изменены аргументы на позициях 1"],
      }),
    },
    { ...item, installed: true, rollback: true },
  );
  await click("Открыть Итоги встречи");
  await click("Откатить");
  expect(ui.container.textContent).toContain("tool.js");
  expect(ui.container.textContent).not.toContain("PRIVATE");
  expect(ui.container.textContent).toContain("на позициях 1");
});

test("проверка выбранного MCP обновляет состав, снятие MCP сбрасывает зависимый навык", async () => {
  const probes: unknown[] = [];
  const reviews: PluginInspect[] = [];
  const server = {
    type: "http",
    url: "https://example.test/mcp",
    oauth: true,
    headers: {},
  } as const;
  const { ui, click, changes } = await mount({
    probeMcp: async (id, request) => {
      probes.push([id, request]);
      return { status: "connected", tools: ["notes_lookup"], probeId: "verified" };
    },
    inspectPlugin: async (_, input) => {
      reviews.push(input);
      const applied = input.source.kind === "review";
      return {
        ...item,
        scope: "project",
        reviewId: applied ? "updated" : "original",
        expiresAt: Date.now() + 60000,
        parts: [
          { kind: "mcp", name: "notes", server },
          {
            kind: "skill",
            name: "decisions",
            ...(applied ? { requiresParts: ["mcp:notes"] } : { issue: "Нужен notes_lookup" }),
          },
        ],
      };
    },
  });
  await click("Открыть Итоги встречи");
  await click("Посмотреть состав");
  const box = (name: RegExp) => ui.getByRole("checkbox", { name }) as HTMLInputElement;
  const select = () => fireEvent.click(box(/MCP · notes/));
  expect(box(/decisions/).disabled).toBe(true);
  expect(ui.queryByRole("button", { name: "Проверить подключение" })).toBeNull();
  select();
  expect(probes).toHaveLength(0);
  await click("Проверить подключение");
  expect(probes).toEqual([
    ["s", { name: "notes", url: server.url, oauth: true, scope: "project" }],
  ]);
  expect(reviews).toHaveLength(1);
  expect(box(/decisions/).disabled).toBe(true);
  await click("Применить проверку");
  expect(reviews[1]).toEqual({
    scope: "project",
    source: { kind: "review", reviewId: "original", name: "notes", probeId: "verified" },
  });
  expect(changes).toHaveLength(0);
  expect(box(/decisions/).disabled).toBe(false);
  fireEvent.click(box(/decisions/));
  expect(box(/decisions/).checked).toBe(true);
  select();
  expect(box(/decisions/).disabled).toBe(true);
  expect(box(/decisions/).checked).toBe(false);
  select();
  expect(box(/decisions/).checked).toBe(false);
  fireEvent.click(box(/decisions/));
  await click("Добавить в библиотеку");
  expect(changes).toEqual([
    { action: "install", reviewId: "updated", parts: ["mcp:notes", "skill:decisions"] },
  ]);
});

test("повторная проверка исключает готовый fingerprint и MCP с заголовками", async () => {
  const server = { type: "http", url: "https://example.test/mcp" } as const;
  const { ui, click } = await mount({
    inspectPlugin: async () => ({
      ...item,
      reviewId: "r",
      expiresAt: Date.now() + 60000,
      parts: [
        { kind: "mcp", name: "direct", server, fingerprint: "done" },
        { kind: "mcp", name: "custom", server: { ...server, headers: { Accept: "text/plain" } } },
      ],
    }),
  });
  await click("Открыть Итоги встречи");
  await click("Посмотреть состав");
  for (const box of ui.getAllByRole("checkbox")) fireEvent.click(box);
  expect(ui.queryByRole("button", { name: "Проверить подключение" })).toBeNull();
});

test("две проверки различимы по имени MCP, навык требует обе части", async () => {
  const { ui, click, changes } = await mount({
    inspectPlugin: async () => ({
      ...item,
      reviewId: "many",
      expiresAt: Date.now() + 60000,
      parts: [
        { kind: "mcp", name: "first", server: { type: "http", url: "https://example.test/one" } },
        { kind: "mcp", name: "second", server: { type: "http", url: "https://example.test/two" } },
        { kind: "skill", name: "summary", requiresParts: ["mcp:first", "mcp:second"] },
        { kind: "skill", name: "simple" },
      ],
    }),
  });
  await click("Открыть Итоги встречи");
  await click("Посмотреть состав");
  const box = (name: RegExp) => ui.getByRole("checkbox", { name }) as HTMLInputElement;
  fireEvent.click(box(/MCP · first/));
  expect(box(/summary/).disabled).toBe(true);
  fireEvent.click(box(/MCP · second/));
  expect(ui.getByRole("region", { name: "Проверка MCP first" })).toBeTruthy();
  expect(ui.getByRole("region", { name: "Проверка MCP second" })).toBeTruthy();
  fireEvent.click(box(/summary/));
  fireEvent.click(box(/simple/));
  fireEvent.click(box(/MCP · second/));
  expect(box(/summary/).checked).toBe(false);
  expect(box(/summary/).disabled).toBe(true);
  await click("Добавить в библиотеку");
  expect(changes).toEqual([
    { action: "install", reviewId: "many", parts: ["mcp:first", "skill:simple"] },
  ]);
});

test("снятие MCP отменяет проверку и исключает применение запоздалого результата", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<LunaClient["probeMcp"]>>>();
  let signal: AbortSignal | undefined;
  const { ui, click } = await mount({
    inspectPlugin: async () => ({
      ...item,
      reviewId: "r",
      expiresAt: Date.now() + 60000,
      parts: [
        { kind: "mcp", name: "notes", server: { type: "http", url: "https://example.test/mcp" } },
      ],
    }),
    probeMcp: async (_, __, s) => {
      signal = s;
      return pending.promise;
    },
  });
  await click("Открыть Итоги встречи");
  await click("Посмотреть состав");
  const box = ui.getByRole("checkbox", { name: /MCP · notes/ });
  fireEvent.click(box);
  await click("Проверить подключение");
  fireEvent.click(box);
  expect(signal?.aborted).toBe(true);
  fireEvent.click(box);
  await act(async () =>
    pending.resolve({ status: "connected", tools: ["lookup"], probeId: "old" }),
  );
  expect(ui.queryByRole("button", { name: "Применить проверку" })).toBeNull();
});

const minutes = {
  ...item,
  name: "Итоги встреч",
  curated: "minutes",
  parts: [{ kind: "skill", name: "decisions", path: "decisions/SKILL.md" }],
} satisfies PluginCard;
const notion = {
  ...item,
  id: "service",
  name: "Notion",
  curated: "notion",
  parts: [
    {
      kind: "mcp",
      name: "notion",
      server: { type: "http", url: "https://example.test/mcp", oauth: true },
    },
  ],
} satisfies PluginCard;

test("Плагины: каталог и установленные фильтруют пакеты и отдельные расширения вместе", async () => {
  const { ui, button, click, inspections } = await mount({
    listPlugins: async () => ({
      mode: "online",
      sources: [],
      total: 2,
      items: [minutes, { ...notion, installed: true }],
    }),
    extensions: async () => ({
      offline: false,
      items: [{ kind: "skill", scope: "user", name: "notes", enabled: true, shadowed: false }],
    }),
  });
  expect(ui.getByRole("heading", { name: "Магазин плагинов" })).toBeTruthy();
  expect(button("Все плагины").getAttribute("aria-current")).toBe("page");
  expect(button("Установленные").textContent).toContain("2");
  expect(button("Открыть Итоги встреч").textContent).not.toContain(item.origin);
  expect(button("Открыть Итоги встреч").querySelector(".pl-icon svg")).toBeTruthy();
  await click("Серверы MCP");
  expect(ui.queryByRole("button", { name: "Добавить Итоги встреч" })).toBeNull();
  expect(ui.queryByRole("switch", { name: /notes/ })).toBeNull();
  expect(ui.getByRole("switch", { name: "Notion" })).toBeTruthy();
  await click("Навыки");
  expect(button("Добавить Итоги встреч")).toBeTruthy();
  expect(ui.queryByRole("switch", { name: "Notion" })).toBeNull();
  await click("Установленные");
  expect(ui.queryByRole("button", { name: "Добавить Итоги встреч" })).toBeNull();
  expect(ui.getByRole("switch", { name: /notes/ })).toBeTruthy();
  expect(inspections).toHaveLength(0);
});

test("плюс открывает проверенный навык, запись только после подтверждения", async () => {
  const calls: PluginInspect[] = [];
  const { ui, button, click, changes } = await mount(
    {
      inspectPlugin: async (_, input) => {
        calls.push(input);
        return { ...item, parts: minutes.parts, reviewId: "skill", expiresAt: Date.now() + 1000 };
      },
    },
    minutes,
  );
  await click("Добавить Итоги встреч");
  expect(calls).toEqual([{ scope: "user", source: { kind: "entry", id: minutes.id } }]);
  expect(ui.getByRole("checkbox")).toHaveProperty("checked", true);
  expect(changes).toEqual([]);
  fireEvent.click(ui.getByRole("checkbox"));
  expect(button("Добавить в библиотеку").disabled).toBe(true);
  fireEvent.click(ui.getByRole("checkbox"));
  await click("Добавить в библиотеку");
  expect(changes).toEqual([{ action: "install", reviewId: "skill", parts: ["skill:decisions"] }]);
  expect(button("Установленные").getAttribute("aria-current")).toBe("page");
});

test("похожее имя, незнакомый curated и смешанный состав не дают предвыбор", async () => {
  for (const card of [
    { ...item, parts: minutes.parts },
    { ...minutes, curated: "unknown" },
    minutes,
  ]) {
    const { ui, click, button } = await mount(
      {
        inspectPlugin: async () => ({
          ...item,
          parts: card === minutes ? [...minutes.parts, ...notion.parts] : minutes.parts,
          reviewId: "r",
          expiresAt: Date.now() + 1000,
        }),
      },
      card,
    );
    await click(`Добавить ${card.name}`);
    expect(button("Добавить в библиотеку").disabled).toBe(true);
    for (const box of ui.getAllByRole("checkbox")) expect(box).toHaveProperty("checked", false);
    ui.unmount();
  }
});

test("OAuth из каталога не запускает проверку и не выбирает MCP", async () => {
  let probes = 0;
  const { ui, click, changes } = await mount({
    listPlugins: async () => ({ items: [notion], sources: [], mode: "online", total: 1 }),
    inspectPlugin: async () => ({ ...notion, reviewId: "s", expiresAt: Date.now() + 1000 }),
    probeMcp: async () => {
      probes++;
      return { status: "needs_login", tools: [] };
    },
  });
  await click("Открыть Notion");
  await click("Посмотреть состав");
  expect(ui.getByRole("checkbox")).toHaveProperty("checked", false);
  fireEvent.click(ui.getByRole("checkbox"));
  expect(ui.getByRole("button", { name: "Войти" })).toBeTruthy();
  expect(probes).toBe(0);
  expect(changes).toEqual([]);
});

for (const enabled of [true, false]) {
  test(`переключатель пакета: выбор профиля и подтверждение при enabled=${enabled}`, async () => {
    const profile = { scope: "user", id: "analyst" } as const;
    const { ui, click, changes, previews } = await mount(
      {},
      {
        ...minutes,
        installed: true,
        enabled,
        profiles: enabled ? [profile] : [],
      },
    );
    const toggle = () => ui.getByRole("switch", { name: minutes.name });
    expect(toggle()).toHaveProperty("checked", enabled);
    await act(async () => fireEvent.click(toggle()));
    expect(previews).toHaveLength(0);
    expect(ui.queryByRole("button", { name: "Удалить" })).toBeNull();
    expect(ui.queryByRole("button", { name: "Обновить из файла" })).toBeNull();
    if (!enabled)
      fireEvent.change(ui.getByLabelText("Профиль"), { target: { value: "user:analyst" } });
    await click(enabled ? "Отключить у профиля" : "Включить для профиля");
    expect(previews).toEqual([
      {
        action: enabled ? "disable" : "enable",
        profile,
        id: item.id,
        expectedRevision: item.revision,
      },
    ]);
    expect(changes).toHaveLength(0);
    await click("Подтвердить");
    expect(changes).toEqual(previews);
    expect(document.activeElement).toBe(toggle());
  });
}

test("плюс у сетевого ZIP сначала показывает адрес, загрузка только по запросу", async () => {
  const { ui, click, inspections } = await mount({
    listPlugins: async () => ({
      items: [{ ...item, remoteUrl }],
      mode: "online",
      sources: [],
      total: 1,
    }),
  });
  await click("Добавить Итоги встречи");
  expect(ui.container.textContent).toContain(remoteUrl);
  expect(inspections).toEqual([]);
});

test("отмена быстрого просмотра возвращает фокус на плюс и игнорирует поздний ответ", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<LunaClient["inspectPlugin"]>>>();
  const { ui, click, button, changes } = await mount(
    { inspectPlugin: () => pending.promise },
    minutes,
  );
  await click("Добавить Итоги встреч");
  await click("Отменить просмотр");
  await act(async () =>
    pending.resolve({ ...minutes, reviewId: "late", expiresAt: Date.now() + 1000 }),
  );
  expect(document.activeElement === button("Добавить Итоги встреч")).toBe(true);
  expect(ui.queryByRole("checkbox")).toBeNull();
  expect(changes).toHaveLength(0);
});

test("через карточку сохраняются проектная область и предвыбор только проверенного состава", async () => {
  const calls: PluginInspect[] = [];
  const { ui, click, changes } = await mount(
    {
      inspectPlugin: async (_, input) => {
        calls.push(input);
        return {
          ...minutes,
          scope: input.scope,
          reviewId: "project",
          expiresAt: Date.now() + 1000,
        };
      },
    },
    minutes,
  );
  await click("Открыть Итоги встреч");
  fireEvent.change(ui.getByRole("combobox"), { target: { value: "project" } });
  await click("Посмотреть состав");
  expect(ui.getByRole("checkbox")).toHaveProperty("checked", true);
  expect(calls).toEqual([{ scope: "project", source: { kind: "entry", id: minutes.id } }]);
  await click("Отмена");
  expect(changes).toHaveLength(0);
});

test("до ответа списка проектов и после ошибки недоступная область не предлагается", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<LunaClient["listProjects"]>>>();
  const { ui, click, inspections } = await mount({ listProjects: () => pending.promise }, minutes);
  await click("Открыть Итоги встреч");
  expect(ui.queryByRole("option", { name: "Только этот проект" })).toBeNull();
  await act(async () => pending.reject(new Error("offline")));
  expect(ui.queryByRole("option", { name: "Только этот проект" })).toBeNull();
  await click("Посмотреть состав");
  expect(inspections).toEqual([{ scope: "user", source: { kind: "entry", id: minutes.id } }]);
});

const sameName: [ProfileRef, ProfileRef, ProfileRef] = [
  { scope: "project", id: "abcdef12-0000-4000-8000-0123456789ab" },
  { scope: "project", id: "abcdef12-1111-4000-8000-0123456789ab" },
  { scope: "user", id: "other" },
];

function profileClient(refs: ProfileRef[]): Partial<LunaClient> {
  return {
    profiles: async () => ({
      cards: refs.map((ref) => ({
        record: {
          ref,
          revision: "r",
          spec: {
            name: ref.id === "main" ? "Основной" : "Аналитик",
            target: "inherit" as const,
            instructions: "",
            capabilities: [],
            components: [],
            plugins: [],
            delegates: [],
          },
        },
        recipients: [],
        available: [],
        missing: [],
        blocked: [],
        reviewId: ref.id,
      })),
      components: [],
      providers: [],
      delegates: [],
    }),
    previewPluginChange: async (_, action) => ({
      message: "Изменить доступ",
      issues: [],
      profiles:
        (action.action === "enable" || action.action === "disable") && action.profile
          ? [action.profile]
          : [],
    }),
  };
}

test("после подтверждения сохраняется та же короткая подпись получателя", async () => {
  const profile = { scope: "project", id: "12345678-2222-4000-8000-0123456789ab" } as const;
  const { ui, click } = await mount(
    {
      ...profileClient([profile, sameName[0]]),
      applyPlugin: async () => ({ message: "Готово", profiles: [profile], issues: [] }),
    },
    { ...minutes, installed: true },
  );
  await click("Открыть Итоги встреч");
  const label = "Аналитик · Проектный · 12345678";
  expect(ui.getByRole("option", { name: label })).toBeTruthy();
  fireEvent.change(ui.getByLabelText("Профиль"), { target: { value: `project:${profile.id}` } });
  await click("Включить для профиля");
  expect(ui.container.textContent).toContain(label);
  await click("Подтвердить");
  expect(ui.getByRole("status").textContent).toContain(label);
});

test("одноимённые проектные профили различимы в выборе и обоих подтверждениях даже при совпадении краёв ID", async () => {
  const { ui, click, changes } = await mount(profileClient(sameName), {
    ...minutes,
    installed: true,
  });
  await click("Открыть Итоги встреч");
  const labels = ui
    .getAllByRole("option", { name: /Аналитик.*Проектный/ })
    .map((o) => o.textContent ?? "");
  expect(new Set(labels).size).toBe(2);
  expect(ui.getByRole("option", { name: "Аналитик · Личный" })).toBeTruthy();
  for (const [i, ref] of sameName.slice(0, 2).entries()) {
    fireEvent.change(ui.getByLabelText("Профиль"), { target: { value: `project:${ref.id}` } });
    await click("Включить для профиля");
    expect(ui.container.textContent).toContain(labels[i] ?? "missing");
    expect(ui.container.textContent).not.toContain(labels[1 - i] ?? "");
    if (i === 0) await click("Отмена");
    else await click("Подтвердить");
  }
  expect(changes).toEqual([
    { action: "enable", id: minutes.id, expectedRevision: minutes.revision, profile: sameName[1] },
  ]);
});

test("уже выданный и доступный одноимённые профили сохраняют разные подписи при отзыве", async () => {
  const { ui, click, changes } = await mount(profileClient(sameName), {
    ...minutes,
    installed: true,
    enabled: true,
    profiles: sameName.slice(0, 1),
  });
  await click("Открыть Итоги встреч");
  const granted = ui.getByText(/Аналитик.*Проектный/, { selector: ".ext-row span" }).textContent;
  const available = ui.getByRole("option", { name: /Аналитик.*Проектный/ }).textContent;
  expect(granted).not.toBe(available);
  await click("Отключить у профиля");
  expect(ui.container.textContent).toContain(granted);
  expect(ui.container.textContent).not.toContain(available);
  expect(changes).toEqual([]);
});

test("переключатель подсказывает создать копию специалиста, Основной доступен напрямую", async () => {
  const { ui } = await mount(
    profileClient(
      ["main", "analyst", "developer", "reviewer"].map((id) => ({ scope: "builtin", id })),
    ),
    { ...minutes, installed: true },
  );
  await act(async () => fireEvent.click(ui.getByRole("switch", { name: minutes.name })));
  expect(ui.getAllByRole("option")).toHaveLength(2);
  expect(ui.getByRole("option", { name: "Основной · Встроенный" })).toBeTruthy();
  const hint = ui.getByText(/копию.*Профили агентов/);
  expect(ui.getByRole("combobox", { name: "Профиль" }).getAttribute("aria-describedby")).toBe(
    hint.id,
  );
});

test("Личное: в карточке, по плюсу и при импорте доступна только личная библиотека", async () => {
  Object.defineProperty(window, "luna", {
    configurable: true,
    value: { choosePluginSource: async () => ({ ticket: "local", name: "folder" }) },
  });
  const { ui, click, inspections } = await mount(
    { listProjects: async () => [projectRow("project", "/elsewhere"), projectRow("personal")] },
    { ...minutes, scope: "project" },
  );
  const personalOnly = () => {
    expect(ui.queryByRole("option", { name: "Только этот проект" }) === null).toBe(true);
    expect(ui.getByText("Личная библиотека")).toBeTruthy();
  };
  await click("Открыть Итоги встреч");
  personalOnly();
  await click("Посмотреть состав");
  await click("Отмена");
  await click("Добавить Итоги встреч");
  await click("Отмена");
  await click("Добавить вручную");
  personalOnly();
  await click("Из папки");
  expect(inspections).toEqual([
    { scope: "user", source: { kind: "entry", id: minutes.id } },
    { scope: "user", source: { kind: "entry", id: minutes.id } },
    { scope: "user", source: { kind: "folder", ticket: "local" } },
  ]);
});

test("в изолированной задаче проект доступен и при ручном импорте", async () => {
  Object.defineProperty(window, "luna", {
    configurable: true,
    value: { choosePluginSource: async () => ({ ticket: "local", name: "folder" }) },
  });
  const { ui, click, inspections } = await mount({}, minutes, {
    id: "s",
    workdir: "/slot",
    projectRoot: "/test",
  });
  await click("Добавить вручную");
  fireEvent.change(ui.getByRole("combobox"), { target: { value: "project" } });
  await click("Из папки");
  expect(inspections).toEqual([{ scope: "project", source: { kind: "folder", ticket: "local" } }]);
});

test("отказ в выдаче доступа показывает причину из политики, без тела сетевой ошибки", async () => {
  const detail = "MCP «reports» недоступен в режиме «Без интернета». Отключите его в профиле.";
  const { ui, click } = await mount(
    {
      previewPluginChange: async () => {
        throw new ServerError("PRIVATE", { status: 403, code: "policy_denied", detail });
      },
    },
    { ...item, installed: true },
  );
  await click("Открыть Итоги встречи");
  fireEvent.change(ui.getByLabelText("Профиль"), { target: { value: "user:analyst" } });
  await click("Включить для профиля");
  expect(ui.getByRole("alert").textContent).toContain(detail);
  expect(ui.container.textContent).not.toContain("PRIVATE");
});
