import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

const marker = "LUNA_D2_OFFLINE";
const hit = (page: Page) => page.locator(".canvas-panel [data-source-hit]");
const box = (page: Page) => page.getByRole("combobox", { name: "Сообщение для Luna" });
const links = (page: Page) => page.locator(".feed .source-link");
async function ask(page: Page, text: string) {
  await box(page).fill(text);
  await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled();
  await box(page).press("Enter");
}

async function project() {
  const env = await makeEnv();
  const { app, page } = await launchApp(env, [
    "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ]);
  async function close() {
    await app.close();
    await env.fake.close();
    cleanup(env);
  }
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    return { app, page, env, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test("Продажи.csv · диапазон в ответе и после загрузки истории", async ({}, info) => {
  const { env, page, close } = await project();
  try {
    await page.locator('input[type="file"][multiple]').setInputFiles({
      name: "Продажи.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("Город;План;Факт\nОрёл;100;82\nКурск;100;96\nТула;100;104\n"),
    });
    await ask(page, "В каком городе самое большое отставание от плана? Укажи источник");
    await expect(links(page)).toHaveCount(1);
    const calls = env.fake.calls();
    for (const reload of [false, true]) {
      if (reload) {
        await page.reload();
        await page
          .getByRole("navigation", { name: "Проекты" })
          .getByRole("button", { name: /^сайт(:|$)/ })
          .click();
        await page.getByRole("list", { name: "Задачи" }).locator("button[data-task]").click();
      }
      await expect(links(page)).toHaveText("Продажи.csv · запись 2 · столбцы 1–3");
      await links(page).click();
      await expect(hit(page)).toHaveText(["Орёл", "100", "82"]);
      if (!reload) await page.screenshot({ path: info.outputPath("sales.png") });
    }
    expect(env.fake.calls()).toBe(calls);
  } finally {
    await close();
  }
});

test("sameNameDifferentTab · secondCitationSameTab · проверка изменённой версии", async ({}, info) => {
  const { env, page, app, close } = await project();
  try {
    const name = "checkout.log";
    const file = join(env.site, name);
    const log = `${"ok\r\n".repeat(141) + marker} 18%\r\n${marker} 42 минуты`;
    writeFileSync(file, log);
    await page.locator('input[type="file"][multiple]').setInputFiles({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from(`${marker} из вложения`),
    });
    await ask(page, "D8-check both checkout.log");
    const sources = links(page);
    await expect(sources).toHaveCount(3);
    await expect(page.locator(".source-summary")).toContainText("Проверено файлов");
    const calls = env.fake.calls();
    await sources.first().press("Enter");
    await expect(hit(page)).toContainText("из вложения");
    await sources.nth(1).click();
    await expect(hit(page)).toContainText("18%");
    await sources.nth(2).press("Space");
    await expect(hit(page)).toContainText("42 минуты");
    await expect(page.locator(".workspace-tab")).toHaveCount(2);
    await page.screenshot({ path: info.outputPath("sources-wide.png") });
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) throw Error("Нет окна Luna");
      if (window.isMaximized()) window.unmaximize();
      window.setContentSize(1320, 880);
      window.webContents.setZoomFactor(1.5);
    });
    await expect(hit(page)).toBeInViewport();
    await page.screenshot({ path: info.outputPath("sources-150.png") });
    writeFileSync(file, log.replace("18%", "12%"));
    await sources.nth(1).click();
    await expect(page.getByText("Файл изменился после ответа")).toBeVisible();
    await page.getByRole("button", { name: "Открыть текущую версию" }).click();
    await expect(page.locator(".tp-body")).toBeVisible();
    await expect(hit(page)).toHaveCount(0);
    await sources.nth(1).click();
    await page.getByRole("button", { name: "Проверить заново" }).click();
    await expect(box(page)).toHaveValue(/checkout.log/);
    await expect(page.locator(".feed .msg--luna").last()).toContainText("18%");
    expect(env.fake.calls()).toBe(calls);
  } finally {
    await close();
  }
});

for (const mode of ["project", "attachments"] as const) {
  test(`selectionAfterLoad · адреса документов и таблиц · ${mode}`, async ({}, info) => {
    const { env, page, close } = await project();
    try {
      const folder = join(env.site, "samples");
      mkdirSync(folder);
      const names = [
        "known.pdf",
        "known.xlsx",
        "known.docx",
        "known.pptx",
        "data.csv",
        "data.tsv",
        "note.md",
        "note.txt",
      ];
      const paths = names.map((name) => {
        const path = join(folder, name);
        const bytes = name.startsWith("known.")
          ? readFileSync(new URL(`../../luna/test/fixtures/materials/${name}`, import.meta.url))
          : name.endsWith("csv")
            ? `a;b\r\n"Две\nстроки";${marker}`
            : name.endsWith("tsv")
              ? `a\tb\n1\t${marker}`
              : `# Начало\r\n${marker}`;
        writeFileSync(path, bytes);
        return path;
      });
      const theme = page.getByRole("switch", { name: "Тёмная тема" });
      if ((await theme.getAttribute("aria-checked")) !== String(mode === "project"))
        await theme.click();
      if (mode === "attachments")
        await page.locator('input[type="file"][multiple]').setInputFiles(paths);
      await ask(page, `D8-check ${mode} samples`);
      await expect(links(page)).toHaveCount(names.length);
      const calls = env.fake.calls();
      for (const name of names) {
        const link = links(page).filter({ hasText: name });
        await link.click();
        await expect(page.locator('.workspace-tab [aria-pressed="true"]')).toContainText(name);
        await expect(hit(page)).toContainText(marker);
        if (name === "note.md") await expect(page.locator(".tp-markdown")).toHaveCount(0);
        if (name === "known.xlsx") await page.screenshot({ path: info.outputPath(`${mode}.png`) });
      }
      expect(env.fake.calls()).toBe(calls);
    } finally {
      await close();
    }
  });
}

test("два перехода подряд и безопасное чтение исходника", async () => {
  const { env, page, close } = await project();
  try {
    writeFileSync(
      join(env.site, "code.ts"),
      `// ${marker}${" first\n".concat("\n".repeat(201))}throw Error("${marker} second")`,
    );
    await ask(page, "D8-check project code.ts");
    await expect(links(page)).toHaveCount(2);
    await page.evaluate(
      `document.querySelectorAll(".feed .source-link").forEach(link=>link.click())`,
    );
    await expect(hit(page)).toContainText("second");
    await expect(page.locator(".workspace-tab")).toHaveCount(1);
    await expect(
      page.locator(".canvas-panel").getByRole("button", { name: /Запустить|Открыть в системе/ }),
    ).toHaveCount(0);
  } finally {
    await close();
  }
});

test("sourceInOrb · открыть исходный чат и файл из быстрой панели", async () => {
  const { app, page, close } = await project();
  try {
    await page.evaluate(
      'localStorage.setItem("luna.orb",JSON.stringify({enabled:true,motion:false}))',
    );
    await page.reload();
    await page.getByRole("button", { name: "Свернуть в мини-Луну" }).click();
    async function overlay(role: string) {
      const find = () => app.windows().find((w) => w.url().endsWith(`#${role}`));
      await expect.poll(() => !!find()).toBe(true);
      const result = find();
      if (!result) throw Error(`Не открыто окно ${role}`);
      return result;
    }
    await (await overlay("orb")).locator(".orb-trigger").click();
    const panel = await overlay("panel");
    await panel
      .locator('input[type="file"]')
      .setInputFiles({ name: "orb.txt", mimeType: "text/plain", buffer: Buffer.from(marker) });
    await panel.locator("textarea").fill("D8-check attachments");
    await panel.locator("[data-action=send]").click();
    await panel.locator(".oq-answer .source-link").click();
    await expect(links(page)).toHaveCount(1);
    await expect(hit(page)).toContainText(marker);
  } finally {
    await close();
  }
});
