import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

// У двух страниц фикстуры общий поток текста. Убираем ссылку на него только
// у второй, сохраняя смещения xref. Получается PDF с одной пустой страницей.
function mixedPdf() {
  const pdf = readFileSync(
    new URL("../../luna/test/fixtures/materials/multi-page.pdf", import.meta.url),
  );
  const key = "/Contents 6 0 R";
  const index = pdf.lastIndexOf(key);
  expect(index).toBeGreaterThan(pdf.indexOf(key));
  return pdf.fill(32, index, index + key.length);
}

test("selectPages · reuseLocalResult · распознавание из D6 без установленного модуля в CI", async ({}, info) => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    const buffer = mixedPdf();
    const result = { id: randomUUID(), page: 2, text: "Итог 42", lowConfidence: true };
    const ticket = randomUUID();
    let saved = false;
    const prepared: number[] = [];
    let images = 0;
    // Подмена только на уровне Playwright. Загрузка вложения, PDF.js, PNG и черновик настоящие.
    await page.route(/\/ocr(?:\/.*)?$/, async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const reply = (json: unknown) =>
        route.fulfill({ json, headers: { "Access-Control-Allow-Origin": "*" } });
      if (path.endsWith("/ocr"))
        return reply({
          enabled: true,
          pack: "ready",
          save: true,
          canSave: true,
          languages: ["rus", "eng"],
        });
      if (path.endsWith("/pages")) return reply({ pages: saved ? [result] : [] });
      if (path.endsWith("/prepare")) {
        const body = request.postDataJSON();
        expect(body).toMatchObject({
          origin: { kind: "material", id: expect.any(String) },
          revision: createHash("sha256").update(buffer).digest("hex"),
          rasterHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        prepared.push(body.page);
        return reply({ ticket });
      }
      if (path.endsWith(`/page/${ticket}`)) {
        expect(request.headers()["content-type"]).toBe("image/png");
        images++;
        saved = true;
        return reply(result);
      }
      if (path.endsWith("/clear")) {
        saved = false;
        return reply({});
      }
      return route.abort();
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    const calls = env.fake.calls();
    await page
      .locator('input[type="file"][multiple]')
      .setInputFiles({ name: "Скан.pdf", mimeType: "application/pdf", buffer });
    await page.getByRole("button", { name: /^Вложения черновика/ }).click();
    await page.getByRole("button", { name: "Посмотреть Скан.pdf" }).click();
    const panel = page.locator(".canvas-panel");
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    const toggle = button("Распознать текст");
    const field = panel.getByRole("textbox", { name: "Страницы" });
    await expect(panel.locator(".pdf-text")).toContainText("LUNA_D2_OFFLINE");
    await toggle.press("Enter");
    await expect(field).toHaveValue("2");
    await field.fill("1-3");
    await expect(button("Распознать")).toBeDisabled();
    await field.fill("2");
    expect(prepared).toEqual([]);
    await button("Распознать").press("Space");
    await expect(panel.getByText(/Сверьте/)).toBeVisible();
    await panel.getByText("Распознано · с. 2", { exact: true }).click();
    await expect(panel.getByText(result.text)).toBeVisible();
    await expect(page.getByTitle(/Убрать распознанный текст/)).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("ocr.png") });
    await toggle.click();
    await toggle.click();
    await expect(field).toHaveValue("2");
    await button("Использовать в сообщении").click();
    const choice = page.getByTitle(/Убрать распознанный текст/);
    await expect(choice).toContainText("Скан.pdf · с. 2");
    await button("Очистить результаты").click();
    await button("Подтвердить очистку").click();
    await expect(choice).toHaveCount(0);
    expect(saved).toBe(false);
    expect(prepared).toEqual([2]);
    expect(images).toBe(1);
    expect(env.fake.calls()).toBe(calls);
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
