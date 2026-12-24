import { type ElectronApplication, expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

const start = "План поездки";
const original = "Едем в Тулу";
const oldEnd = "Посетим музей пряника";
const revised = "Едем в Казань";
const mainEnd = "Остановимся в центре";
const branchEnd = "Выберем отель у озера";

test("Копирование, правка сообщения, версии чата и независимая ветка после перезагрузки", async ({}, info) => {
  const env = await makeEnv();
  const prompts: string[][] = [];
  env.fake.observe(({ users }) => prompts.push(users));
  let app: ElectronApplication | undefined;
  try {
    const desktop = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ]);
    app = desktop.app;
    const { page } = desktop;
    const rail = page.getByRole("navigation", { name: "Проекты" });
    const tasks = page.getByRole("list", { name: "Задачи", exact: true });
    const root = tasks.locator(".task-row:not([data-branch]) button[data-task]");
    const branch = tasks.getByRole("list", { name: /^Ветки/ }).locator("button[data-task]");
    const chat = page.locator("main[data-session]");
    const feed = page.getByRole("log", { name: "Лента задачи" });
    const parentTitle = /^К исходному ответу · .+/;
    const toBranch = feed.getByRole("button", { name: /^Ветка · / });
    const composer = page.getByRole("combobox", { name: "Сообщение для Luna" });
    const current = tasks.locator('button[data-task][aria-current="true"]');
    const reply = (text: string) => `Ответ Luna: ${text}`;
    const message = (text: string) => feed.locator(".user-message").filter({ hasText: text });

    async function sessionId() {
      const id = await chat.getAttribute("data-session");
      if (!id) throw new Error("У открытого чата нет идентификатора");
      return id;
    }

    async function send(text: string) {
      await composer.fill(text);
      await page.getByRole("button", { name: "Отправить", exact: true }).click();
      await expect(feed).toContainText(reply(text));
      await expect(current).toHaveClass(/task--idle/);
    }

    async function history(...texts: string[]) {
      await expect(feed.locator(".msg--user .msg__text, .msg--luna .md")).toHaveText(
        texts.flatMap((text) => [text, reply(text)]),
      );
    }

    async function action(text: string, name: string) {
      const row = message(text);
      await row.hover();
      await row.getByRole("button", { name, exact: true }).click();
    }

    await expect(rail).toBeVisible({ timeout: 30_000 });
    await stubFolderDialog(app, env.site);
    await rail.getByRole("button", { name: "Открыть папку" }).click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    await send(start);
    await send(original);
    await send(oldEnd);
    await history(start, original, oldEnd);
    const firstId = await sessionId();

    // Подменяем весь объект в окне теста, чтобы не читать и не менять буфер ОС.
    await page.evaluate(() => {
      const writes: string[] = [];
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writes,
          async writeText(text: string) {
            writes.push(text);
          },
        },
      });
    });
    await action(original, "Копировать сообщение");
    await expect(
      message(original).getByRole("button", { name: "Копировать сообщение" }),
    ).toHaveAttribute("title", "Скопировано");
    expect(await page.evaluate<string[]>("navigator.clipboard.writes")).toEqual([original]);

    // Меняем средний ход. Старая концовка должна остаться только в первой версии.
    await action(original, "Изменить сообщение");
    const editor = feed.getByRole("textbox", { name: "Изменить сообщение" });
    const submit = feed.getByRole("button", { name: "Отправить", exact: true });
    await expect(editor).toHaveValue(original);
    await expect(submit).toBeDisabled();
    await editor.fill(revised);
    await page.screenshot({ path: info.outputPath("edit.png"), scale: "css" });
    await submit.click();
    await history(start, revised);
    await expect(current).toHaveClass(/task--idle/);
    const revisedId = await sessionId();
    expect(revisedId).not.toBe(firstId);
    await expect(tasks.locator("button[data-task]")).toHaveCount(1);

    async function checkParent() {
      await expect(chat).toHaveAttribute("data-session", revisedId);
      await history(start, revised, mainEnd);
    }

    async function checkVersions() {
      await expect(message(revised)).toContainText("2 / 2");
      await action(revised, "Предыдущая версия");
      await expect(chat).toHaveAttribute("data-session", firstId);
      await history(start, original, oldEnd);
      await expect(toBranch).toHaveCount(0);
      await expect(message(original)).toContainText("1 / 2");
      await action(original, "Следующая версия");
      await checkParent();
    }

    await send(mainEnd);
    await checkVersions();

    // Ветка начинается с выбранной пары вопрос–ответ, без более поздних ходов.
    await action(revised, "Создать ветку");
    await expect(branch).toHaveAttribute("aria-current", "true");
    await history(start, revised);
    await expect(feed.getByRole("button", { name: "Предыдущая версия" })).toHaveCount(0);
    const branchId = await sessionId();
    expect([firstId, revisedId]).not.toContain(branchId);
    await send(branchEnd);

    async function checkBranch() {
      await expect(branch).toHaveAttribute("aria-current", "true");
      await expect(chat).toHaveAttribute("data-session", branchId);
      await history(start, revised, branchEnd);
    }

    async function reloadProject() {
      await page.reload();
      await rail.getByRole("button", { name: /^сайт(:|$)/ }).click();
    }

    // В заголовке есть вторая ссылка с тем же title. Возвращаемся из ленты.
    await feed.getByTitle(parentTitle).click();
    await checkParent();
    await expect(feed.getByText(reply(revised), { exact: true })).toBeInViewport();
    await toBranch.click();
    await checkBranch();
    await message(revised).hover();
    await expect(message(revised).locator(".message-tools")).toHaveCSS("opacity", "1");
    await page.screenshot({ path: info.outputPath("branch.png"), scale: "css" });

    await reloadProject();
    await expect(tasks.locator("button[data-task]")).toHaveCount(2);
    await branch.click();
    await checkBranch();
    await root.click();
    await checkParent();
    await checkVersions();

    // После удаления открывается родитель, а ветка остаётся в корзине и после перезагрузки.
    await toBranch.click();
    await checkBranch();
    await branch.hover();
    await tasks.getByRole("button", { name: "Удалить ветку", exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: "Удалить ветку?" });
    await dialog.getByRole("button", { name: "Удалить ветку", exact: true }).click();
    const trash = page.getByText("Удалённые ветки · 1", { exact: true });
    await expect(trash).toBeVisible();
    await expect(branch).toHaveCount(0);
    await checkParent();
    await expect(toBranch).toHaveCount(0);

    await reloadProject();
    await expect(tasks.locator("button[data-task]")).toHaveCount(1);
    await trash.click();
    await page.getByRole("button", { name: /^Восстановить ветку «/ }).click();
    await checkBranch();
    await expect(trash).toHaveCount(0);
    await chat.locator(".workshop-main__bar").getByTitle(parentTitle).click();
    await checkParent();
    await expect(toBranch).toBeVisible();

    // Навигация и восстановление из корзины не повторяют запросы к модели.
    expect(prompts).toEqual([
      [start],
      [start, original],
      [start, original, oldEnd],
      [start, revised],
      [start, revised, mainEnd],
      [start, revised, branchEnd],
    ]);
  } finally {
    await app?.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});

