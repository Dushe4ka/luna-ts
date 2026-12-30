import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { AutomationVersion } from "@luna/protocol";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  alive,
  cleanup,
  type E2eEnv,
  launchApp,
  makeEnv,
  makeProfileEnv,
  serverPid,
  stubFolderDialog,
} from "./fixtures.ts";

test("D9.4 · правка общего черновика в Desktop и единственная локальная доставка", async () => {
  const env = await makeEnv();
  delete env.env.LUNA_AUTOMATIONS_V1;
  env.env.LUNA_DB = join(env.root, "acceptance.db");
  try {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    try {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const automations = button("Автоматизации");
      await expect(automations).toBeVisible();
      await automations.focus();
      await page.keyboard.press("Enter");
      await expect(automations).toHaveAttribute("aria-current", "page");
      await expect(page.getByRole("heading", { name: "Автоматизации" })).toBeFocused();
      await expect(page.getByRole("combobox", { name: "Область автоматизаций" })).toBeVisible();
      await expect(button("Создать чат")).toHaveCount(0);
      await expect(button("Новый сценарий")).toBeEnabled();
      await button("К чату").click();
      await stubFolderDialog(app, env.site);
      await page
        .getByRole("navigation", { name: "Проекты" })
        .getByRole("button", { name: "Открыть папку" })
        .click();
      await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
      await button("Новая задача").click();
      await page.getByRole("combobox", { name: "Сообщение для Luna" }).fill("Партия договоров");
      await button("Отправить").click();
      await expect(page.getByText("Ответ Luna: Партия договоров", { exact: true })).toBeVisible();
      const { port, token } = JSON.parse(
        readFileSync(join(env.config, "luna/server.json"), "utf8"),
      );
      const client = new LunaClient({ baseUrl: `http://127.0.0.1:${port}`, token });
      const [chat] = await client.listSessions(env.site);
      if (typeof chat?.id !== "string") throw Error("Нет чата тестового проекта");
      const api = client.automations(chat.id);
      const requests = env.fake.requests();
      const text = "Сводка D9.4 готова";
      const draft = await api.createDraft({
        title: "Договоры",
        requestId: "seed",
        expectedRevision: 0,
        expectedDraftRevision: 0,
        baseVersion: 0,
        content: AutomationVersion.parse({
          schemaVersion: 1,
          settings: {},
          dependencies: [],
          permissions: [],
          graph: {
            nodes: [
              { nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} },
              {
                nodeId: "message",
                type: "notify",
                version: 1,
                config: { target: "chat", text },
                inputs: {},
              },
            ],
            edges: [
              { from: { nodeId: "start", port: "out" }, to: { nodeId: "message", port: "in" } },
            ],
          },
        }),
      });
      const id = draft.automationId;
      await button("Планировщик").click();
      await expect(button("Договоры · Черновик")).toBeVisible();
      await automations.click();
      await expect(button("Планировщик")).not.toHaveAttribute("aria-current", "page");
      await page.getByRole("combobox", { name: "Сценарии из чатов" }).selectOption(chat.id);
      const search = page.getByRole("searchbox", { name: "Поиск сценариев" });
      await search.fill("дого");
      await button("Новый сценарий").click();
      await expect(page.getByText("Добавить первый блок")).toBeVisible();
      await button("К автоматизациям").click();
      await expect(button("Новый сценарий")).toBeFocused();
      await expect(search).toHaveValue("дого");
      await page.getByRole("button", { name: /Договоры.*Черновик/ }).click();
      const title = page.getByLabel("Название сценария", { exact: true });
      await expect(title).toHaveValue("Договоры");
      await button("Конструктор").click();
      await title.fill("Итоги проверки");
      await button("Планировщик").click();
      await expect(button("Продолжить правку")).toBeFocused();
      await page.keyboard.press("Escape");
      await button("Схема").click();
      await expect(title).toHaveValue("Итоги проверки");
      await button("Сохранить черновик").click();
      await expect.poll(async () => (await api.details(id)).draft?.title).toBe("Итоги проверки");
      await button("Проверить и опубликовать").click();
      await expect(page.getByRole("alertdialog", { name: "Опубликовать сценарий?" })).toContainText(
        "Итоги проверки",
      );
      expect(await api.runs(id)).toEqual([]);
      await button("Опубликовать").click();
      await expect.poll(async () => (await api.details(id)).definition.state).toBe("active");
      const { definition } = await api.details(id);
      const input = {
        action: "run",
        expectedRevision: definition.revision,
        requestId: "first",
      } as const;
      const first = await api.action(id, input);
      expect(await api.action(id, input)).toEqual(first);
      await expect.poll(() => api.runs(id)).toMatchObject([{ status: "ok", version: 1 }]);
      expect(await api.versions(id)).toHaveLength(1);
      await button("К чату").click();
      await expect
        .poll(
          async () =>
            (await client.history(chat.id as string, env.site)).filter(
              (i) => i.role === "notice" && i.text === text,
            ).length,
        )
        .toBe(1);

      await expect(page.getByText(text, { exact: true })).toHaveCount(1);
      expect(env.fake.requests()).toBe(requests);
    } finally {
      const pid = serverPid(env);
      await app.close();
      if (pid !== null) await expect.poll(() => alive(pid)).toBe(false);
    }
  } finally {
    await env.fake.close();
    cleanup(env);
  }
});

