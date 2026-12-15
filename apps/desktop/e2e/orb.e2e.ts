import { expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv } from "./fixtures.ts";

test("D5 · из настроек в сферу, черновик, запрос и возврат", async ({}, info) => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    const errors: string[] = [];
    app.context().on("weberror", (e) => errors.push(e.error().message));
    const visible = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .filter((w) => w.isVisible())
          .map((w) => w.webContents.getURL().split("#")[1] || "main")
          .sort(),
      );
    const overlay = async (role: string) => {
      await expect.poll(() => app.windows().some((w) => w.url().endsWith(`#${role}`))).toBe(true);
      const w = app.windows().find((w) => w.url().endsWith(`#${role}`));
      if (!w) throw Error(`Нет окна ${role}`);
      return w;
    };
    await page.getByRole("button", { name: "Настройки", exact: true }).click({ timeout: 15000 });
    await page.getByRole("button", { name: "Внешний вид" }).click();
    await page.getByRole("button", { name: "Быстрая панель", exact: true }).click();
    const rows = page.getByRole("slider", { name: "Высота поля ввода" });
    await rows.press("End");
    const example = page.locator(".orb-example textarea");
    await expect(example).toHaveAttribute("rows", "5");
    await page.screenshot({ path: info.outputPath("wide.png") });
    const size = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw Error("Нет окна");
      if (win.isMaximized()) win.unmaximize();
      const original = win.getContentSize();
      win.setContentSize(720, 520);
      return original;
    });
    await expect.poll(() => page.evaluate<number>("window.innerWidth")).toBeLessThan(800);
    await page.evaluate(
      'document.querySelector(\'[aria-label="Высота поля ввода"]\').scrollIntoView({block:"end"})',
    );
    await expect(page.locator(".orb-desk")).toBeInViewport({ ratio: 0.98 });
    await expect(example).toBeInViewport({ ratio: 0.98 });
    await expect(rows).toBeInViewport({ ratio: 0.98 });
    await rows.click({ trial: true });
    await page.screenshot({ path: info.outputPath("narrow.png") });
    await app.evaluate(({ BrowserWindow }, original) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(original[0] ?? 1100, original[1] ?? 760);
    }, size);
    await expect
      .poll(() => page.evaluate<number>("window.innerWidth"))
      .toBeGreaterThanOrEqual((size[0] ?? 1100) - 2);
    await page.getByRole("button", { name: "Отменить", exact: true }).click();
    await page.getByRole("button", { name: "Значок", exact: true }).click();
    const toggle = page.getByRole("switch", { name: /Показывать плавающую Луну/ });
    await page.evaluate(
      'document.querySelector(".orb-controls .st-switch").scrollIntoView({block:"center"})',
    );
    await toggle.locator("..").click();
    await expect(toggle).toBeChecked();
    await page.evaluate('document.querySelector(".orb-layout").scrollIntoView({block:"start"})');
    await page.screenshot({ path: info.outputPath("settings.png") });
    await page
      .locator(".orb-settings")
      .getByRole("button", { name: "Свернуть в Луну", exact: true })
      .click();
    const orb = await overlay("orb");
    await expect.poll(visible).toEqual(["orb"]);
    const sphere = orb.locator(".orb-trigger");
    await sphere.click();
    const panel = await overlay("panel");
    await expect.poll(visible).toEqual(["orb", "panel"]);
    const input = panel.locator("textarea");
    await expect(input).toBeFocused();
    await expect(input).toHaveCSS("outline-style", "none");
    await input.fill("привет из сферы");
    await panel.keyboard.press("Escape");
    await expect.poll(visible).toEqual(["orb"]);
    await sphere.click({ button: "right" });
    await panel.locator("[data-action=input]").click();
    await expect(input).toHaveValue("привет из сферы");
    await panel.locator("[data-action=send]").click();
    await expect(panel.locator(".oq-answer")).toContainText("Ответ Luna");
    await panel.screenshot({ path: info.outputPath("panel.png") });
    await panel.keyboard.press("Escape");
    await expect.poll(visible).toEqual(["orb"]);
    await orb.evaluate(`(()=>{const el=document.querySelector(".orb-trigger");
      const transfer = new DataTransfer();
      transfer.items.add(new File(["Встреча в пятницу"], "Заметки.txt", { type: "text/plain" }));
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );
    })()`);
    await expect(panel.locator(".oq-file")).toContainText("Заметки.txt");
    await input.fill("обработай заметки");
    await panel.locator("[data-action=send]").click();
    await expect(panel.locator(".oq-file")).toHaveCount(0);
    await expect(panel.locator(".oq-answer")).toContainText("обработай заметки");
    await input.fill("расскажи");
    await panel.locator("[data-action=send]").click();
    const answer = panel.locator(".oq-answer");
    await expect(answer.locator("strong").first()).toHaveText("страницы");
    await expect(answer.locator("li code").first()).toHaveText("index.html");
    await expect(answer).not.toContainText("**страницы**");
    await expect
      .poll(() =>
        panel.evaluate<boolean>(
          'document.querySelector(".oq-answer")?.scrollHeight>document.querySelector(".oq-answer")?.clientHeight',
        ),
      )
      .toBe(true);
    await expect
      .poll(() =>
        panel.evaluate<boolean>(
          'document.querySelector(".oq-prompt").getBoundingClientRect().bottom<=innerHeight',
        ),
      )
      .toBe(true);
    await panel.getByRole("button", { name: "Меню Луны" }).click();
    await panel.locator("[data-action=settings]").click();
    await expect.poll(visible).toEqual(["main"]);
    await page.evaluate(
      'document.querySelector(".orb-controls .st-switch").scrollIntoView({block:"center"})',
    );
    await toggle.locator("..").click();
    await expect(toggle).not.toBeChecked();
    await expect(page.getByRole("button", { name: "Свернуть в Луну" })).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
