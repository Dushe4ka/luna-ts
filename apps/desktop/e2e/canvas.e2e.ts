// D6: окно Electron → сервер Luna → локальная модель → инструмент canvas → рецензия.
import { join } from "node:path";
import { type ElectronApplication, expect, type Page, test } from "@playwright/test";
import { CANVAS } from "./fake-model.ts";
import { alive, cleanup, launchApp, makeEnv, serverPid, stubFolderDialog } from "./fixtures.ts";

async function capture(page: Page, name: string) {
  await page.evaluate("document.fonts.ready.then(() => 0)");
  await page.mouse.move(0, 0);
  await page.screenshot({
    path: join(process.env.LUNA_SCREENSHOTS_DIR ?? test.info().outputDir, `${name}1360.png`),
    scale: "css",
    animations: "disabled",
    caret: "hide",
  });
}

async function requestCanvas(page: Page, message: string) {
  const input = page.getByRole("combobox", { name: "Сообщение для Luna" });
  await input.fill(message);
  await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled();
  await input.press("Enter");
  const approval = page.locator("fieldset.approval");
  await expect(approval).toContainText("canvas");
  await approval.getByRole("button", { name: "Разрешить", exact: true }).click();
}

test("D6 · документ из чата, фокус, рецензия, история и повторное открытие", async () => {
  const env = await makeEnv();
  let app: ElectronApplication | undefined;
  let page: Page | undefined;
  try {
    ({ app, page } = await launchApp(env));
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(env.appData);
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error("Окно Luna не найдено");
      if (win.isMaximized()) win.unmaximize();
      win.setContentSize(1360, 840);
    });
    // firstWindow может вернуть окно до перехода с about:blank на страницу Luna.
    const rail = page.getByRole("navigation", { name: "Проекты" });
    await expect(rail).toBeVisible({ timeout: 30_000 });
    await page.evaluate(() => {
      localStorage.setItem("luna.theme", "light");
      localStorage.setItem("luna.orb", JSON.stringify({ enabled: true }));
      localStorage.setItem("luna.appearance", JSON.stringify({ reduceMotion: true }));
    });
    await page.reload();
    await expect(rail).toBeVisible({ timeout: 30_000 });
    await expect(rail.getByRole("switch", { name: "Тёмная тема" })).not.toBeChecked();
    await expect(rail.getByRole("button", { name: "Свернуть в мини-Луну" })).toBeVisible();
    expect(serverPid(env)).not.toBeNull();
    await stubFolderDialog(app, env.site);
    await rail.getByRole("button", { name: "Открыть папку" }).click();
    await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
    await page.getByRole("button", { name: "Новая задача" }).click();
    const feed = page.getByRole("log", { name: "Лента задачи" });
    const card = feed.getByRole("button", { name: `Открыть холст «${CANVAS.title}»` });
    const panel = page.getByRole("region", { name: "Холст", exact: true });
    const article = panel.getByRole("article");
    const close = panel.getByRole("button", { name: "Закрыть холст" });

    await requestCanvas(page, CANVAS.request);
    await expect(feed).toContainText("План готов на холсте.");
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute("aria-current", "true");
    await expect(article).toContainText(CANVAS.before);
    await capture(page, "doc");

    await panel.getByRole("button", { name: "Фокус" }).click();
    await expect(panel).toHaveAttribute("data-focus", "true");
    await expect(panel.getByRole("navigation", { name: "Содержание" })).toContainText(
      "В день запуска",
    );
    await expect(feed).toBeHidden();
    await capture(page, "focus");
    await page.keyboard.press("Escape");
    await expect(panel).toHaveAttribute("data-focus", "false");
    await expect(
      page.getByRole("button", { name: `Адресовать запрос холсту «${CANVAS.title}»` }),
    ).toHaveAttribute("aria-pressed", "true");

    await requestCanvas(page, CANVAS.instruction);
    await expect(feed).toContainText("Предложила уточнение на холсте.");
    const suggestion = panel.getByRole("region", { name: "Правка 1" });
    await expect(suggestion.locator("del")).toHaveText(CANVAS.before);
    await expect(suggestion.locator("ins")).toHaveText(CANVAS.after);
    const accept = suggestion.getByRole("button", { name: "Принять", exact: true });
    await expect(accept).toBeEnabled();
    await capture(page, "review-chat");
    await panel.getByRole("button", { name: "Фокус" }).click();
    await expect(panel).toHaveAttribute("data-focus", "true");
    await expect(accept).toBeVisible();
    await capture(page, "review");
    await panel.getByRole("button", { name: "К чату" }).click();
    await accept.click();
    await expect(suggestion).toBeHidden();
    await expect(article).toContainText(CANVAS.after);
    await expect(article).not.toContainText(CANVAS.before);
    await expect(panel.getByText("Сохранено", { exact: true })).toBeVisible();
    await capture(page, "accepted");

    await panel.getByRole("button", { name: "История версий" }).click();
    const history = page.getByRole("alertdialog", { name: "История версий" });
    const version = history.getByRole("combobox", { name: "Версия" });
    const preview = history.locator("pre");
    await expect(version.locator("option")).toHaveCount(3);
    await version.selectOption("1");
    await expect(preview).toContainText(CANVAS.before);
    await expect(preview).not.toContainText(CANVAS.after);
    await capture(page, "history");
    await version.selectOption("2");
    await expect(preview).toContainText(CANVAS.before);
    await version.selectOption("3");
    await expect(preview).toContainText(CANVAS.after);
    await expect(history.getByRole("button", { name: "Восстановить" })).toBeDisabled();
    await history.getByRole("button", { name: "Закрыть" }).click();

    await close.click();
    await expect(panel).toBeHidden();
    await capture(page, "closed");
    // После перезагрузки и карточка, и текст должны прийти из сохранённой сессии.
    await page.reload();
    await rail.getByRole("button", { name: /^сайт(:|$)/ }).click();
    await page.getByRole("list", { name: "Задачи" }).locator("button[data-task]").click();
    await expect(card).toBeVisible();
    await card.click();
    await expect(article).toContainText(CANVAS.after);
    await expect(article).not.toContainText(CANVAS.before);
    await expect(suggestion).toBeHidden();
    await capture(page, "reopened");

    // Вернуть старую версию и отправить инструкцию с выделением из самого редактора.
    await panel.getByRole("button", { name: "История версий" }).click();
    await version.selectOption("1");
    await history.getByRole("button", { name: "Восстановить" }).click();
    await expect(article).toContainText(CANVAS.before);
    await panel.getByLabel("Режим холста").selectOption("source");
    const field = panel.getByLabel("Исходный текст");
    const start = (await field.inputValue()).indexOf(CANVAS.before);
    const end = start + CANVAS.before.length;
    expect(start).toBeGreaterThan(0);
    await field.focus();
    await field.evaluate(
      (node, [from, to]) => {
        (
          node as unknown as { setSelectionRange: (a: number, b: number) => void }
        ).setSelectionRange(from, to - 1);
      },
      [start, end] as const,
    );
    await field.press("Shift+ArrowRight");
    await article.getByRole("button", { name: "С Luna", exact: true }).click();
    const instruction = article.getByLabel("Инструкция для Luna");
    await instruction.fill(CANVAS.instruction);
    await instruction.press("Enter");
    const gate = page.locator("fieldset.approval");
    await expect(gate).toContainText("canvas");
    await expect(feed).toContainText(`фрагмент UTF-16 [${start},${end})`);
    await gate.getByRole("button", { name: "Разрешить", exact: true }).click();
    await expect(suggestion).toBeVisible();
    await suggestion.getByRole("button", { name: "Отклонить", exact: true }).click();
    await expect(suggestion).toBeHidden();
    await expect(field).toHaveValue(new RegExp(CANVAS.before));
  } catch (error) {
    if (page && !page.isClosed()) await capture(page, "failure").catch(() => {});
    throw error;
  } finally {
    const pid = serverPid(env);
    await env.fake.close();
    await app?.close().catch(() => {});
    if (pid !== null && alive(pid)) {
      try {
        process.kill(pid);
      } catch {
        // Процесс завершился между проверкой и сигналом.
      }
    }
    cleanup(env);
  }
});