test("D9.4 · сервер выполняет сценарий после выхода, история открывается без повтора", async () => {
  const env = await makeProfileEnv({ useServerDefault: true });
  env.env.LUNA_AUTOMATIONS_V1 = "1";
  env.env.LUNA_DB = join(env.root, "background.db");
  const switches = [
    "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--proxy-server=socks5://127.0.0.1:0",
  ];
  let firstClose: Promise<void> | undefined;
  let secondPid: number | undefined;
  let desktop: Awaited<ReturnType<typeof launchApp>> | undefined;
  let pid: number | null = null;
  let client: LunaClient | undefined;
  try {
    desktop = await launchApp(env, switches);
    await desktop.page.getByRole("button", { name: "Автоматизации", exact: true }).click();
    await expect(desktop.page.getByRole("button", { name: "Новый сценарий" })).toBeVisible();
    pid = serverPid(env);
    if (!pid) throw Error("Нет сервера временного профиля");
    const { port, token } = JSON.parse(readFileSync(join(env.config, "luna/server.json"), "utf8"));
    client = new LunaClient({ baseUrl: `http://127.0.0.1:${port}`, token });
    const scope = await client.automationScope({ kind: "personal" });
    const api = client.automations(scope.sessionId);
    const draft = await api.createDraft({
      requestId: "create",
      expectedRevision: 0,
      expectedDraftRevision: 0,
      baseVersion: 0,
      title: "Локальная сводка",
      content: AutomationVersion.parse({
        schemaVersion: 1,
        settings: {},
        permissions: [],
        dependencies: [],
        graph: {
          nodes: [
            { type: "manual", nodeId: "start", version: 1, config: {}, inputs: {} },
            { type: "log", nodeId: "result", version: 1, config: { text: "Готово" }, inputs: {} },
          ],
          edges: [{ from: { nodeId: "start" }, to: { nodeId: "result" } }],
        },
      }),
    });
    const id = draft.automationId;
    await api.publish(draft.draftId, {
      automationId: id,
      baseVersion: 0,
      expectedRevision: draft.definitionRevision,
      expectedDraftRevision: draft.revision,
      requestId: "publish",
      confirmed: true,
    });
    const revision = (await api.details(id)).definition.revision;
    const appPid = await desktop.app.evaluate(() => process.pid);
    // На Windows close() может ждать завершения фонового процесса.
    firstClose = desktop.app.close();
    void firstClose.catch(() => {});
    desktop = undefined;
    await expect.poll(() => alive(appPid)).toBe(false);
    expect(alive(pid)).toBe(true);
    expect(await api.runs(id)).toEqual([]);
    const run = { action: "run", expectedRevision: revision, requestId: "run" } as const;
    const result = await api.action(id, run);
    await expect.poll(() => api.runs(id)).toMatchObject([{ status: "ok", version: 1 }]);
    desktop = await launchApp(env, switches);
    secondPid = await desktop.app.evaluate(() => process.pid);
    const { page } = desktop;
    await page.getByRole("button", { name: "Автоматизации", exact: true }).click();
    expect(serverPid(env)).toBe(pid);
    await page.getByRole("button", { name: /^Локальная сводка/ }).click();
    await page.getByLabel("Ещё", { exact: true }).click();
    await page.getByRole("tab", { name: "Запуски" }).click();
    await expect(page.getByRole("button", { name: /Успешно · версия 1/ })).toBeVisible();
    expect(await api.action(id, run)).toEqual(result);
    expect(await api.runs(id)).toHaveLength(1);
    expect(env.fake.requests()).toBe(0);
    expect(env.peer.requests()).toBe(0);
  } finally {
    const lastClose = desktop?.app.close();
    void lastClose?.catch(() => {});
    try {
      await client?.close();
      // Не даём второму окну перезапустить сервер при разрыве связи.
      // На Windows само обещание close может ждать остановки сервера.
      const closing = secondPid;
      if (closing) await expect.poll(() => alive(closing)).toBe(false);
    } finally {
      try {
        const current = serverPid(env);
        if (current && (!pid || current === pid) && alive(current)) process.kill(current);
        await Promise.all([firstClose, lastClose]);
      } finally {
        await env.dispose();
      }
    }
  }
});

