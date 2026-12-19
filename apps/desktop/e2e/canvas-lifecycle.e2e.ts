import { expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

test("Многократное закрытие HTML освобождает страницы предпросмотра", async () => {
  const stress = process.env.LUNA_PREVIEW_STRESS === "1";
  if (stress) test.setTimeout(180000);
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    const input = page.getByLabel("Файл для просмотра", { exact: true });
    const panel = page.locator(".canvas-panel");
    const metrics = () =>
      app.evaluate(({ app, webContents }) => {
        const processes = app.getAppMetrics();
        return {
          pages: webContents.getAllWebContents().filter((w) => w.getURL().includes("://preview/"))
            .length,
          processes: processes.length,
          workingSetMiB: Math.round(
            processes.reduce((sum, p) => sum + p.memory.workingSetSize, 0) / 1024,
          ),
          cpu: processes.reduce((sum, p) => sum + p.cpu.percentCPUUsage, 0),
        };
      });
    const samples = [];
    for (let i = 1; i <= (stress ? 40 : 2); i++) {
      await input.setInputFiles({
        name: "Обзор.html",
        mimeType: "text/html",
        buffer: Buffer.from("<button>Обзор</button><script>document.title='ok'</script>"),
      });
      await panel.getByRole("button", { name: "Запустить", exact: true }).click();
      await expect(panel.getByRole("button", { name: "Выбрать элемент" })).toBeEnabled();
      expect((await metrics()).pages).toBe(1);
      await panel.getByRole("button", { name: "Закрыть вкладку «Обзор.html»" }).click();
      await expect(panel).toBeHidden();
      await expect.poll(async () => (await metrics()).pages).toBe(0);
      if (stress && (i === 1 || i % 10 === 0)) {
        // Замер в короткой паузе после остановки процесса, вне нагрузки от кликов.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        samples.push({ cycle: i, ...(await metrics()) });
      }
    }
    if (stress) console.table(samples);
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
