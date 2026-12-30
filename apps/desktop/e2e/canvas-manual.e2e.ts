import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

test("Холст вручную, правки, смена темы, PDF и исходный файл", async ({}, info) => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    // При ширине панели до 500 px подпись сохранения скрыта. Узкий режим проверяем ниже.
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error("Окно Luna не найдено");
      if (win.isMaximized()) win.unmaximize();
      win.setContentSize(1360, 840);
    });
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    await page.getByRole("button", { name: "Добавить файлы или холст" }).click();
    await page.getByRole("menuitem", { name: "Создать пустой холст" }).click();
    const modal = page.getByRole("alertdialog");
    await modal.getByLabel("Название").fill("План запуска");
    await modal.getByRole("button", { name: "Создать" }).click();
    const panel = page.locator(".canvas-panel");
    const mode = panel.getByLabel("Режим холста");
    await mode.selectOption("source");
    const text =
      "## Подготовка\n\nСогласовать **программу** встречи.\n\n## Участники\n\n- Алексей\n- Мария";
    await panel.getByLabel("Исходный текст").fill(text);
    await mode.selectOption("document");
    await expect(panel.getByText("Сохранено")).toBeVisible();
    await expect(panel.locator("strong").filter({ hasText: "программу" })).toBeVisible();
    await page.screenshot({
      scale: "css",
      animations: "disabled",
      path: info.outputPath("canvas.png"),
    });
    await panel.getByRole("button", { name: "Отменить правку" }).click();
    await expect(panel.getByRole("button", { name: "Повторить правку" })).toBeEnabled();
    await panel.getByRole("button", { name: "Повторить правку" }).click();
    await expect(panel.locator("strong").filter({ hasText: "программу" })).toBeVisible();
    for (const ext of ["md", "pdf"]) {
      const target = join(env.root, `plan.${ext}`);
      await app.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = (async () => ({
          canceled: false,
          filePath,
        })) as typeof dialog.showSaveDialog;
      }, target);
      await panel.getByRole("button", { name: "Экспорт" }).click();
      if (ext === "pdf") await modal.getByLabel("Формат файла").selectOption("pdf");
      await modal.getByRole("button", { name: "Сохранить как…" }).click();
      await expect.poll(() => existsSync(target)).toBe(true);
      if (ext === "md") expect(readFileSync(target, "utf8")).toBe(text);
      else {
        expect(readFileSync(target).subarray(0, 5).toString()).toBe("%PDF-");
        await info.attach("export.pdf", { path: target });
      }
    }
    await panel.getByRole("button", { name: "Закрыть холст" }).click();
    await expect(panel).toHaveCount(0);
    const theme = page.getByRole("switch", { name: "Тёмная тема" });
    const previous = await theme.getAttribute("aria-checked");
    await theme.click();
    await expect(theme).toHaveAttribute("aria-checked", previous === "true" ? "false" : "true");
    await page.getByText("Материалы", { exact: true }).click();
    await page.locator(".materials").getByText("План запуска").click();
    await expect(panel.getByText("Участники")).toBeVisible();
    await page.screenshot({
      scale: "css",
      animations: "disabled",
      path: info.outputPath("reopened.png"),
    });
    // Сохраняем ввод, даже если окно перезагрузилось до таймера автосохранения.
    await mode.selectOption("source");
    const field = panel.getByLabel("Исходный текст");
    const pending = `${text}\n\nПоследняя строка`;
    await field.fill(pending);
    await page.reload();
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: /^сайт(:|$)/ })
      .click();
    await page.getByRole("list", { name: "Задачи" }).locator("button[data-task]").click();
    await expect(panel.getByText("Последняя строка")).toBeVisible();
    await expect(panel.getByText("Сохранено")).toBeVisible();
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setContentSize(800, 620),
    );
    await expect
      .poll(() =>
        panel.locator(".canvas-tools").evaluate((e) => {
          const bar = e as unknown as { scrollWidth: number; clientWidth: number };
          return bar.scrollWidth - bar.clientWidth;
        }),
      )
      .toBe(0);
    await page.screenshot({
      scale: "css",
      animations: "disabled",
      path: info.outputPath("small.png"),
    });
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