test("D9.4 · шаблон без чата, публикация, адрес формы и запись без обращения к модели", async () => {
  const env = await makeEnv();
  env.env.LUNA_AUTOMATIONS_V1 = "1";
  env.env.LUNA_DB = join(env.root, "standalone.db");
  try {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    try {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await button("Автоматизации").click();
      await button("Новый сценарий").click();
      await button("Выбрать из шаблонов").click();
      await page.getByLabel("Без сети и модели").check();
      await expect(page.getByRole("button", { name: /^Релизы OpenAI/ })).toHaveCount(0);
      await page.getByRole("button", { name: /^Заявки с сайта/ }).click();
      const title = page.getByLabel("Название сценария", { exact: true });
      await expect(title).toHaveValue("Заявки с сайта");
      await button("Настроить Новая заявка").click();
      await expect(page.getByLabel("Обязательные поля")).toHaveValue("email, name, message");
      await button("Закрыть настройки шага").click();
      await button("Сохранить черновик").click();
      await button("Проверить и опубликовать").click();
      await button("Опубликовать").click();
      await page.getByRole("button", { name: /^Заявки с сайта/ }).click();
      await button("Настроить Новая заявка").click();
      await button("Создать адрес").click();
      const url = await page.getByLabel("Локальный адрес", { exact: true }).inputValue();
      expect(url.startsWith("http://127.0.0.1:")).toBeTruthy();
      const popup = app.waitForEvent("window");
      await app.evaluate(({ BrowserWindow }, address) => {
        const form = new BrowserWindow({
          show: false,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
        });
        void form.loadURL(address);
      }, url);
      const form = await popup;
      await form.locator('input[name="email"]').fill("user@example.org");
      await form.locator('input[name="name"]').fill("Анна");
      await form.locator('input[name="message"]').fill("Проверка");
      await form.getByRole("button", { name: "Отправить" }).click();
      await expect(form.getByText("Ответ получен.")).toBeVisible();
      await form.close();
      await button("Отключить приём").click();
      await button("Закрыть настройки шага").click();
      await page.getByLabel("Ещё", { exact: true }).click();
      await button("Таблицы").click();
      await page.getByText("Заявки", { exact: true }).first().click({ timeout: 5000 });
      await expect(page.getByText("user@example.org", { exact: true }).first()).toBeVisible();
      expect(env.fake.requests()).toBe(0);
    } finally {
      await app.close();
    }
  } finally {
    await env.fake.close();
    cleanup(env);
  }
});

test("D9.4 · двойная доставка вебхука и исправление заказа в Desktop", async () => {
  const env = await makeEnv();
  env.env.LUNA_AUTOMATIONS_V1 = "1";
  env.env.LUNA_DB = join(env.root, "order.db");
  try {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    try {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await button("Автоматизации").click();
      await button("Новый сценарий").click();
      await button("Выбрать из шаблонов").click();
      await page.getByRole("button", { name: /^Заказ с согласованием/ }).click();
      await expect(page.getByLabel("Название сценария", { exact: true })).toHaveValue(
        "Заказ с согласованием",
      );
      await button("Настроить Проверить сумму").click();
      if (process.env.LUNA_AUTOMATION_SHOTS)
        await page.screenshot({
          path: join(process.env.LUNA_AUTOMATION_SHOTS, "Luna-Desktop-Order.png"),
        });
      await button("Закрыть настройки шага").click();
      await button("Сохранить черновик").click();
      await button("Проверить и опубликовать").click();
      await button("Опубликовать").click();
      await page.getByRole("button", { name: /^Заказ с согласованием/ }).click();
      await button("Настроить Входящий заказ").click();
      await button("Создать адрес").click();
      const url = await page.getByLabel("Локальный адрес", { exact: true }).inputValue();
      expect(url.startsWith("http://127.0.0.1:")).toBeTruthy();
      const submit = () =>
        fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: "D-123", amount: 15 }),
        });
      expect((await Promise.all([submit(), submit()])).map((r) => r.status).sort()).toEqual([
        200, 202,
      ]);
      await button("Закрыть настройки шага").click();
      await page.getByText("На согласовании · 1", { exact: true }).click({ timeout: 6500 });
      const amount = page.getByRole("textbox", { name: "amount", exact: true });
      await expect(amount).toHaveValue("15", { timeout: 5000 });
      await amount.fill("42");
      await button("Одобрить с правками").click();
      await expect(amount).toHaveCount(0);
      await page.getByLabel("Ещё", { exact: true }).click();
      await button("Таблицы").click();
      await page.getByText("Заказы", { exact: true }).first().click({ timeout: 5000 });
      await expect(page.getByText("D-123", { exact: true })).toHaveCount(1);
      await expect(page.getByText("42", { exact: true }).first()).toBeVisible();
      expect(env.fake.requests()).toBe(0);
    } finally {
      await app.close();
    }
  } finally {
    await env.fake.close();
    cleanup(env);
  }
});

