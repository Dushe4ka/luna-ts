import { expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

test("D6 · настройки таблицы от черновика до модели и возврат из истории", async ({}, info) => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    // 1,2 МиБ, чтобы при втором открытии сработал путь через Range.
    const content = `Москва|12\n${"Тула|15\n".repeat(105000)}`;
    await page.locator('input[type="file"][multiple]').setInputFiles([
      { name: "Данные.csv", mimeType: "text/csv", buffer: Buffer.from(content) },
      { name: "Заметки.markdown", mimeType: "text/markdown", buffer: Buffer.from("# Сводка D6") },
    ]);
    const field = page.getByRole("combobox", { name: "Сообщение для Luna" });
    await field.fill("Сравни строки таблицы");
    const submit = page.getByRole("button", { name: "Отправить", exact: true });
    await expect(submit).toBeEnabled();
    await page.getByRole("button", { name: /^Вложения черновика, 2 файла/ }).click();
    const draft = page.getByRole("list", { name: "Вложения черновика" });
    await draft.getByRole("button", { name: "Посмотреть Данные.csv" }).click();
    const panel = page.locator(".canvas-panel");
    const sep = panel.getByLabel("Разделитель", { exact: true });
    const enc = panel.getByLabel("Кодировка", { exact: true });
    const header = panel.getByRole("checkbox", { name: "Заголовок" });
    await sep.selectOption("|");
    await enc.selectOption("utf-8");
    await header.uncheck();
    await expect(panel.getByRole("cell", { name: "Москва", exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("reading.png"), scale: "css" });
    await submit.click();
    await expect.poll(() => env.fake.lastUser()).toContain("Сводка D6");
    const sent = env.fake.lastUser();
    expect(sent).toMatch(/\[S\d+\] Москва\|\[S\d+\] 12/);
    expect(sent).toContain('"separator":"|"');
    expect(sent).toContain('"encoding":"utf-8"');
    expect(sent).toContain('"header":false');
    const ranges: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/content")) ranges.push(request.headers().range ?? "full");
    });
    const feed = page.getByRole("log", { name: "Лента задачи" });
    await feed.getByRole("button", { name: /^Вложения сообщения/ }).click();
    await feed.getByRole("button", { name: "Посмотреть Данные.csv" }).click();
    await expect.poll(() => ranges.length).toBeGreaterThan(0);
    await expect(sep).toHaveValue("|");
    await expect(enc).toHaveValue("utf-8");
    await expect(header).not.toBeChecked();
    await expect(panel.getByRole("cell", { name: "Москва", exact: true })).toBeVisible();
    expect(ranges).not.toContain("full");
    expect(ranges[0]).toMatch(/^bytes=0-\d+$/);
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});

test("D6 · поиск в журнале за прежней границей 8 МиБ и 100 тысяч строк", async () => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    const body = `${(`Запись ${"x".repeat(80)}\r\n`).repeat(110000)}КОНТРОЛЬ-Д6`;
    await page.getByLabel("Файл для просмотра", { exact: true }).setInputFiles({
      name: "Журнал.log",
      mimeType: "text/plain",
      buffer: Buffer.from(body),
    });
    const panel = page.locator(".canvas-panel");
    await panel.getByLabel("Поиск по строкам").fill("КОНТРОЛЬ-Д6");
    await expect(panel.getByText("КОНТРОЛЬ-Д6", { exact: true }).first()).toBeVisible();
    expect(env.fake.maxInFlight()).toBe(0);
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
