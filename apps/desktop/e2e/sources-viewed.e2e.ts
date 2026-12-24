import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { cleanup, type E2eEnv, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

async function inProject(run: (page: Page, env: E2eEnv) => Promise<void>) {
  const env = await makeEnv();
  try {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ]);
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await stubFolderDialog(app, env.site);
      await page
        .getByRole("navigation", { name: "Проекты" })
        .getByRole("button", { name: "Открыть папку" })
        .click();
      await page.getByRole("button", { name: "Новая задача", exact: true }).click();
      await run(page, env);
    } finally {
      await app.close();
    }
  } finally {
    await env.fake.close();
    cleanup(env);
  }
}

async function ask(page: Page, text: string) {
  const box = page.getByRole("combobox", { name: "Сообщение для Luna" });
  await box.fill(text);
  await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled();
  await box.press("Enter");
}

const activeTab = (page: Page) => page.locator('.workspace-tab [aria-pressed="true"]');

for (const mode of ["project", "attachments"] as const) {
  test(`Без меток и имён в ответе открываются все просмотренные файлы · ${mode}`, async () => {
    await inProject(async (page, env) => {
      // Вложения доступны только через копии чата, в проекте одноимённых файлов нет.
      const folder = join(mode === "project" ? env.site : env.root, "samples");
      mkdirSync(folder);
      const marker = "LUNA_D2_OFFLINE";
      const samples = new Map<string, string | Buffer>();
      for (const name of ["known.pdf", "known.xlsx", "known.docx", "known.pptx"]) {
        samples.set(
          name,
          readFileSync(new URL(`../../luna/test/fixtures/materials/${name}`, import.meta.url)),
        );
      }
      samples.set("data.csv", `a;b\r\n"Две\nстроки";${marker}`);
      samples.set("data.tsv", `a\tb\n1\t${marker}`);
      samples.set("sample.html", `<p>${marker}</p>`);
      samples.set("note.md", `# Начало\r\n${marker}`);
      samples.set("note.txt", `Текст\r\n${marker}`);
      samples.set("checkout.log", `ok\r\n${marker}`);
      const paths = Array.from(samples, ([name, bytes]) => {
        const path = join(folder, name);
        writeFileSync(path, bytes);
        return path;
      });
      const theme = page.getByRole("switch", { name: "Тёмная тема" });
      if ((await theme.getAttribute("aria-checked")) !== String(mode === "project"))
        await theme.click();
      if (mode === "attachments")
        await page.locator('input[type="file"][multiple]').setInputFiles(paths);

      await ask(page, `D8-viewed ${mode}`);
      const answer = page.locator(".feed .msg--luna").filter({ hasText: "Проверка завершена." });
      await expect(answer.locator(".md:not(.source-files)")).toHaveText("Проверка завершена.");
      const links = answer.locator("button.source-link");
      await expect(links.first()).toBeVisible();
      const requests = env.fake.requests();
      const more = answer.locator(".source-files details:not([open]) > summary");
      if (await more.isVisible()) {
        await expect(answer.locator("button.source-link:visible")).toHaveCount(3);
        await more.click();
      }
      await expect(links).toHaveCount(samples.size);
      for (const name of samples.keys()) {
        await links.filter({ hasText: name }).click();
        await expect(activeTab(page)).toContainText(name);
        expect(env.fake.requests()).toBe(requests);
      }
    });
  });
}

