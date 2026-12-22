import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { alive, launchApp, makeProfileEnv, serverPid, stubFolderDialog } from "./fixtures.ts";

test("D7.2 · автономная установка из папки, отзыв и удаление", async ({}, testInfo) => {
  const env = await makeProfileEnv();
  try {
    const path = join(env.root, "Мой пакет");
    mkdirSync(join(path, "skills", "decisions"), { recursive: true });
    writeFileSync(
      join(path, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "meeting-notes",
        version: "1.0.0",
        description: "Итоги встречи",
      }),
    );
    writeFileSync(
      join(path, "skills", "decisions", "SKILL.md"),
      "---\nname: decisions\ndescription: Находит решения и сроки\n---\nПодготовь список решений.",
    );
    for (const fresh of [true, false]) {
      const { page, app } = await launchApp(env, [
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--proxy-server=socks5://127.0.0.1:0",
      ]);
      const external: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (/^(https?|wss?):$/.test(url.protocol) && url.hostname !== "127.0.0.1")
          external.push(url.hostname);
      });
      try {
        if (fresh) {
          await page.waitForLoadState("domcontentloaded");
          await page.evaluate(() => localStorage.setItem("luna.theme", "dark"));
          await page.reload();
        }
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        const rail = page.getByRole("navigation", { name: "Проекты" });
        await expect(rail).toBeVisible({ timeout: 30000 });
        await stubFolderDialog(app, env.site);
        await rail.getByRole("button", { name: "Открыть папку" }).click();
        await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
        await button("Новая задача").click();
        await expect(page.locator(".status-line__offline")).toHaveText("Офлайн");
        await rail.getByRole("button", { name: "Настройки" }).click();
        await button("Плагины").click();
        await button("Список").click();
        const before = env.fake.requests();
        if (fresh) {
          await expect(button("Добавить Итоги встреч")).toBeVisible();
          await page.screenshot({
            path: testInfo.outputPath("catalog.png"),
            animations: "disabled",
            scale: "css",
          });
          await button("Добавить Итоги встреч").click();
          await button("Добавить в библиотеку").click();
          await expect(page.getByRole("switch", { name: "Итоги встреч" })).not.toBeChecked();
          const toggle = page.getByRole("switch", { name: "Итоги встреч" });
          await page.locator("label.st-switch").filter({ has: toggle }).click();
          const profile = page.getByRole("combobox", { name: "Профиль", exact: true });
          await profile.selectOption({
            label:
              (await profile.locator("option").filter({ hasText: "Основной" }).textContent()) ?? "",
          });
          await button("Включить для профиля").click();
          await button("Подтвердить").click();
          await expect(toggle).toBeChecked();
          await stubFolderDialog(app, path);
          await button("Добавить вручную").click();
          await button("Из папки").click();
          const item = page.getByRole("checkbox", { name: /decisions/ });
          await expect(item).not.toBeChecked();
          await item.check();
          await page.screenshot({ path: testInfo.outputPath("review.png") });
          await button("Добавить в библиотеку").click();
          await expect(button("Открыть meeting-notes")).toBeVisible();
          rmSync(path, { recursive: true });
        }
        await button("Открыть meeting-notes").click();
        if (fresh) {
          const profiles = page.getByRole("combobox", { name: "Профиль", exact: true });
          const target = profiles.locator("option").filter({ hasText: "Основной" });
          await expect(target).toHaveCount(1);
          await profiles.selectOption({ label: (await target.textContent()) ?? "" });
          await button("Включить для профиля").click();
        } else {
          await button("Отключить везде").click();
        }
        await button("Подтвердить").click();
        await expect(button("Открыть meeting-notes")).toBeVisible();
        await page.screenshot({
          path: testInfo.outputPath(fresh ? "library.png" : "disabled.png"),
        });
        if (!fresh) {
          await button("Открыть meeting-notes").click();
          await button("Удалить").click();
          await button("Подтвердить").click();
          await expect(button("Открыть meeting-notes")).toHaveCount(0);
        }
        expect(env.fake.requests()).toEqual(before);
        expect(external).toEqual([]);
      } finally {
        const pid = serverPid(env);
        await app.close();
        if (pid !== null) await expect.poll(() => alive(pid)).toBe(false);
        expect(env.disabledMcpStarts()).toBe(0);
      }
    }
  } finally {
    await env.dispose();
  }
});