test("D9.4 · меню блока, удаление события и отмена без изменений на сервере", async () => {
  const env = await makeEnv();
  env.env.LUNA_AUTOMATIONS_V1 = "1";
  env.env.LUNA_DB = join(env.root, "menu.db");
  try {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    try {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const event = button("Настроить Входящий заказ");
      const menu = page.getByRole("menu", { name: "Действия с блоком «Входящий заказ»" });
      const shots = process.env.LUNA_AUTOMATION_SHOTS;
      async function shot(file: string) {
        if (shots)
          await page.screenshot({ path: join(shots, file), scale: "css", animations: "disabled" });
      }
      await button("Автоматизации").click();
      await button("Новый сценарий").click();
      await button("Выбрать из шаблонов").click();
      await page.getByRole("button", { name: /^Заказ с согласованием/ }).click();
      await event.hover();
      await expect(button("Удалить шаг «Входящий заказ»")).toHaveCSS("pointer-events", "auto");
      await event.click({ button: "right" });
      await expect(menu).toBeVisible();
      await shot("menu.png");
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(event).toBeFocused();
      await button("Действия с шагом «Входящий заказ»").click();
      await menu.getByRole("menuitem", { name: "Переименовать" }).click();
      const name = page.getByLabel("Название шага", { exact: true });
      await expect(name).toBeFocused();
      await page.keyboard.press("Backspace");
      await expect(name).toHaveValue("");
      await name.fill("Входящий заказ");
      await event.click();
      await expect(event).toBeFocused();
      await page.keyboard.press("Backspace");
      await expect(event).toHaveCount(0);
      await shot("removed.png");
      await expect(button("Настроить Проверить сумму")).toBeVisible();
      await button("Вернуть").click();
      await expect(event).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(name).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(event).toBeFocused();
      await event.hover();
      await button("Удалить шаг «Входящий заказ»").click();
      await expect(event).toHaveCount(0);
      await expect(button("Вернуть")).toBeFocused();
      await page.keyboard.press("ControlOrMeta+z");
      await expect(event).toBeFocused();
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await expect(button("Выбрать событие")).toBeFocused();
      await page.keyboard.press("ControlOrMeta+z");
      await expect(event).toBeFocused();
      await page.getByRole("switch", { name: "Тёмная тема" }).click();
      await event.focus();
      await page.keyboard.press("ArrowUp");
      await page.keyboard.press("Shift+F10");
      await expect(menu).toBeVisible();
      await shot("menu-dark.png");
      await page.keyboard.press("Delete");
      await expect(event).toHaveCount(0);
      await button("Вернуть").click();
      await expect(event).toBeFocused();
      await button("Шаги").click();
      await page.setViewportSize({ width: 610, height: 620 });
      await event.click();
      await expect(button("Закрыть настройки шага")).toBeInViewport({ ratio: 1 });
      await shot("narrow.png");
      await button("Закрыть настройки шага").click();
      await expect(event).toBeFocused();
      await event.click({ button: "right" });
      await expect(menu).toBeInViewport({ ratio: 1 });
      await shot("menu-list.png");
      await menu.getByRole("menuitem", { name: "Удалить шаг" }).click();
      await expect(event).toHaveCount(0);
      await button("Вернуть").click();
      await expect(event).toBeFocused();
      expect(env.fake.requests()).toBe(0);
    } finally {
      await app.close();
    }
  } finally {
    await env.fake.close();
    cleanup(env);
  }
});

