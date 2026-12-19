import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

test("HTML запускается по кнопке, выделение и сайт без доступа к мосту Luna", async ({}, info) => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  const html =
    '<button id="chart" onclick="this.textContent=42">Продажи</button><script>window.addEventListener("click",()=>document.title="action",true);document.title=[typeof require,typeof process,typeof window.luna].join("-")</script>';
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`${html}<img src="/test.png">`);
  });
  try {
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("Нет порта");
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    const input = page.getByLabel("Файл для просмотра", { exact: true });
    await input.setInputFiles({
      name: "Обзор.html",
      mimeType: "text/html",
      buffer: Buffer.from(html),
    });
    const panel = page.locator(".canvas-panel");
    const inspect = panel.getByRole("button", { name: "Выбрать элемент" });
    const guest = () =>
      app.evaluate(({ webContents }) =>
        webContents
          .getAllWebContents()
          .filter((w) => w.getURL().includes("://preview/"))
          .map((w) => w.getTitle()),
      );
    await expect(panel.getByRole("button", { name: "Запустить" })).toBeEnabled();
    expect(await guest()).toEqual([]);
    await panel.getByRole("button", { name: "Запустить" }).click();
    await expect(inspect).toBeEnabled();
    await expect.poll(guest).toEqual(["undefined-undefined-undefined"]);
    await panel.getByRole("button", { name: "Телефон" }).click();
    await expect
      .poll(async () => (await panel.locator(".live-surface").boundingBox())?.width)
      .toBeLessThanOrEqual(375);
    await inspect.click();
    const click = () =>
      app.evaluate(({ webContents }) => {
        const w = webContents.getAllWebContents().find((w) => w.getURL().includes("://preview/"));
        if (!w) throw Error("Нет страницы");
        w.sendInputEvent({ type: "mouseDown", x: 19, y: 16, button: "left", clickCount: 1 });
        w.sendInputEvent({ type: "mouseUp", x: 19, y: 16, button: "left", clickCount: 1 });
      });
    await expect
      .poll(async () => {
        if (!(await page.getByRole("alertdialog").count())) await click();
        return page.getByRole("alertdialog").count();
      })
      .toBe(1);
    expect(await guest()).toEqual(["undefined-undefined-undefined"]);
    await page.getByRole("alertdialog").getByRole("button", { name: "Отмена" }).click();
    await expect
      .poll(async () => {
        await click();
        return guest();
      })
      .toEqual(["action"]);
    await panel.getByRole("button", { name: "Обновить" }).click();
    await expect.poll(guest).toEqual(["undefined-undefined-undefined"]);
    await expect(inspect).toBeEnabled();
    await panel.getByRole("button", { name: "Новая вкладка" }).click();
    await page.getByRole("button", { name: "Локальный сайт" }).click();
    await expect.poll(guest).toEqual(["undefined-undefined-undefined"]);
    await panel.getByRole("button", { name: "Обзор.html", exact: true }).click();
    await expect(inspect).toBeEnabled();
    await click();
    await expect.poll(guest).toEqual(["action"]);
    await panel.getByRole("button", { name: "Локальный сайт", exact: true }).click();
    const field = page.getByLabel("Адрес локальной страницы");
    await field.fill(`http://127.0.0.1:${addr.port}/dashboard`);
    await field.press("Enter");
    await expect(inspect).toBeEnabled();
    await expect
      .poll(async () => (await guest()).sort())
      .toEqual(["action", "undefined-undefined-undefined"]);
    await page.screenshot({ path: info.outputPath("live.png"), scale: "css" });
    await panel.getByRole("button", { name: "Закрыть вкладку «Локальный сайт»" }).click();
    await expect.poll(guest).toEqual(["action"]);
    await panel.getByRole("button", { name: "Закрыть вкладку «Обзор.html»" }).click();
    await expect.poll(guest).toEqual([]);
    expect(paths).toEqual(["/dashboard"]);
  } finally {
    server.close();
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
