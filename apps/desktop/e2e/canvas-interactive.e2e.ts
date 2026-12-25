import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ElectronApplication, expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

function previews(app: ElectronApplication) {
  return app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((w) => w.getURL().includes("://preview/"))
      .map((w) => w.id),
  );
}

async function dashboard(app: ElectronApplication) {
  await expect.poll(() => previews(app)).toHaveLength(1);
  const [id] = await previews(app);
  if (id === undefined) throw Error("Нет интерактивного холста");
  return {
    state: () =>
      app.evaluate(
        ({ webContents }, id) =>
          webContents.fromId(id)?.executeJavaScript(`({
            label: document.querySelector("#oct").textContent,
            selected: document.querySelector("button[aria-pressed=true]").id,
            total: document.querySelector("output").value
          })`),
        id,
      ),
    // Инспектор принимает только доверенные события. Координаты зависят от ширины панели.
    click: (button: "oct" | "nov") =>
      app.evaluate(
        async ({ webContents }, { id, button }) => {
          const guest = webContents.fromId(id);
          if (!guest) throw Error("Просмотр уже закрыт");
          const { x, y } = await guest.executeJavaScript(`(() => {
            const rect = document.getElementById(${JSON.stringify(button)}).getBoundingClientRect();
            return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
          })()`);
          guest.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
          guest.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
        },
        { id, button },
      ),
    // WebContentsView — отдельная поверхность, page.screenshot её не захватывает.
    screenshot: async (path: string) => {
      const png = await app.evaluate(async ({ webContents }, id) => {
        const guest = webContents.fromId(id);
        if (!guest) throw Error("Нет дашборда для снимка");
        // При смене поверхности Chromium на macOS первый кадр иногда недоступен.
        const frame = await guest.capturePage().catch(async (err: unknown) => {
          if (!(err instanceof Error) || !err.message.includes("UnknownVizError")) throw err;
          await new Promise((resolve) => setTimeout(resolve, 100));
          return guest.capturePage();
        });
        return frame.toPNG().toString("base64");
      }, id);
      expect(png.length).toBeGreaterThan(0);
      await writeFile(path, Buffer.from(png, "base64"));
    },
    expectClosed: async (remaining = 0) => {
      await expect
        .poll(() => app.evaluate(({ webContents }, id) => !!webContents.fromId(id), id))
        .toBe(false);
      await expect.poll(() => previews(app)).toHaveLength(remaining);
    },
  };
}

test("D6 · интерактивный дашборд из ответа Luna, выбор элемента и принятие правки", async ({}, info) => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(env.appData);
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    const feed = page.getByRole("log", { name: "Лента задачи" });
    const panel = page.getByRole("region", { name: "Холст", exact: true });
    const inspect = panel.getByRole("button", { name: "Выбрать элемент" });
    const approve = async () => {
      const gate = page.locator("fieldset.approval");
      await expect(gate).toContainText("canvas");
      await gate.getByRole("button", { name: "Разрешить", exact: true }).click();
    };

    const input = page.getByRole("combobox", { name: "Сообщение для Luna" });
    await input.fill("Сделай интерактивный дашборд");
    await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled();
    await input.press("Enter");
    await approve();
    await expect(feed).toContainText("Дашборд готов на холсте.");
    await expect(
      feed.getByRole("button", { name: "Открыть холст «Бронирования туров»" }),
    ).toHaveAttribute("aria-current", "true");
    // Новый ответ открывает уже работающий HTML без клика по карточке или «Запустить».
    await expect(inspect).toBeEnabled();
    const first = await dashboard(app);
    await expect.poll(first.state).toEqual({ label: "Октябрь", selected: "oct", total: "120" });
    await first.click("nov");
    const november = { label: "Октябрь", selected: "nov", total: "150" };
    await expect.poll(first.state).toEqual(november);
    const shots = process.env.LUNA_SCREENSHOTS_DIR ?? info.outputDir;
    await mkdir(shots, { recursive: true });
    await first.screenshot(join(shots, "interactive-dashboard.png"));

    await app.evaluate(async ({ webContents }) => {
      const guest = webContents.getAllWebContents().find((w) => w.getURL().includes("://preview/"));
      if (!guest) throw Error();
      const { x, y } = await guest.executeJavaScript(
        "(()=>{const r=document.querySelector('h1').getBoundingClientRect();return {x:Math.round(r.x)+11,y:Math.round(r.y)+15}})()",
      );
      for (const type of ["mouseDown", "mouseUp"] as const)
        guest.sendInputEvent({ type, x, y, button: "left", clickCount: 2 });
    });
    await panel.getByTitle("Обсудить выделенный текст с Luna").click({ timeout: 5000 });
    const textDialog = page.getByRole("alertdialog", { name: "Обсудить с Luna" });
    await expect(textDialog.locator("pre")).toContainText("Бронирования");
    await page.keyboard.press("Escape");
    await expect(textDialog).toBeHidden();
    await inspect.click();
    await expect(panel.getByRole("button", { name: "Отменить выбор" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await first.click("oct");
    const dialog = page.getByRole("alertdialog", { name: "Обсудить с Luna" });
    await expect(dialog.locator("pre")).toContainText("button:nth-child(1)");
    expect(await first.state()).toEqual(november);
    await dialog.getByLabel("Вопрос или правка").fill("Переименуй выбранную кнопку в «Окт. 2026».");
    await dialog.getByRole("button", { name: "Отправить в чат" }).click();
    await approve();
    await expect(feed).toContainText("Предложила переименовать кнопку.");
    const change = panel.getByRole("region", { name: "Правка 1" });
    await expect(change.locator("del")).toHaveText("Октябрь");
    await expect(change.locator("ins")).toHaveText("Окт. 2026");
    expect(await previews(app)).toHaveLength(1);
    await change.scrollIntoViewIfNeeded();
    await expect(change.locator("ins")).toBeInViewport();
    await page.screenshot({
      path: join(shots, "interactive-review.png"),
      scale: "css",
      animations: "disabled",
      caret: "hide",
    });
    await change.getByRole("button", { name: "Принять", exact: true }).click();
    await expect(change).toBeHidden();
    await expect(inspect).toBeEnabled();
    await first.expectClosed(1);
    const updated = await dashboard(app);
    await expect.poll(updated.state).toMatchObject({ label: "Окт. 2026" });
    await updated.click("nov");
    await expect.poll(updated.state).toMatchObject({ selected: "nov", total: "150" });

    const mode = panel.getByLabel("Режим холста");
    await mode.selectOption({ label: "Исходник" });
    await expect(panel.getByLabel("Исходный текст")).toHaveValue(/>Окт\. 2026<\/button>/);
    expect(await previews(app)).toHaveLength(1);
    await mode.selectOption({ label: "Просмотр" });
    await expect(inspect).toBeEnabled();
    const resumed = await dashboard(app);
    await panel.getByRole("button", { name: "Остановить", exact: true }).click();
    await resumed.expectClosed();
    const start = panel.getByRole("button", { name: "Запустить", exact: true });
    await expect(start).toBeEnabled();
    await start.click();
    await expect(inspect).toBeEnabled();
    const restarted = await dashboard(app);
    await panel.getByRole("button", { name: "Закрыть вкладку «Бронирования туров»" }).click();
    await expect(panel).toBeHidden();
    await restarted.expectClosed();
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