test("D9.4 · панели у блока и справа, развилка на примере без сети", async () => {
  const env = await makeEnv();
  env.env.LUNA_AUTOMATIONS_V1 = "1";
  env.env.LUNA_DB = join(env.root, "panels.db");
  try {
    appendFileSync(join(env.config, "luna/config.toml"), "\n[network]\noffline = true\n");
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    try {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const shots = process.env.LUNA_AUTOMATION_SHOTS;
      async function shot(file: string) {
        if (shots)
          await page.screenshot({ path: join(shots, file), scale: "css", animations: "disabled" });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole("switch", { name: "Тёмная тема" }).click();
      await button("Автоматизации").click();
      await button("Новый сценарий").click();
      await button("Выбрать из шаблонов").click();
      await page.getByRole("checkbox", { name: "Без сети и модели" }).check();
      await page.getByRole("button", { name: /^Сумма договора/ }).click();
      await expect(button("Настройки у блока")).toHaveAttribute("aria-pressed", "true");
      const node = button("Настроить Условие");
      await shot("before.png");
      await node.click();
      const sample = page.getByLabel("Число для примера");
      const route = page.getByRole("status", { name: "Маршрут на примере" });
      await shot("form.png");
      await sample.fill("720000");
      await expect(route).toContainText("Согласовать");
      await shot("near.png");
      const panel = page.locator(".ae-inspector");
      const pos = await panel.boundingBox();
      const at = await node.boundingBox();
      expect((pos?.x ?? 0) + (pos?.width ?? 0)).toBeLessThan(at?.x ?? 0);
      await sample.fill("500000");
      await expect(route).toContainText("В таблицу");
      await button("Все настройки справа").click();
      await expect(button("Настройки справа")).toHaveAttribute("aria-pressed", "true");
      await expect(sample).toHaveValue("500000");
      await shot("side.png");
      await page.getByRole("slider", { name: "Порог сравнения" }).press("ArrowLeft");
      await expect(route).toContainText("Согласовать");
      await button("Закрыть настройки шага").click();
      await node.click();
      await expect(button("Настройки справа")).toHaveAttribute("aria-pressed", "true");
      await expect(panel).toBeVisible();
      await button("Настройки у блока").click();
      await page.setViewportSize({ width: 1060, height: 768 });
      await sample.fill("300000");
      await expect(route).toContainText("В таблицу");
      await shot("small.png");
      const threshold = panel.getByLabel("Порог", { exact: true });
      await threshold.fill("-");
      await button("Сохранить черновик").click();
      await expect(page.getByText("Сначала примените изменения в условии.")).toBeVisible();
      await button("Закрыть настройки шага").click();
      await button("Продолжить правку").click();
      await expect(threshold).toHaveValue("-");
      await threshold.fill("650000");
      await button("Закрыть настройки шага").click();
      await page.setViewportSize({ width: 1440, height: 900 });
      await button("Вставить между step2 и step3").click();
      await shot("insert.png");
      await button("Пауза").click();
      await expect(button("Настроить Подождать")).toBeFocused();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
      await expect(button("Настроить Подождать")).toHaveCount(0);
      await expect(button("Настроить Найти сумму")).toBeFocused();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+Shift+z");
      await expect(button("Настроить Подождать")).toBeFocused();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
      await expect(panel).toHaveCount(0);
      await button("Сохранить черновик").click();
      await expect(page.getByText("Черновик сохранён")).toBeVisible();
      await button("К автоматизациям").click();
      await page.getByRole("button", { name: /^Сумма договора/ }).click();
      await node.click();
      await expect(threshold).toHaveValue("650000");
      await page.emulateMedia({ reducedMotion: "reduce" });
      const beforeMove = await panel.boundingBox();
      await node.press("ArrowRight");
      await expect
        .poll(async () => (await panel.boundingBox())?.x)
        .toBeGreaterThan(beforeMove?.x ?? 0);
      await node.press("ArrowLeft");
      await expect
        .poll(async () => (await panel.boundingBox())?.x)
        .toBeCloseTo(beforeMove?.x ?? 0, 0);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await button("Проверить").click();
      const file = page.getByLabel("Договор для пробы");
      await expect(file).toHaveValue("0");
      await shot("trial-start.png");
      const conditionBox = await node.boundingBox();
      const branchBox = await button("Настроить Согласовать").boundingBox();
      expect((conditionBox?.x ?? 0) + (conditionBox?.width ?? 0)).toBeLessThan(branchBox?.x ?? 0);
      await button("Пройти схему").click();
      const results = page.getByRole("list", { name: "Результаты шагов" });
      await expect(results).toContainText("Согласовать");
      await expect(page.locator('.ae-cell[data-route="done"]')).toHaveCount(4);
      await shot("trial.png");
      await button("Другой пример").click();
      await file.selectOption("1");
      await button("Пройти схему").click();
      await expect(results).toContainText("В таблицу");
      await button("Другой пример").click();
      await file.selectOption("3");
      await button("Пройти схему").click();
      await expect(page.getByRole("alert")).toContainText("В скане нет текста");
      await shot("scan.png");
      await button("Проверить").click();
      await node.click();
      await page.getByRole("switch", { name: "Тёмная тема" }).click();
      await shot("light.png");
      expect(env.fake.requests()).toBe(0);
    } finally {
      await app.close();
    }
  } finally {
    await env.fake.close();
    cleanup(env);
  }
});

test("D9.4 · вопрос, карточка в чате и черновик проекта без запуска", async () => {
  const env = await makeEnv();
  env.env.LUNA_AUTOMATIONS_V1 = "1";
  env.env.LUNA_DB = join(env.root, "chat-suggestion.db");
  try {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    try {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const composer = page.getByRole("combobox", { name: "Сообщение для Luna" });
      await stubFolderDialog(app, env.site);
      await page
        .getByRole("navigation", { name: "Проекты" })
        .getByRole("button", { name: "Открыть папку" })
        .click();
      await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
      await button("Новая задача").click();
      await composer.fill("Уточни формат D9.4");
      await button("Отправить").click();
      await page.getByLabel("Свой ответ").fill("Markdown");
      await page.getByLabel("Свой ответ").press("Enter");
      await expect(page.getByText("Подготовлю Markdown.", { exact: true })).toBeVisible();
      await composer.fill("Автоматизируй проверку документов D9.4");
      await button("Отправить").click();
      await button("Входящие").click();
      const card = page.getByRole("button", { name: /Разбор документов/ });
      await expect(card).toHaveCount(1);
      await card.click();
      const folder = page.getByLabel(/Папка · Новый PDF/);
      await folder.fill("Новые");
      await page.keyboard.press("Escape");
      await expect(folder).toHaveCount(0);
      await card.click();
      await expect(folder).toHaveValue("Входящие");
      await folder.fill("Договоры");
      await button("Открыть в редакторе").click();
      await expect(page.getByLabel("Название сценария")).toHaveValue("Разбор документов");
      if (process.platform === "darwin")
        expect((await page.locator(".ae-header").boundingBox())?.y).toBeLessThan(6);
      await button("В чат").click();
      await card.click();
      await expect(page.getByLabel("Название сценария")).toHaveValue("Разбор документов");
      const { port, token } = JSON.parse(
        readFileSync(join(env.config, "luna/server.json"), "utf8"),
      );
      const client = new LunaClient({ baseUrl: `http://127.0.0.1:${port}`, token });
      const scope = await client.automationScope({ kind: "project", workdir: env.site });
      const api = client.automations(scope.sessionId);
      const list = await api.snapshot();
      expect(list.items).toHaveLength(1);
      const id = list.items[0]?.automationId;
      if (!id) throw Error("Нет черновика");
      const { draft, published } = await api.details(id);
      expect(published).toBeNull();
      expect(draft?.content.graph.nodes[0]?.config.folder).toBe("Договоры");
      expect(draft?.content.graph.nodes[1]?.config.recipient).toBeDefined();
    } finally {
      await app.close();
    }
  } finally {
    await env.fake.close();
    cleanup(env);
  }
});

const journalPrompt = "Подготовь схему журнала D9.4";

function assistantPanel(page: Page, env: E2eEnv) {
  const panel = page.getByRole("complementary", { name: "С Луной", exact: true });
  const button = (name: string) => panel.getByRole("button", { name, exact: true });
  const input = panel.getByRole("textbox", { name: /^(Сообщение Луне|Свой ответ)$/ });
  const title = page.getByLabel("Название сценария", { exact: true });
  const step = page.getByRole("button", { name: "Настроить Записать в журнал", exact: true });
  const shots = process.env.LUNA_AUTOMATION_SHOTS;
  async function shot(name: string) {
    if (shots)
      await page.screenshot({
        path: join(shots, `assistant-${name}.png`),
        scale: "css",
        animations: "disabled",
      });
  }
  return { page, env, panel, button, input, title, step, shot };
}

const assistantTest = test.extend<{
  dialogue: ReturnType<typeof assistantPanel>;
  access: "auto" | "full";
}>({
  // Даже автоматическое подтверждение обычных правок не даёт полного доступа к схеме.
  access: "auto",
  dialogue: async ({ access }, use) => {
    const env = await makeEnv();
    env.env.LUNA_AUTOMATIONS_V1 = "1";
    env.env.LUNA_DB = join(env.root, "assistant.db");
    try {
      appendFileSync(
        join(env.config, "luna/config.toml"),
        `\n[network]\noffline = true\n[agent]\naccess = "${access}"\n`,
      );
      const { app, page } = await launchApp(env, [
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--proxy-server=socks5://127.0.0.1:0",
      ]);
      try {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.getByRole("button", { name: "Автоматизации", exact: true }).click();
        await page.getByRole("button", { name: "Собрать с Луной", exact: true }).click();
        const dialogue = assistantPanel(page, env);
        await expect(dialogue.input).toBeFocused();
        await use(dialogue);
      } finally {
        await app.close();
      }
    } finally {
      await env.fake.close();
      cleanup(env);
    }
  },
});

assistantTest("D9.4 · обрыв связи не закрывает холст и диалог", async ({ dialogue }) => {
  const { page, panel, input, shot, env } = dialogue;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("К автоматизациям").click();
  await button("К чату").click();
  const theme = page.getByRole("switch", { name: "Тёмная тема" });
  if ((await theme.getAttribute("aria-checked")) !== "true") await theme.click();
  // Управляем только подпиской и чтением снимка этого тестового профиля.
  const drop = Promise.withResolvers<void>();
  let offline = false;
  await page.route(
    /\/automations\/events\?after=/,
    async (route) => {
      await drop.promise;
      await route.abort();
    },
    { times: 1 },
  );
  await page.route(/\/automations$/, (route) => (offline ? route.abort() : route.continue()));
  await button("Автоматизации").click();
  await button("Собрать с Луной").click();
  await expect(input).toBeFocused();
  const text = "Проверь счета";
  await input.fill(text);
  const retry = button("Восстановить связь");
  const send = panel.getByRole("button", { name: "Отправить", exact: true });
  await expect(send).toBeEnabled();
  offline = true;
  drop.resolve();
  await expect(send).toBeDisabled();
  await expect(input).toBeFocused();
  await expect(retry).toHaveCount(0);
  await expect(retry).toBeVisible();
  await expect(input).toHaveValue(text);
  await expect(button("Выбрать событие")).toBeVisible();
  await input.press("Enter");
  await expect(input).toHaveValue(text);
  await expectNoOverflow(page.locator(".ae-header"));
  await shot("reconnect");
  await page.setViewportSize({ width: 940, height: 700 });
  await expectNoOverflow(page.locator(".ae-header"));
  await expect(input).toBeFocused();
  await shot("reconnect-narrow");
  offline = false;
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(input).toHaveValue(text);
  await expect(send).toBeEnabled();
  expect(env.fake.calls()).toBe(0);
});

async function expectNoOverflow(locator: Locator) {
  await expect
    .poll(() =>
      locator.evaluate((node) => {
        const el = node as unknown as { scrollWidth: number; clientWidth: number };
        return el.scrollWidth - el.clientWidth;
      }),
    )
    .toBe(0);
}

assistantTest(
  "D9.4 · С Луной · каталог у поля, разворот и возврат фокуса",
  async ({ dialogue }) => {
    const { page, env, panel, button, input, shot } = dialogue;
    const opener = page.getByRole("button", { name: "С Луной", exact: true });
    const actions = button("Действия и примеры");
    const blocks = button("Доступные блоки");
    const local = button("Локальные инструменты");
    const draft = "Проверяй договоры из папки «Входящие»";
    await input.fill(draft);
    await expect(panel).not.toContainClass("is-expanded");
    await expect
      .poll(async () => {
        const [canvasButton, side] = await Promise.all([opener.boundingBox(), panel.boundingBox()]);
        return canvasButton && side && canvasButton.x + canvasButton.width <= side.x;
      })
      .toBe(true);
    await expect(blocks).toBeHidden();
    await expect(local).toBeHidden();
    await actions.click();
    await expect(blocks).toBeVisible();
    await expect(local).toBeVisible();
    await shot("actions");
    await blocks.click();
    const search = panel.getByRole("searchbox", { name: "Поиск доступных блоков" });
    const catalog = panel.getByRole("list", { name: "Блоки каталога" });
    await expect(search).toBeFocused();
    await expect(catalog).toContainText("Вручную");
    await search.fill("журнал");
    await expect(catalog).toContainText("Записать в журнал");
    await expect(catalog).not.toContainText("Вручную");
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(search).toBeHidden();
    await expect(input).toBeFocused();
    await actions.click();
    await local.click();
    await expect(button("К диалогу")).toBeFocused();
    await expect(button("Выбрать первое событие")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(button("Выбрать первое событие")).toBeHidden();
    await expect(input).toBeFocused();

    const side = await panel.boundingBox();
    if (!side) throw Error("Боковая панель не видна");
    await button("Развернуть диалог").click();
    await expect(panel).toContainClass("is-expanded");
    await expect.poll(async () => (await panel.boundingBox())?.width).toBeGreaterThan(side.width);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(draft);
    await button("К схеме").click();
    await expect(panel).not.toContainClass("is-expanded");
    await expect(button("Развернуть диалог")).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(draft);
    await button("Закрыть панель").click();
    await expect(panel).toBeHidden();
    await expect(opener).toBeFocused();
    expect(env.fake.requests()).toBe(0);
  },
);

assistantTest(
  "D9.4 · С Луной · ввод во время ответа, быстрый выбор и ручное применение",
  async ({ dialogue }) => {
    const { page, env, panel, input, button, title, step, shot } = dialogue;
    const original = await title.inputValue();
    const next = "Добавь ещё один шаг";
    const gate = env.fake.hold(journalPrompt);
    try {
      await input.fill(journalPrompt);
      await button("Отправить").click();
      await expect.poll(() => env.fake.inFlight()).toBe(1);
      await expect(panel.getByRole("log")).toContainText(journalPrompt);
      await expect(input).toHaveValue("");
      await expect(input).toBeEditable();
      await expect(input).toBeFocused();
      await page.keyboard.insertText(next);
      await page.keyboard.press("Enter");
      await expect(input).toHaveValue(next);
      await expect(button("Остановить запрос")).toBeVisible();
      expect(env.fake.calls()).toBe(1);
      await shot("waiting");
    } finally {
      gate.open();
    }
    await expect(button("Вручную")).toBeVisible();
    await expect(input).toHaveValue(next);
    await expect(input).toBeFocused();
    expect(env.fake.calls()).toBe(1);
    await shot("panel");
    await button("Вручную").click();
    await expect(panel.getByText("Проверьте шаги.", { exact: true })).toBeVisible();
    await expect(input).toHaveValue(next);
    await expect(input).toBeFocused();
    expect(env.fake.calls()).toBe(2);
    await expect(title).toHaveValue(original);
    await expect(step).toHaveCount(0);
    await expect(button("Добавить на холст")).toBeVisible();
    await shot("proposal");
    await button("Добавить на холст").click();
    await expect(title).toHaveValue("Мой журнал");
    await expect(step).toBeVisible();
    await button("Отменить изменения Луны").click();
    await expect(title).toHaveValue(original);
    await expect(step).toHaveCount(0);
  },
);

assistantTest(
  "D9.4 · С Луной · несколько вариантов одним сообщением в узком окне",
  async ({ dialogue }) => {
    const { page, env, panel, input, button, shot } = dialogue;
    const prompt = `Выбери поля журнала D9.4 для ${"договор_".repeat(14)}2026.pdf`;
    await input.fill(prompt);
    await input.press("Enter");
    await expect(button("Номер договора")).toBeVisible();
    await button("Развернуть диалог").click();
    await expect(panel).toContainClass("is-expanded");
    await expect(panel.getByText(prompt, { exact: true })).toBeVisible();
    await expect(input).toBeFocused();
    await shot("dialogue");
    await page.setViewportSize({ width: 610, height: 620 });
    await button("Номер договора").click();
    await button("Сумма").click();
    await expect(button("Номер договора")).toHaveAttribute("aria-pressed", "true");
    await expect(button("Сумма")).toHaveAttribute("aria-pressed", "true");
    await expect(button("Отправить")).toBeEnabled();
    await expectNoOverflow(page.locator("html"));
    await expectNoOverflow(panel);
    await expectNoOverflow(panel.getByRole("log"));
    await expect(input).toBeInViewport({ ratio: 1 });
    await expect(button("Отправить")).toBeInViewport({ ratio: 1 });
    await shot("narrow");
    expect(env.fake.calls()).toBe(1);
    await button("Отправить").click();
    const reply = panel.getByText(/^Поля журнала:/);
    await expect(reply).toContainText("Номер договора");
    await expect(reply).toContainText("Сумма");
    await expect(reply).not.toContainText("Дата подписания");
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();
    expect(env.fake.calls()).toBe(2);
  },
);

assistantTest.describe("D9.4 · С Луной · полный доступ", () => {
  assistantTest.use({ access: "full" });

  assistantTest(
    "первое сохранение и автоматическое восстановление не сбрасывают ввод и не повторяют POST",
    async ({ dialogue }) => {
      const { env, page, input, title, step, button } = dialogue;
      await input.fill(journalPrompt);
      await input.press("Enter");
      await button("Вручную").click();
      await expect(step).toBeVisible();
      const next = "Измени название шага";
      await input.fill(next);
      let writes = 0;
      let offline = true;
      await page.route(/\/automations\/drafts$/, (route) => {
        if (route.request().method() === "POST") writes++;
        return route.continue();
      });
      await page.route(/\/automations$/, (route) =>
        offline && writes ? route.fulfill({ status: 503 }) : route.continue(),
      );
      const save = page.getByRole("button", { name: "Сохранить черновик", exact: true });
      await save.click();
      const connection = page.getByText("Восстанавливаю связь…", { exact: true });
      await expect(connection).toBeVisible();
      await expect(input).toHaveValue(next);
      await expect(save).toBeDisabled();
      await input.focus();
      offline = false;
      await expect(connection).toHaveCount(0, { timeout: 8000 });
      await expect(input).toBeFocused();
      await expect(input).toHaveValue(next);
      await expect(title).toHaveValue("Мой журнал");
      await expect(step).toBeVisible();
      await expect(save).toBeEnabled();
      expect(writes).toBe(1);
      expect(env.fake.calls()).toBe(2);
    },
  );

  assistantTest(
    "закрытый контур · выбор местного канала в развёрнутом диалоге",
    async ({ dialogue }) => {
      const { page, button, panel, input, shot, title, env } = dialogue;
      const theme = page.getByRole("switch", { name: "Тёмная тема" });
      if ((await theme.getAttribute("aria-checked")) !== "true") await theme.click();
      await expect(theme).toHaveAttribute("aria-checked", "true");
      await input.fill(
        "Следи за новыми PDF в папке «Договоры». Если сумма больше 500 000 рублей, сообщи в Telegram.",
      );
      await input.press("Enter");
      await expect(button("В Luna")).toBeVisible();
      await expect(button("Telegram")).toHaveCount(0);
      await expect(input).toHaveValue("");
      await shot("contracts");
      await button("Развернуть диалог").click();
      await expect(button("В Luna")).toBeVisible();
      await shot("contracts-wide");
      await button("В Luna").click();
      await expect(title).toHaveValue("Проверка договоров");
      await expect(panel.getByText("Применено к черновику")).toBeVisible();
      await expect(panel.getByText(/Перед включением выберите получателя/)).toBeVisible();
      await button("К схеме").click();
      await expect(page.getByLabel("Настроить Новый PDF", { exact: true })).toBeVisible();
      await expectNoOverflow(panel);
      await shot("contracts-applied");
      await button("Отменить изменения Луны").click();
      await expect(page.getByLabel("Настроить Новый PDF", { exact: true })).toHaveCount(0);
      expect(env.fake.calls()).toBe(2);
    },
  );

  assistantTest(
    "схема меняется без подтверждения и не сохраняется на сервере",
    async ({ dialogue }) => {
      const { env, input, title, step, button, shot } = dialogue;
      const original = await title.inputValue();
      const { port, token } = JSON.parse(
        readFileSync(join(env.config, "luna/server.json"), "utf8"),
      );
      const client = new LunaClient({ baseUrl: `http://127.0.0.1:${port}`, token });
      try {
        const scope = await client.automationScope({ kind: "personal" });
        const api = client.automations(scope.sessionId);
        await input.fill(journalPrompt);
        await input.press("Enter");
        await button("Вручную").click();
        await expect(title).toHaveValue("Мой журнал");
        await expect(step).toBeVisible();
        await expect(button("Добавить на холст")).toBeHidden();
        await expect(button("Отменить изменения Луны")).toBeVisible();
        await expect(input).toBeFocused();
        expect((await api.snapshot()).items).toEqual([]);
        await shot("applied");
        await button("Отменить изменения Луны").click();
        await expect(title).toHaveValue(original);
        await expect(step).toHaveCount(0);
        await expect(input).toBeFocused();
        expect(env.fake.calls()).toBe(2);
      } finally {
        await client.close();
      }
    },
  );

  assistantTest(
    "отзыв полного доступа после ответа возвращает предпросмотр",
    async ({ dialogue }) => {
      const { env, page, input, title, step, button } = dialogue;
      const original = await title.inputValue();
      const { port, token } = JSON.parse(
        readFileSync(join(env.config, "luna/server.json"), "utf8"),
      );
      const client = new LunaClient({ baseUrl: `http://127.0.0.1:${port}`, token });
      let revoked = false;
      try {
        await page.route(/\/automations\/assist\/access$/, async (route) => {
          if (route.request().method() === "GET") {
            await client.patchSettings({ access: "ask" });
            revoked = true;
          }
          await route.continue();
        });
        await input.fill(journalPrompt);
        await input.press("Enter");
        await button("Вручную").click();
        await expect(button("Добавить на холст")).toBeVisible();
        expect(revoked).toBe(true);
        await expect(title).toHaveValue(original);
        await expect(step).toHaveCount(0);
        expect(env.fake.calls()).toBe(2);
      } finally {
        await client.close();
      }
    },
  );

  assistantTest("запоздалое предложение не затирает правку пользователя", async ({ dialogue }) => {
    const { env, input, button, title, step } = dialogue;
    await input.fill(journalPrompt);
    await input.press("Enter");
    await expect(button("Вручную")).toBeVisible();
    const gate = env.fake.hold("Вручную");
    try {
      await button("Вручную").click();
      await expect.poll(() => env.fake.inFlight()).toBe(1);
      await title.fill("Свой журнал");
    } finally {
      gate.open();
    }
    await expect(button("Пересобрать")).toBeVisible();
    await expect(title).toHaveValue("Свой журнал");
    await expect(title).toBeFocused();
    await expect(step).toHaveCount(0);
    await expect(button("Отменить изменения Луны")).toBeHidden();
  });
});