test("Заказ 142 · после комментария и write_todos только итог ведёт к строке оплаты", async ({}, info) => {
  await inProject(async (page, env) => {
    const theme = page.getByRole("switch", { name: "Тёмная тема" });
    if ((await theme.getAttribute("aria-checked")) !== "true") await theme.click();
    const line = "Заказ 142 — отказ оплаты PAY-408";
    writeFileSync(join(env.site, "Оплата.log"), `${"ok\r\n".repeat(141)}${line}\r\nok`);
    await ask(page, "D8-viewed Почему не прошла оплата заказа 142?");
    const reply = page.locator(".feed__reply");
    const messages = reply.locator(".msg--luna .md:not(.source-files):visible");
    await expect(messages).toHaveText(["Ошибка PAY-408"]);
    const work = reply.getByRole("button", { name: /^Ход работы · \d+ шага/ });
    await expect(work).toHaveAttribute("aria-expanded", "false");
    await expect(reply.locator(".steps:visible")).toHaveCount(0);
    const link = reply
      .locator(".msg--luna")
      .filter({ hasText: "Ошибка PAY-408" })
      .locator("button.source-link");
    await expect(link).toHaveText("Оплата.log · строка 142");
    await expect(reply).toHaveCount(1);
    await expect(reply.locator(".profile-avatar")).toHaveCount(1);
    await expect(page.locator(".feed .source-link")).toHaveCount(1);
    const requests = env.fake.requests();
    await link.click();
    await expect(activeTab(page)).toContainText("Оплата.log");
    await expect(page.locator(".canvas-panel [data-source-hit]")).toContainText(line);
    await page.screenshot({ path: info.outputPath("order.png"), scale: "css" });
    const mode = page.getByRole("button", { name: "Все шаги", exact: true });
    await mode.click();
    await expect(work).toHaveAttribute("aria-expanded", "true");
    await expect(messages).toHaveCount(2);
    await mode.click();
    await expect(work).toHaveAttribute("aria-expanded", "false");
    await work.press("Enter");
    await expect(work).toHaveAttribute("aria-expanded", "true");
    await expect(reply.locator(".work-details")).toHaveCSS("transition-duration", "0s");
    await expect(reply.locator(".answer-part[data-enter]")).toHaveCount(0);
    await expect(messages).toHaveText(["Ошибка PAY-408", "Нашла запись об оплате."]);
    await expect(reply.locator(".steps:visible")).toHaveCount(2);
    await expect(reply.locator(".profile-avatar")).toHaveCount(1);
    await expect(page.locator(".feed .source-link")).toHaveCount(1);
    expect(env.fake.requests()).toBe(requests);
    await page.evaluate(`{
      const feed = document.querySelector(".feed");
      feed.style.height = "165px";
      feed.scrollTop = feed.scrollHeight;
    }`);
    const avatar = await reply.locator(".profile-avatar").boundingBox();
    const group = await reply.boundingBox();
    const feed = await page.locator(".feed").boundingBox();
    if (!avatar || !group || !feed) throw Error("Не видна линия профиля");
    expect(avatar.y).toBeGreaterThan(group.y + 12);
    expect(avatar.y).toBeGreaterThanOrEqual(feed.y);
    expect(avatar.y + avatar.height).toBeLessThanOrEqual(group.y + group.height + 1);
  });
});

test("Сводка поиска отделяет источник от таблицы и скана", async ({}, info) => {
  await inProject(async (page, env) => {
    const mixed = readFileSync(
      new URL("../../luna/test/fixtures/materials/multi-page.pdf", import.meta.url),
      "latin1",
    );
    writeFileSync(
      join(env.site, "Счёт.pdf"),
      mixed.replace("/Contents 6 0 R", " ".repeat(15)),
      "latin1",
    );
    writeFileSync(
      join(env.site, "Продажи.csv"),
      "Город;План;Факт\nОрёл;100;82\nКурск;100;96\nТула;100;104",
    );
    writeFileSync(
      join(env.site, "Оплата.log"),
      `${"ok\n".repeat(141)}Заказ 142 — отказ оплаты PAY-408`,
    );
    await ask(page, "D8-details Найди причину ошибки оплаты заказа 142");
    const summary = page.locator(".feed .source-summary");
    await expect(summary).toHaveCount(1);
    await expect(page.locator(".feed .source-link:visible")).toHaveText([
      "Оплата.log · строка 142",
    ]);
    await expect(page.locator(".feed")).not.toContainText("Поиск не завершён");
    const requests = env.fake.requests();
    await summary.locator("summary").press("Enter");
    await expect(summary).toContainText("Счёт.pdf · стр. 1");
    await expect(summary).toContainText("В файле «Продажи.csv»");
    await expect(summary.getByRole("button", { name: "Продолжить чтение" })).toBeVisible();
    await page.screenshot({ path: info.outputPath("details.png"), scale: "css" });
    await summary.getByRole("button", { name: "Продажи.csv" }).click();
    await expect(activeTab(page)).toContainText("Продажи.csv");
    expect(env.fake.requests()).toBe(requests);
  });
});

