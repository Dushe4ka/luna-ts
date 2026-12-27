import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

const report = [
  "# Экспедиция на Север",
  "",
  "На этой неделе подтвердили **два маршрута** и согласовали даты поездок.",
  "",
  "## План поездок",
  "",
  "| Направление | Группа |",
  "| --- | ---: |",
  "| Карелия | 12 |",
  "| Кольский полуостров | 8 |",
  "",
  "## До отправления",
  "",
  "- Сверить список участников",
  "- Проверить прогноз погоды",
  "",
  "> Встречаемся у вокзала за час до отправления.",
  "",
  "![Схема](https://offline.invalid/map.png)",
  "",
  '<img src="https://offline.invalid/hidden.png">',
  "",
  "<script>document.title='unsafe'</script>",
].join("\n");

test("Markdown без сети, исходник, цитата и редактирование отдельной копии", async () => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(env.appData);
    const requested: string[] = [];
    await page.route("https://offline.invalid/**", (route) => {
      requested.push(route.request().url());
      return route.abort();
    });
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    const panel = page.locator(".canvas-panel");
    const open = (name: string, buffer: Buffer) =>
      page
        .getByLabel("Файл для просмотра")
        .setInputFiles({ name, mimeType: "text/markdown", buffer });
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    const article = panel.locator(".tp-markdown");
    const heading = article.getByRole("heading", { name: "Экспедиция на Север" });
    const encoding = panel.getByLabel("Кодировка", { exact: true });

    await open("Отчёт.md", Buffer.from(report));
    await expect(heading).toBeVisible();
    await expect(article.getByRole("cell", { name: "Карелия" })).toBeVisible();
    await expect(article.locator("img,script,iframe,object")).toHaveCount(0);
    await expect(article.getByRole("link", { name: "Картинка: Схема" })).toHaveAttribute(
      "href",
      "https://offline.invalid/map.png",
    );
    await expect(page).not.toHaveTitle("unsafe");
    await expect(button("Редактировать копию")).toHaveAttribute(
      "title",
      /Оригинал останется без изменений/,
    );
    await page.evaluate("document.fonts.ready.then(() => 0)");
    await page.mouse.move(0, 0);
    await panel.screenshot({
      scale: "css",
      animations: "disabled",
      path: test.info().outputPath("preview.png"),
    });

    await page.evaluate(`(() => {
      const node = document.querySelector(".tp-markdown strong");
      const range = document.createRange();
      range.selectNodeContents(node);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      node.dispatchEvent(new MouseEvent("mouseup",{ bubbles: true }));
    })()`);
    await button("В чат").click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog.locator("pre")).toHaveText("два маршрута");
    await dialog.getByRole("button", { name: "Отмена" }).click();

    await encoding.selectOption("utf-8");
    const search = panel.getByLabel("Поиск в документе");
    await search.fill("карелия");
    await expect(panel.getByText("1 из 1", { exact: true })).toBeVisible();
    await button("Исходник").click();
    await expect(panel.getByLabel("Поиск по строкам")).toHaveValue("карелия");
    await expect(panel.locator(".tp-line mark")).toHaveText("Карелия");

    const plan = "# Встреча\n\n**Начало** в 10 утра.";
    await open("План.markdown", Buffer.from(`\ufeff${plan}`, "utf16le"));
    await expect(article.getByRole("heading", { name: "Встреча" })).toBeVisible();
    await expect(article.locator("strong")).toHaveText("Начало");
    await button("Отчёт.md").click();
    await expect(encoding).toHaveValue("utf-8");
    await expect(panel.locator(".tp-line mark")).toHaveText("Карелия");
    await button("Просмотр").click();
    await expect(heading).toBeVisible();
    await expect(search).toHaveValue("карелия");

    await button("План.markdown").click();
    await expect(article.getByRole("heading", { name: "Встреча" })).toBeVisible();
    await button("Редактировать копию").click();
    await panel.getByLabel("Режим холста").selectOption("source");
    const editor = panel.getByLabel("Исходный текст");
    await expect(editor).toHaveValue(plan);
    await editor.fill("# Новое время");
    await expect(panel.getByText("Сохранено", { exact: true })).toBeVisible();
    await button("План.markdown").first().click();
    await expect(article.getByRole("heading", { name: "Встреча" })).toBeVisible();
    expect(requested).toEqual([]);
    expect(env.fake.maxInFlight()).toBe(0);
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});

test("Готовый Markdown из чата открывается для чтения в Luna, программа по умолчанию доступна отдельно", async () => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    await stubFolderDialog(app, env.site);
    const projects = page.getByRole("navigation", { name: "Проекты" });
    await projects.getByRole("button", { name: "Открыть папку" }).click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    const theme = page.getByRole("switch", { name: "Тёмная тема" });
    if ((await theme.getAttribute("aria-checked")) !== "true") await theme.click();
    await expect(theme).toHaveAttribute("aria-checked", "true");
    const box = page.getByRole("combobox", { name: "Сообщение для Luna" });
    const send = page.getByRole("button", { name: "Отправить", exact: true });
    await box.fill("напиши файл PROJECT_REPORT.md");
    await expect(send).toBeEnabled();
    await box.press("Enter");
    await page.locator("fieldset.approval").getByRole("button", { name: "Разрешить" }).click();
    const feed = page.getByRole("log", { name: "Лента задачи" });
    const doc = feed.locator(".doc-list").filter({ hasText: "PROJECT_REPORT.md" });
    await expect(doc).toBeVisible();
    await expect(send).toBeVisible();
    const capture = { scale: "css" as const, animations: "disabled" as const };
    await page.mouse.move(0, 0);
    await doc.screenshot({ ...capture, path: test.info().outputPath("report-dark.png") });
    await doc.getByRole("button", { name: "Открыть PROJECT_REPORT.md" }).click();
    const panel = page.locator(".canvas-panel");
    await expect(panel.getByRole("heading", { name: "Заметки по сайту" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Открыть в системе" })).toHaveAttribute(
      "title",
      /по умолчанию/,
    );
    await panel.screenshot({ ...capture, path: test.info().outputPath("reader-dark.png") });
    await panel.getByRole("button", { name: "Закрыть холст" }).click();
    for (const name of ["Смета ремонта.xlsx", "Осмотр.docx", "Тарифы.pdf", "Данные.csv"])
      writeFileSync(join(env.site, name), "тест");
    await box.fill("Собери документы по квартирам");
    await expect(send).toBeEnabled();
    await box.press("Enter");
    const group = feed.locator(".doc-list").filter({ hasText: "Смета ремонта.xlsx" });
    await expect(group.locator(".doc-card")).toHaveCount(3);
    await expect(send).toBeVisible();
    await group.screenshot({ ...capture, path: test.info().outputPath("group-dark.png") });
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
