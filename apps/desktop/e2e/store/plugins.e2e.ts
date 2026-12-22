import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, test } from "@playwright/test";
import {
  APP_DIR,
  alive,
  cleanup,
  launchApp,
  makeEnv,
  makeProfileEnv,
  serverPid,
  stubFolderDialog,
} from "../fixtures.ts";

// У карточки aria-label включает название плагина. Проверяем именно надпись на кнопке.
const button = (scope: Locator, text: RegExp) =>
  scope.getByRole("button").filter({ hasText: text });

test("D7.2 · магазин офлайн: Разбор логов, доступ основному профилю и черновик", async () => {
  const env = await makeProfileEnv();
  try {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    const external: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (/^(https?|wss?):$/.test(url.protocol) && url.hostname !== "127.0.0.1")
        external.push(url.hostname);
    });
    try {
      const rail = page.getByRole("navigation", { name: "Проекты" });
      await expect(rail).toBeVisible({ timeout: 30000 });
      expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(env.appData);
      await stubFolderDialog(app, env.site);
      await rail.getByRole("button", { name: "Открыть папку" }).click();
      await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
      await page.getByRole("button", { name: "Новая задача", exact: true }).click();
      await expect(page.locator(".status-line__offline")).toHaveText("Офлайн");
      const draft = page.getByRole("combobox", { name: "Сообщение для Luna" });
      await expect(draft).toHaveValue("");

      await rail.getByRole("button", { name: "Настройки" }).click();
      const settings = page.getByRole("region", { name: "Настройки" });
      await button(settings, /^\s*Плагины\s*$/).click();
      const before = env.fake.requests();
      await expect(page.getByRole("button", { name: "Магазин плагинов" })).toHaveCount(0);
      const shop = page.getByRole("dialog", { name: "Магазин плагинов", exact: true });
      await expect(shop).toBeVisible();
      const search = shop.getByPlaceholder("Поиск плагинов", { exact: true });
      await expect(search).toHaveValue("");
      const cards = shop.getByRole("article");
      const name = "Разбор логов";
      const logs = cards.filter({ has: page.getByText(name, { exact: true }) });
      await expect(logs).toBeVisible();
      await expect(cards.filter({ hasText: "Итоги встреч" })).toBeVisible();
      await page.screenshot({
        path: join(APP_DIR, "../../.superpowers/sdd/store-live/shop.png"),
        animations: "disabled",
        scale: "css",
      });

      await expect(shop.getByRole("button", { name: /Дизайн и медиа/ })).toHaveCount(0);
      await shop.getByRole("button", { name: /Разработка/ }).click();
      await expect(cards).toHaveCount(2);
      await expect(logs).toBeVisible();
      await search.fill(name);
      await expect(cards).toHaveCount(1);
      await button(logs, /^\s*Добавить\s*$/).click();
      const dialog = page.getByRole("dialog");
      await button(dialog, /^\s*Установить\s*$/).click();
      const profile = dialog.getByRole("combobox", { name: "Профиль", exact: true });
      await expect(profile.locator("option:checked")).toHaveText(/^Основной(?:\s·.*)?$/);

      // Установка и выдача доступа — две отдельные записи в библиотеку временного профиля.
      const index = join(env.config, "luna", "plugins", "index.json");
      const library = (): unknown => JSON.parse(readFileSync(index, "utf8"));
      const manifest = { name, parts: [{ kind: "skill", name: "luna-logs" }] };
      expect(library()).toMatchObject({ entries: [{ current: { manifest }, grants: [] }] });
      await button(dialog, /^\s*Разрешить доступ\s*$/).click();
      const tryInChat = button(dialog, /^\s*Попробовать в чате\s*$/);
      await expect(tryInChat).toBeEnabled();
      const grants = [{ profile: { scope: "builtin", id: "main" } }];
      expect(library()).toMatchObject({ entries: [{ current: { manifest }, grants }] });

      await tryInChat.click();
      await expect(shop).toBeHidden();
      await expect(settings).toBeHidden();
      await expect(draft).toBeEditable();
      await expect(draft).toHaveValue(/Найди первую ошибку в логе и объясни причину сбоя\./);
      expect(env.fake.requests()).toBe(before);
      expect(env.peer.requests()).toBe(0);
      expect(external).toEqual([]);
    } finally {
      const pid = serverPid(env);
      await app.close();
      if (pid !== null) await expect.poll(() => alive(pid)).toBe(false);
      expect(env.disabledMcpStarts()).toBe(0);
    }
  } finally {
    await env.dispose();
  }
});

