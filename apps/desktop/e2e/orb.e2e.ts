import { readFileSync } from "node:fs";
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
    // Проверяем реальную панель с минимальным окном и максимальным числом строк.
    await page.getByRole("slider", { name: "Ширина окна" }).press("Home");
    await page.getByRole("slider", { name: "Высота окна" }).press("Home");
    await rows.press("End");
    await page.getByRole("button", { name: "Применить", exact: true }).click();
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
    const profile = panel.locator(".oq-profile");
    await expect(profile).toHaveText("Основной");
    await profile.click();
    const options = panel.getByRole("group", { name: "Кто ответит" });
    await expect(options.getByText("Ревьюер")).toBeVisible();
    await panel.keyboard.press("Escape");
    await expect(options).toBeHidden();
    await profile.click();
    await options.getByText("Аналитик").click();
    await expect(profile).toHaveText("Аналитик");
    await expect(input).toHaveValue("привет из сферы");
    await panel.locator("[data-action=send]").click();
    await expect(panel.locator(".oq-answer")).toContainText("Ответ Luna");
    await expect(input).toHaveValue("");
    for (const [name, tip] of [
      ["Копировать", "Копировать ответ"],
      ["Новый запрос", "Новый запрос"],
      ["Меню Луны", "Меню Луны"],
    ] as const) {
      const button = panel.getByRole("button", { name, exact: true });
      await button.hover();
      const hint = button.locator(".oq-tip");
      await expect(hint).toHaveText(tip);
      await expect(hint).toBeInViewport({ ratio: 1 });
      if (name === "Новый запрос") await panel.screenshot({ path: info.outputPath("tooltip.png") });
    }
    await input.hover();
    await expect(panel.locator(".oq-tip:visible")).toHaveCount(0);
    await panel.screenshot({ path: info.outputPath("panel.png") });
    await profile.click();
    await options.getByText("Основной").click();
    await expect(panel.locator(".oq-author small")).toHaveText("Прошлый ответ");
    await expect(panel.locator(".oq-author bdi")).toHaveText("Аналитик");
    await expect(panel.locator(".oq-next")).toContainText("Основной");
    await panel.screenshot({ path: info.outputPath("switch.png") });
    await panel.keyboard.press("Escape");
    await expect.poll(visible).toEqual(["orb"]);
    await orb.evaluate(`(()=>{const el=document.querySelector(".orb-trigger");
      const transfer = new DataTransfer();
      transfer.items.add(new File(["Встреча в пятницу"], "Заметки.txt", { type: "text/plain" }));
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );
    })()`);
    const attachments = panel.getByRole("button", { name: /^Вложения/ });
    const list = panel.getByRole("list", { name: "Вложения" });
    await expect(attachments).toContainText("Заметки.txt");
    await expect(list).toHaveCount(0);
    await input.fill("обработай заметки");
    const png = readFileSync(new URL("../build/icon.png", import.meta.url), "base64");
    await panel.evaluate(`(()=>{
      const clipboard=new DataTransfer();
      const bytes=Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0));
      clipboard.items.add(new File([bytes],"Снимок.png",{type:"image/png"}));
      clipboard.items.add(new File(["a,b"],"Данные.csv",{type:"text/csv"}));
      document.querySelector("textarea").dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:clipboard}));
    })()`);
    await expect(attachments).toContainText("3 файла");
    await expect(attachments).toHaveAttribute("aria-expanded", "false");
    await expect(attachments.locator("img")).toHaveCount(1);
    await attachments.click();
    await expect(list.getByRole("listitem")).toHaveCount(3);
    await expect(input).toHaveAttribute("rows", "5");
    await expect(panel.locator(".orb-quick")).toHaveCSS("max-height", "280px");
    await expect
      .poll(() =>
        panel.evaluate<boolean>(`(() => {
          const panel = document.querySelector(".orb-quick");
          const list = panel.querySelector(".material-list");
          return panel.scrollHeight <= panel.clientHeight && panel.scrollWidth <= panel.clientWidth
            && list.clientHeight >= 44 && list.scrollHeight > list.clientHeight;
        })()`),
      )
      .toBe(true);
    await expect(input).toBeInViewport({ ratio: 1 });
    await expect(panel.locator("[data-action=send]")).toBeInViewport({ ratio: 1 });
    await expect
      .poll(() =>
        panel
          .locator(".oq-file img")
          .evaluate((image) => (image as unknown as { naturalWidth: number }).naturalWidth),
      )
      .toBeGreaterThan(0);
    await list.getByRole("button", { name: "Посмотреть Снимок.png" }).click();
    const viewer = panel.getByRole("dialog", { name: "Снимок.png" });
    await expect(viewer).toBeVisible();
    await panel.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    await expect.poll(visible).toEqual(["orb", "panel"]);
    await expect(input).toHaveValue("обработай заметки");
    await list.getByRole("button", { name: "Посмотреть Заметки.txt" }).click();
    const textPanel = panel.getByRole("dialog", { name: "Заметки.txt" });
    await expect(textPanel.getByText("Встреча в пятницу")).toBeVisible();
    await panel.keyboard.press("Escape");
    await expect(textPanel).toHaveCount(0);
    await expect(input).toHaveValue("обработай заметки");
    await panel.getByRole("button", { name: "Убрать файл Данные.csv" }).click();
    await expect(panel.locator(".oq-file")).toHaveCount(2);
    await panel.locator(".orb-quick").screenshot({ path: info.outputPath("attachments.png") });
    await panel.locator("[data-action=send]").click();
    await expect(attachments).toHaveCount(0);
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
