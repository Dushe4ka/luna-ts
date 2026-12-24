import { expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

test("локальный комплект — установка, смешанный PDF, ответ и переход", async ({}, info) => {
  const pack = process.env.LUNA_OCR_TEST_PACK;
  const pdf = process.env.LUNA_OCR_TEST_PDF;
  if (!pack || !pdf) return test.skip(true, "Нужен проверенный комплект и контрольный PDF");
  const env = await makeEnv();
  const { app, page } = await launchApp(env, [
    "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ]);
  try {
    await page.waitForLoadState("domcontentloaded");
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    await page.bringToFront();
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox", { name: "Поиск команд" }).fill("Настройки");
    await page.keyboard.press("Enter");
    const settings = page.getByRole("region", { name: "Настройки" });
    await settings.getByText("Предпросмотр", { exact: true }).first().click();
    await settings.getByLabel("Файл комплекта распознавания").setInputFiles(pack);
    await settings.getByText("Распознавать сканы по запросу", { exact: true }).click();
    await expect(settings.getByText("Языки текста")).toBeVisible();
    await page.screenshot({ path: info.outputPath("ocr-settings.png"), scale: "css" });
    await settings.getByRole("button", { name: "Назад", exact: true }).click();
    await page.locator('input[type="file"][multiple]').setInputFiles(pdf);
    await page.getByRole("button", { name: /^Вложения черновика/ }).click();
    await page.getByRole("button", { name: "Посмотреть mixed.pdf" }).click();
    const panel = page.locator(".canvas-panel");
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    await expect(panel.locator(".pdf-text").first()).toContainText("314159");
    await button("Распознать текст").click();
    await expect(panel.getByRole("textbox", { name: "Страницы" })).toHaveValue("2");
    await button("Распознать").click();
    await panel.getByText("Распознано · с. 2", { exact: true }).click();
    await expect(panel.getByText(/8200/)).toBeVisible();
    await page.screenshot({ path: info.outputPath("ocr-ready.png"), scale: "css" });
    await button("Использовать в сообщении").click();
    const field = page.getByRole("combobox", { name: "Сообщение для Luna" });
    await field.fill("D8-recognized");
    await field.press("Enter");
    await expect(page.locator(".feed .source-link")).toContainText("Распознано");
    await page.locator(".feed .source-link").click();
    // A scan has no selectable text. Its target is the original page itself.
    await expect(panel.getByRole("region", { name: "Страница 2 из 2" })).toBeInViewport();
    await expect(page.getByTitle(/Убрать распознанный текст/)).toHaveCount(0);
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