test("Каталог сервисов открывается локально, проверка требует отдельного действия", async () => {
  const env = await makeEnv();
  try {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    const outgoing: string[] = [];
    page.on("request", (request) => {
      const target = new URL(request.url());
      if (/^(https?|wss?):$/.test(target.protocol) && target.hostname !== "127.0.0.1")
        outgoing.push(target.hostname);
    });
    try {
      const rail = page.getByRole("navigation", { name: "Проекты" });
      await expect(rail).toBeVisible({ timeout: 30000 });
      await stubFolderDialog(app, env.site);
      await rail.getByRole("button", { name: "Открыть папку" }).click();
      await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
      await page.getByRole("button", { name: "Новая задача", exact: true }).click();
      await expect(page.getByRole("combobox", { name: "Сообщение для Luna" })).toBeVisible();
      await rail.getByRole("button", { name: "Настройки" }).click();
      const settings = page.getByRole("region", { name: "Настройки" });
      await button(settings, /^Плагины$/).click();
      await expect(page.getByRole("button", { name: "Каталог", exact: true })).toHaveCount(0);
      const shop = page.getByRole("dialog", { name: "Магазин плагинов" });
      await expect(shop.getByRole("region", { name: "Выбор Luna" })).toBeVisible();
      await page.setViewportSize({ width: 1320, height: 830 });
      await page.screenshot({
        path: join(APP_DIR, "../../.superpowers/sdd/store-live/online.png"),
        animations: "disabled",
        scale: "css",
      });
      await page.locator("html").evaluate((node) => {
        const root = node as unknown as { dataset: { theme: string } };
        root.dataset.theme = "dark";
      });
      await page.screenshot({
        path: join(APP_DIR, "../../.superpowers/sdd/store-live/night.png"),
        animations: "disabled",
        scale: "css",
      });
      await expect(shop.getByRole("region", { name: "Другие источники" })).toHaveCount(0);
      const nav = shop.getByRole("navigation", { name: "Разделы магазина" });
      for (const name of [
        "Задачи и проекты",
        "Тексты и файлы",
        "Общение и встречи",
        "Дизайн и медиа",
        "Поиск и данные",
        "Разработка",
        "Бизнес и CRM",
        "Инфраструктура",
      ]) {
        const cards = shop.getByRole("region", { name, exact: true }).getByRole("article");
        const count = await cards.count();
        expect(count, name).toBeGreaterThan(0);
        await expect(nav.getByRole("button", { name }).locator("small")).toHaveText(String(count));
      }
      await shop.getByRole("button", { name: /Разработка/ }).click();
      await expect(
        shop.getByRole("button", { name: "Подключить Notion", exact: true }),
      ).toHaveCount(0);
      await shop.getByRole("button", { name: "Подключить GitHub", exact: true }).click();
      const github = page.getByRole("dialog", { name: "GitHub", exact: true });
      await expect(github.getByLabel(/Персональный токен/)).toHaveAttribute("type", "password");
      await github.getByRole("button", { name: "Проверить подключение" }).click();
      await expect(github.getByRole("alert")).toHaveText(/Введите токен/);
      await page.keyboard.press("Escape");
      await expect(github).toBeHidden();
      await shop.getByRole("button", { name: /Тексты и файлы/ }).click();
      await shop.getByRole("button", { name: "Подключить Notion", exact: true }).click();
      const notion = page.getByRole("dialog", { name: "Notion", exact: true });
      await expect(notion.getByRole("button", { name: "Войти через Notion" })).toBeVisible();
      await page.screenshot({
        path: join(APP_DIR, "../../.superpowers/sdd/store-live/connect.png"),
        animations: "disabled",
        scale: "css",
      });
      await page.keyboard.press("Escape");
      await shop.getByRole("button", { name: "В избранное · Notion" }).click();
      await shop.getByRole("button", { name: /Избранное/ }).click();
      await expect(shop.getByRole("article")).toHaveCount(1);
      await shop.getByRole("button", { name: "Свернуть меню" }).click();
      await page.setViewportSize({ width: 610, height: 620 });
      await shop.getByRole("button", { name: "Список", exact: true }).click();
      await expect(shop.getByRole("button", { name: "Открыть Notion" })).toBeVisible();
      await expect(shop.getByRole("main")).toBeVisible();
      expect(
        await shop.getByRole("main").evaluate((node) => {
          const el = node as unknown as { scrollWidth: number; clientWidth: number };
          return el.scrollWidth <= el.clientWidth;
        }),
      ).toBe(true);
      await page.screenshot({
        path: join(APP_DIR, "../../.superpowers/sdd/store-live/compact.png"),
        animations: "disabled",
        scale: "css",
      });
      await expect(
        shop.getByRole("button", { name: "Убрать из избранного · Notion" }),
      ).toBeVisible();
      await shop.getByRole("button", { name: "Открыть меню" }).click();
      await expect(shop.getByRole("button", { name: "Свернуть меню" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(shop.getByRole("button", { name: "Открыть меню" })).toBeFocused();
      await page.keyboard.press("Control+k");
      await expect(shop.getByPlaceholder("Поиск плагинов")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(shop).toBeHidden();
      await expect(settings).toBeVisible();
      await expect(settings.getByRole("button", { name: "Модель и сервер" })).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(settings.getByRole("button", { name: "Плагины" })).toBeFocused();
      await page.setViewportSize({ width: 1100, height: 720 });
      await settings.getByRole("button", { name: "Профили агентов", exact: true }).click();
      await settings.getByRole("button", { name: "Плагины", exact: true }).click();
      await shop.getByRole("button", { name: "Попросить Luna" }).click();
      const help = page.getByRole("alertdialog");
      await expect(help.getByRole("textbox")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(help).toBeHidden();
      await shop.getByRole("button", { name: "Добавить вручную" }).click();
      await expect(shop.getByRole("button", { name: "Из ZIP" })).toBeVisible();
      await page.keyboard.press("Escape");
      await shop.getByRole("button", { name: "К настройкам" }).click();
      await expect(
        settings.getByRole("button", { name: "Профили агентов", exact: true }),
      ).toHaveAttribute("aria-current", "page");
      expect(outgoing).toEqual([]);
    } finally {
      await app.close();
    }
  } finally {
    await env.fake.close();
    cleanup(env);
  }
});
