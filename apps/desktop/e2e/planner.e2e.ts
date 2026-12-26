import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { _electron, type ElectronApplication, expect, test } from "@playwright/test";
import {
  APP_DIR,
  alive,
  launchApp,
  makeProfileEnv,
  serverPid,
  stubFolderDialog,
} from "./fixtures.ts";

test("D9 · согласование из чата, планировщик и плагины без внешней сети", async ({}, testInfo) => {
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
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const shot = (name: string) =>
      page.screenshot({
        path: testInfo.outputPath(`${name}.png`),
        animations: "disabled",
        scale: "css",
      });
    try {
      const rail = page.getByRole("navigation", { name: "Проекты" });
      await expect(rail).toBeVisible({ timeout: 30000 });
      await stubFolderDialog(app, env.site);
      await rail.getByRole("button", { name: "Открыть папку" }).click();
      await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
      await button("Новая задача").click();
      const box = page.getByRole("combobox", { name: "Сообщение для Luna" });
      await box.fill("Каждый понедельник проверяй отчёт D9 в девять утра");
      // В новом чате дожидаемся готовности профиля и загрузки черновика.
      await button("Отправить").click();
      await expect(button("Запланировать")).toBeVisible();
      await shot("draft");
      await button("По понедельникам · 09:00").click();
      await page.getByLabel("Время", { exact: true }).fill("10:15");
      await button("Готово").click();
      await expect(button("По понедельникам · 10:15")).toBeVisible();
      await button("Запланировать").click();
      await expect(button("На паузу")).toBeVisible();
      await box.fill("Черновик");
      await button("Планировщик").click();
      const search = page.getByPlaceholder("Поиск задач");
      await search.fill("неизвестно");
      const toggle = button("Приостановить · Утренний отчёт");
      await expect(toggle).toHaveCount(0);
      await search.fill("продажам");
      await toggle.click();
      await expect(button("Возобновить · Утренний отчёт")).toBeVisible();
      await button("Сбросить запрос").click();
      await button("Подробнее · Утренний отчёт").click();
      await expect(button("Открыть чат")).toBeVisible();
      await shot("details");
      await button("Запустить сейчас").click();
      await expect(page.getByText(/Задача запущена.*Выполнено/)).toBeVisible();
      await button("Открыть чат").click();
      await expect(box).toHaveValue("Черновик");
      await expect(page.getByText("Отчёт D9 проверен.", { exact: true })).toBeVisible();
      await expect(page.getByText("Проверьте расписание.", { exact: true })).toBeVisible();
      const users = page.locator(".feed__row--user");
      await expect(users).toHaveCount(1);
      await button("Плагины").click();
      await expect(page.getByRole("dialog", { name: "Магазин плагинов" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(box).toHaveValue("Черновик");
      await page.getByRole("switch", { name: "Тёмная тема" }).click();
      await button("Планировщик").click();
      await expect(button("Возобновить · Утренний отчёт")).toBeVisible();
      const planner = page.getByRole("region", { name: "Планировщик" });
      await planner.getByRole("button", { name: "Новая задача", exact: true }).click();
      await page.getByPlaceholder("Название задачи").fill("Проверка cron");
      await page.getByPlaceholder("Опишите поручение").fill("Проверь отчёт по продажам.");
      await page.getByRole("combobox", { name: "Повтор" }).selectOption("cron");
      const expression = page.getByRole("textbox", { name: /^Cron/ });
      await expression.fill("99 9 * * 1-5");
      await expect(button("Запланировать")).toBeDisabled();
      await expression.fill("15 9 * * 1-5");
      await button("Запланировать").click();
      // На узком экране карточка созданного поручения занимает место списка.
      const details = planner.getByRole("complementary", { name: "Поручение" });
      await expect(details.getByRole("heading", { name: "Проверка cron" })).toBeVisible();
      await expect(details.getByText(/Поручение агенту · По расписанию/)).toBeVisible();
      await expect(details.getByRole("button", { name: "На паузу" })).toBeVisible();
      await shot("dark");
      await button("Удалить расписание").click();
      await expect(page.getByText("Удалить расписание?", { exact: true })).toBeVisible();
      await button("Удалить расписание").click();
      await expect(button("Возобновить · Утренний отчёт")).toBeVisible();
      await expect(button("Подробнее · Проверка cron")).toHaveCount(0);
      await button("К чату").click();
      await box.fill("Напоминай про тренировку по понедельникам в 10");
      await box.press("Enter");
      await button("Запланировать").click();
      const workout = page.getByRole("region", { name: "Тренировка" });
      await expect(workout.getByRole("button", { name: "На паузу" })).toBeVisible();
      const clockStart = Date.now();
      await box.fill("Напомни выпить кофе через 2 минуты");
      await box.press("Enter");
      await button("Запланировать").click();
      const coffee = page.getByRole("region", { name: "Кофе" });
      await expect(coffee.getByRole("button", { name: "На паузу" })).toBeVisible();
      await box.fill("Не напоминай про тренировку");
      await box.press("Enter");
      const approval = page.locator("fieldset.approval");
      await expect(approval).toContainText("Тренировка");
      await approval.getByRole("button", { name: "Разрешить", exact: true }).click();
      await expect(page.getByText("Тренировка отменена.", { exact: true })).toBeVisible();
      await expect(workout).toHaveCount(0);
      await expect(coffee).toBeVisible();
      const reminder = page.getByText("Пора выпить кофе!", { exact: true });
      if (process.env.LUNA_E2E_REAL_TIMER === "1") {
        test.setTimeout(180_000);
        await expect(reminder).toBeVisible({ timeout: 130_000 });
        expect(Date.now() - clockStart).toBeGreaterThanOrEqual(120_000);
      } else {
        await button("Планировщик").click();
        await button("Подробнее · Кофе").click();
        await button("Запустить сейчас").click();
        await expect(page.getByText(/Задача запущена.*Выполнено/)).toBeVisible();
        await button("Открыть чат").click();
        await expect(reminder).toBeVisible();
      }
      await expect(page.getByText("Тренировка отменена.", { exact: true })).toBeVisible();
      await expect(users).toHaveCount(4);
      await shot("reminder");
      await box.fill("Напомни через 2 секунды сделать паузу");
      await box.press("Enter");
      const pause = page.getByRole("region", { name: "Пауза" });
      await expect(pause).toContainText("Через 2 с после подтверждения");
      // Даже если карточку читали дольше самой задержки, срок задаётся при подтверждении.
      await page.waitForTimeout(2200);
      const start = Date.now();
      await pause.getByRole("button", { name: "Запланировать" }).click();
      await expect(page.getByText("Пора отдохнуть!", { exact: true })).toHaveCount(1);
      await expect(pause.getByText("История запуска")).toBeVisible();
      expect(Date.now() - start).toBeGreaterThanOrEqual(2000);
      await expect(users).toHaveCount(5);
      expect(external).toEqual([]);
      expect(env.disabledMcpStarts()).toBe(0);
    } catch (error) {
      await shot("error").catch(() => {});
      throw error;
    } finally {
      const pid = serverPid(env);
      await app.close();
      if (pid !== null) await expect.poll(() => alive(pid)).toBe(false);
    }
  } finally {
    await env.dispose();
  }
});

test("D9 · тихий вход без окон, закрытие в фон, напоминание и возврат", async ({}, info) => {
  test.skip(
    !["darwin", "win32"].includes(process.platform),
    "Проверка системного фона Windows и macOS",
  );
  test.skip(!!process.env.LUNA_TEST_DESKTOP, "Системный автозапуск не меняем в тестовом профиле");
  const env = await makeProfileEnv();
  let app: ElectronApplication | undefined;
  let client: LunaClient | undefined;
  try {
    app = await _electron.launch({
      args: [
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--proxy-server=socks5://127.0.0.1:0",
        join(APP_DIR, "out/main/index.js"),
        "--luna-background",
      ],
      env: env.env,
      cwd: APP_DIR,
    });
    const desktop = app;
    await expect.poll(() => serverPid(env)).not.toBeNull();
    await expect
      .poll(() => desktop.evaluate(({ app }) => app.listenerCount("activate")))
      .toBeGreaterThan(0);
    expect(
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length),
    ).toBe(0);
    await desktop.evaluate(({ app, Notification }) => {
      Object.defineProperty(Notification, "isSupported", { value: () => true });
      Notification.prototype.show = function () {
        (globalThis as { lastNotice?: string }).lastNotice = this.body;
      };
      app.emit("second-instance", {} as Electron.Event, [], process.cwd(), {});
    });
    const page = await desktop.firstWindow();
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Настройки" })
      .click();
    const settings = page.getByRole("region", { name: "Настройки" });
    await settings.getByRole("button", { name: "Внешний вид" }).click();
    const background = settings.getByRole("switch", { name: /Работать в фоновом режиме/ });
    await expect(background).toBeEnabled();
    await expect(background).toBeChecked();
    await expect(settings.getByRole("switch", { name: /Запускать при входе/ })).toBeDisabled();
    await background.focus();
    await background.press("Space");
    await expect(background).not.toBeChecked();
    await background.press("Space");
    await expect(background).toBeChecked();
    await settings
      .getByRole("switch", { name: /Запускать при входе/ })
      .locator("..")
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: info.outputPath("background.png"),
      animations: "disabled",
      scale: "css",
    });
    const { port, token } = JSON.parse(readFileSync(join(env.config, "luna/server.json"), "utf8"));
    const local = new LunaClient({ baseUrl: `http://127.0.0.1:${port}`, token });
    client = local;
    const { id, workdir } = await local.createPersonalSession();
    const atMs = Date.now() + 3500;
    const at = new Date(atMs).toISOString();
    await local.createSchedule(id, {
      kind: "reminder",
      title: "Кофе",
      text: "Пора выпить кофе!",
      zone: "UTC",
      miss: "once",
      notify: true,
      rule: { type: "once", atMs, date: at.slice(0, 10), time: at.slice(11, 16) },
    });
    expect(await local.hasActiveSchedules()).toBe(true);
    const win = await desktop.browserWindow(page);
    await win.evaluate((w) => w.close());
    await expect.poll(() => win.evaluate((w) => w.isVisible())).toBe(false);
    await desktop.evaluate(({ powerMonitor }) => powerMonitor.emit("resume"));
    await expect.poll(async () => (await local.planner()).history[0]?.status).toBe("ok");
    await expect
      .poll(() => desktop.evaluate(() => (globalThis as { lastNotice?: string }).lastNotice))
      .toBe("Кофе");
    expect(await local.hasActiveSchedules()).toBe(false);
    expect(await local.history(id, workdir)).toMatchObject([
      { role: "assistant", content: "Пора выпить кофе!" },
    ]);
    expect(await win.evaluate((w) => w.isVisible())).toBe(false);
    await desktop.evaluate(({ app }) => app.emit("activate"));
    await expect.poll(() => win.evaluate((w) => w.isVisible())).toBe(true);
    expect(env.disabledMcpStarts()).toBe(0);
  } finally {
    await client?.close();
    await app?.close();
    await env.dispose();
  }
});