for (const extension of ["png", "jpeg"])
  for (const mode of ["project", "attachments"] as const) {
    test(`Изображение без OCR и без метки в ответе · ${extension} · ${mode}`, async () => {
      await inProject(async (page, env) => {
        const name = `pixel.${extension}`;
        const bytes =
          extension === "jpeg"
            ? readFileSync(
                new URL("../../luna/test/fixtures/materials/pixel.jpeg", import.meta.url),
              )
            : readFileSync(
                new URL("../../luna/test/fixtures/materials/pixel.png", import.meta.url),
              );
        if (mode === "project") writeFileSync(join(env.site, name), bytes);
        else
          await page
            .locator('input[type="file"][multiple]')
            .setInputFiles({ name, mimeType: `image/${extension}`, buffer: bytes });
        await ask(page, `D8-image ${mode} ${name}`);
        const link = page.locator(".feed .source-link");
        await expect(link).toHaveText(name);
        await link.click();
        await expect(activeTab(page)).toContainText(name);
        await expect(page.locator(".canvas-panel img").first()).toBeVisible();
      });
    });
  }

test("Ход работы · ссылка доступна до завершения, ответ дополняется под ней", async ({}, info) => {
  await inProject(async (page, env) => {
    const gate = env.fake.holdAfterTool();
    const first = env.fake.hold("Сверь план и проверь журнал");
    try {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      writeFileSync(join(env.site, "Проверка.log"), "OK");
      await page.locator('input[type="file"][multiple]').setInputFiles({
        name: "Продажи.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("Город;План;Факт\nОрёл;100;82\n"),
      });
      await ask(page, "Сверь план и проверь журнал");
      const feed = page.locator(".feed");
      const line = feed.locator(".work-steps");
      await expect(line).toHaveText("Обдумываю запрос");
      await expect(feed.locator(".msg__author")).toHaveText("Основной");
      await page.evaluate(`(() => {
        const feed = document.querySelector(".feed");
        let reveals = 0;
        feed.addEventListener("animationstart", (event) => {
          if (event.animationName !== "answer-reveal") return;
          feed.dataset.reveals = ++reveals;
          if (reveals === 2) {
            const animation = event.target.getAnimations().find(a => a.animationName === "answer-reveal");
            animation.pause();
            animation.currentTime = animation.effect.getTiming().duration / 2;
          }
        });
      })()`);
      first.open();
      await expect(line).toHaveText("Сверяю результаты");
      const source = feed.getByRole("button", { name: /Продажи.csv · запись 2/ });
      await expect(source).toBeVisible();
      await expect(feed.locator(".answer-part")).toHaveCount(1);
      await expect(feed).toHaveAttribute("data-reveals", "1");
      await page.screenshot({
        path: info.outputPath("progress.png"),
        scale: "css",
        animations: "disabled",
      });
      await source.click();
      await expect(page.locator(".canvas-panel [data-source-hit]")).toHaveText([
        "Орёл",
        "100",
        "82",
      ]);
      await line.click();
      await expect(feed.getByText("показать шаги")).toBeVisible();
      await line.click();
      gate.open();
      await expect(line).toHaveText("Ход работы · 1 шаг");
      await expect(feed.locator(".answer-part")).toHaveCount(2);
      await expect(feed.getByText("В журнале нет отклонений.")).toBeVisible();
      await expect(source).toBeVisible();
      await expect(feed.locator(".work-steps[data-live]")).toHaveCount(0);
      await expect(feed.locator(".source-files .source-link")).toHaveText("Проверка.log");
      expect(env.fake.calls()).toBe(2);
      // На середине появления переключение шагов не должно ни закончить,
      // ни перезапустить начатое движение.
      await expect(feed).toHaveAttribute("data-reveals", "2");
      const frame = () =>
        page.evaluate<{ height: number; full: number; opacity: number; time: number }>(`(() => {
        const part = document.querySelectorAll(".feed .answer-part")[1];
        const animation = part.getAnimations().find(a => a.animationName === "answer-reveal");
        return {
          height: part.offsetHeight,
          full: part.firstElementChild.scrollHeight,
          opacity: Number(getComputedStyle(part).opacity),
          time: animation?.currentTime,
        };
      })()`);
      const midway = await frame();
      expect(midway.height / midway.full).toBeCloseTo(0.5, 1);
      expect(midway.opacity).toBeGreaterThan(0);
      expect(midway.opacity).toBeLessThan(1);
      expect(midway.time).toBeGreaterThan(200);
      await line.click();
      await expect(line).toHaveAttribute("aria-expanded", "true");
      expect(await frame()).toEqual(midway);
      await line.click();
      await expect(line).toHaveAttribute("aria-expanded", "false");
      expect(await frame()).toEqual(midway);
      await page.evaluate(
        `document.querySelectorAll(".feed .answer-part")[1].getAnimations()[0].play()`,
      );
      await expect(feed.locator(".answer-part[data-enter]")).toHaveCount(0);
      const shown = await frame();
      expect(shown.height).toBe(shown.full);
      expect(shown.opacity).toBe(1);
      // Сверяем фактическую длину линии и высоту шагов в середине обоих переходов.
      await expect(feed.locator(".work-details")).toHaveCount(0);
      const motion = await page.evaluate<{
        closed: number;
        opened: number;
        opening: { line: number; height: number };
        closing: { line: number; height: number };
        end: number;
        drift: number;
      }>(`(async () => {
        const button = document.querySelector(".feed .work-steps");
        const feed = button.closest(".feed");
        feed.style.height = "150px";
        feed.scrollTop = feed.scrollHeight;
        await new Promise(requestAnimationFrame);
        const top = button.getBoundingClientRect().top;
        const reply = button.closest(".feed__reply");
        const margin = reply.querySelector(".feed__margin");
        const length = () => parseFloat(getComputedStyle(margin, "::after").height);
        const toggle = async () => {
          button.click();
          await new Promise(requestAnimationFrame);
          const list = reply.querySelector(".work-details");
          const animation = list?.getAnimations()[0];
          if (!animation) throw Error("Нет перехода высоты шагов");
          animation.pause();
          animation.currentTime = animation.effect.getTiming().duration / 2;
          const middle = { line: length(), height: list.offsetHeight };
          animation.finish();
          await new Promise(requestAnimationFrame);
          return middle;
        };
        const closed = length();
        const opening = await toggle();
        const opened = length();
        const drift = button.getBoundingClientRect().top - top;
        const closing = await toggle();
        feed.style.removeProperty("height");
        return { closed, opening, opened, closing, end: length(), drift };
      })()`);
      const halfway = (motion.opened - motion.closed) / 2;
      expect(halfway).toBeGreaterThan(0);
      for (const middle of [motion.opening, motion.closing]) {
        expect(Math.abs(middle.height - halfway)).toBeLessThan(1);
        expect(Math.abs(middle.line - motion.closed - middle.height)).toBeLessThan(1);
      }
      expect(motion.end).toBeCloseTo(motion.closed);
      expect(Math.abs(motion.drift)).toBeLessThan(1);
      await expect(feed.locator(".work-details")).toHaveCount(0);
      await line.click();
      await expect(feed.locator(".work-details")).toHaveCSS(
        "grid-template-rows",
        /^[1-9][0-9.]*px$/,
      );
      await line.click();
      await line.click();
      await expect(line).toHaveAttribute("aria-expanded", "true");
      await expect(feed.getByText("показать шаги")).toBeVisible();
      await line.click();
      await expect(feed.locator(".work-details")).toHaveCount(0);
      await page.evaluate(
        "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
      );
      expect(await feed.getAttribute("data-reveals")).toBe("2");
      expect(await frame()).toEqual(shown);
      await page.screenshot({
        path: info.outputPath("result.png"),
        scale: "css",
        animations: "disabled",
      });
    } finally {
      first.open();
      gate.open();
    }
  });
});