test("Правка первого вопроса сохраняет вложение и не повторяет старый запрос", async () => {
  const env = await makeEnv();
  const calls: { attached: boolean; revised: boolean }[] = [];
  env.fake.observe((turn) =>
    calls.push({
      attached: turn.contains("LUNA-EDIT-421"),
      revised: turn.contains("Новый вопрос"),
    }),
  );
  let app: ElectronApplication | undefined;
  try {
    const desktop = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ]);
    app = desktop.app;
    const { page } = desktop;
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    await page.locator('input[type="file"][multiple]').setInputFiles({
      name: "Продажи.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("код,факт\nLUNA-EDIT-421,82\n"),
    });
    const box = page.getByRole("combobox", { name: "Сообщение для Luna" });
    await box.fill("Первый вопрос");
    await page.getByRole("button", { name: "Отправить", exact: true }).click();
    const feed = page.getByRole("log", { name: "Лента задачи" });
    const question = feed.locator(".user-message");
    await expect(feed.locator(".msg--luna .md")).toBeVisible();
    await question.hover();
    await question.getByRole("button", { name: "Изменить сообщение" }).click();
    const editor = question.getByRole("textbox");
    await editor.fill("Новый вопрос");
    await editor.press("Enter");
    await expect(question).toContainText("2 / 2");
    await expect(question).toContainText("Продажи.csv");
    await expect(question).toContainText("Новый вопрос");
    await expect(feed.locator(".msg--luna .md")).toBeVisible();
    await question.getByRole("button", { name: "Предыдущая версия" }).click();
    await expect(question).toContainText("Первый вопрос");
    await expect(question).toContainText("Продажи.csv");
    expect(calls).toEqual([
      { attached: true, revised: false },
      { attached: true, revised: true },
    ]);
  } finally {
    await app?.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