test("D9 · по умолчанию сервер доставляет напоминание после выхода и не дублируется при возврате", async () => {
  test.skip(!["darwin", "win32"].includes(process.platform));
  const env = await makeProfileEnv({ useServerDefault: true });
  let desktop: ElectronApplication | undefined;
  let local: LunaClient | undefined;
  let pid: number | null = null;
  let firstClose: Promise<void> | undefined;
  async function settings() {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ]);
    desktop = app;
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Настройки" })
      .click();
    const panel = page.getByRole("region", { name: "Настройки" });
    await panel.getByRole("button", { name: "Внешний вид" }).click();
    const toggle = panel.getByRole("switch", { name: /Оставлять сервер после выхода/ });
    await expect(toggle).toBeEnabled();
    return { app, toggle };
  }
  try {
    const first = await settings();
    await expect(first.toggle).toBeChecked();
    pid = serverPid(env);
    if (!pid) throw new Error("Нет сервера");
    const { port, token } = JSON.parse(readFileSync(join(env.config, "luna/server.json"), "utf8"));
    const client = new LunaClient({ baseUrl: `http://127.0.0.1:${port}`, token });
    local = client;
    const { id, workdir } = await client.createPersonalSession();
    const atMs = Date.now() + 4000;
    const at = new Date(atMs).toISOString();
    await client.createSchedule(id, {
      kind: "reminder",
      title: "Пауза",
      text: "Отдохни",
      zone: "UTC",
      miss: "once",
      notify: false,
      rule: { type: "once", atMs, date: at.slice(0, 10), time: at.slice(11, 19) },
    });
    // В Windows Playwright запускает Electron через cmd. Событие close оболочки
    // может ждать закрытия каналов вывода потомков. Проверяем сам процесс Luna,
    // а завершения close() дожидаемся после остановки фонового сервера.
    const appPid = await first.app.evaluate(() => process.pid);
    console.log("D9 · Выходим из приложения с активным напоминанием");
    firstClose = first.app.close();
    void firstClose.catch(() => {}); // ошибка будет передана при await ниже
    desktop = undefined;
    await expect.poll(() => alive(appPid), { message: "Процесс Luna завершился" }).toBe(false);
    expect(alive(pid)).toBe(true);
    expect((await client.planner()).history).toHaveLength(0);
    await expect.poll(async () => (await client.planner()).history[0]?.status).toBe("ok");
    expect(await client.history(id, workdir)).toMatchObject([
      { role: "assistant", content: "Отдохни" },
    ]);
    console.log("D9 · Напоминание доставлено без окна, подключаемся повторно");
    const second = await settings();
    expect(serverPid(env)).toBe(pid);
    await expect(second.toggle).toBeChecked();
    await second.toggle.press("Space");
    await expect(second.toggle).not.toBeChecked();
    expect((await client.planner()).history).toHaveLength(1);
    await second.app.close();
    desktop = undefined;
    await expect.poll(() => alive(pid as number)).toBe(false);

    console.log("D9 · Сервер остановлен, проверяем завершение первого запуска");
    await firstClose;
    const third = await settings();
    pid = serverPid(env);
    if (!pid) throw new Error("Нет сервера");
    await expect(third.toggle).not.toBeChecked();
    await third.app.close();
    desktop = undefined;
    await expect.poll(() => alive(pid as number)).toBe(false);
  } finally {
    await local?.close();
    await desktop?.close().catch(() => {});
    if (pid && serverPid(env) === pid && alive(pid)) process.kill(pid);
    await firstClose?.catch(() => {});
    await env.dispose();
  }
});
