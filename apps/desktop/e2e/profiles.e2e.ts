import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { type ElectronApplication, expect, type Page, test } from "@playwright/test";
import { FAKE_MODEL, type ModelTurn } from "./fake-model.ts";
import {
  APP_DIR,
  alive,
  launchApp,
  makeProfileEnv,
  serverPid,
  stubFolderDialog,
} from "./fixtures.ts";

type ProfileEnv = Awaited<ReturnType<typeof makeProfileEnv>>;
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const profile = (page: Page) => button(page, "Профиль агента");
const option = (page: Page, name: string) =>
  page.getByRole("button", { name: new RegExp(`^${name}`) });
const box = (page: Page) => page.getByRole("combobox", { name: "Сообщение для Luna" });
const feed = (page: Page) => page.getByRole("log", { name: "Лента задачи" });
const rail = (page: Page) => page.getByRole("navigation", { name: "Проекты" });
const settings = (page: Page) => page.getByRole("region", { name: "Настройки" });
const task = (page: Page) => page.locator('button[data-task][aria-current="true"]');

async function desktop(
  env: ProfileEnv,
  run: (page: Page, app: ElectronApplication) => Promise<void>,
) {
  const { app, page } = await launchApp(env, [
    "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--proxy-server=socks5://127.0.0.1:0",
  ]);
  let external = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (/^(https?|wss?):$/.test(url.protocol) && url.hostname !== "127.0.0.1") external++;
  });
  try {
    await expect(rail(page)).toBeVisible({ timeout: 30000 });
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(env.appData);
    await run(page, app);
    expect(external).toBe(0);
  } finally {
    const pid = serverPid(env);
    await app.close();
    if (pid !== null) await expect.poll(() => alive(pid)).toBe(false);
    expect(env.disabledMcpStarts()).toBe(0);
  }
}

async function openProject(page: Page, app: ElectronApplication, env: ProfileEnv) {
  await stubFolderDialog(app, env.site);
  await rail(page).getByRole("button", { name: "Открыть папку" }).click();
  await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
  await newChat(page);
}

async function current(page: Page, name: string) {
  await expect(profile(page)).toContainText(name);
  await expect(profile(page)).toHaveAttribute("title", new RegExp(name));
}

async function newChat(page: Page) {
  await button(page, "Новая задача").click();
  await current(page, "Основной");
  await expect(page.locator(".status-line__offline")).toHaveText("Офлайн");
}

async function select(page: Page, name: string) {
  await profile(page).click();
  await option(page, name).click();
  await current(page, name);
}

async function send(page: Page, text: string) {
  await box(page).fill(text);
  await button(page, "Отправить").click();
}

async function completed(page: Page, reply: string) {
  await expect(feed(page)).toContainText(reply);
  await expect(task(page)).toHaveClass(/task--idle/);
}

async function openSettings(page: Page) {
  await rail(page).getByRole("button", { name: "Настройки" }).click();
  await settings(page).getByRole("button", { name: "Профили агентов", exact: true }).click();
  await expect(button(page, "Создать профиль")).toBeEnabled();
}

async function back(page: Page) {
  await settings(page).getByRole("button", { name: "Назад", exact: true }).click();
  await expect(settings(page)).toBeHidden();
}

const own = "Проверка итогов";
const instruction = "Проверяй суммы по отделам D7-ROLE";

async function createProfile(page: Page, env: ProfileEnv, peer = false) {
  await button(page, "Создать профиль").click();
  await page.getByLabel("Название", { exact: true }).fill(own);
  await page.getByRole("textbox", { name: "Инструкции", exact: true }).fill(instruction);
  await expect(page.getByRole("checkbox", { name: /d7-disabled.*выключен/ })).toBeDisabled();
  if (peer)
    await page
      .getByLabel("Модель", { exact: true })
      .selectOption({ label: `peer · ${FAKE_MODEL}` });
  await button(page, "Проверить профиль").click();
  const address = new URL(peer ? env.peer.baseUrl : env.fake.baseUrl);
  const review = settings(page).getByRole("status").filter({ hasText: "Получатели материалов" });
  await expect(review).toContainText("Ведущий");
  await expect(review).toContainText(address.host);
  await button(page, "Сохранить").click();
  await expect(option(page, own)).toHaveAttribute("aria-pressed", "true");
}

let env: ProfileEnv;
let turns: ModelTurn[];
test.beforeEach(async () => {
  env = await makeProfileEnv();
  turns = [];
  env.fake.observe((turn) => turns.push(turn));
});
test.afterEach(async () => {
  await env.dispose();
});

test("D7 · обычный чат, 20 открытий каталога и возврат к истории после перезапуска", async ({}, testInfo) => {
  let mainId: string | null = null;
  let analystId: string | null = null;
  await desktop(env, async (page, app) => {
    await page.waitForLoadState("domcontentloaded");
    await page.evaluate(() => localStorage.setItem("luna.theme", "dark"));
    await page.reload();
    let requests = 0;
    page.on("request", (r) => {
      if (new URL(r.url()).pathname.endsWith("/profiles") && r.method() === "GET") requests++;
    });
    await openProject(page, app, env);
    await send(page, "Первый вопрос D7");
    await completed(page, "Ответ Luna: Первый вопрос D7");
    mainId = await task(page).getAttribute("data-task");
    expect(requests).toBe(0);
    expect(env.fake.calls()).toBe(1);
    expect(turns[0]?.tools).toContain("write_file");
    const before = env.fake.requests();
    const metrics = () => app.evaluate(({ app }) => app.getAppMetrics().length);
    const count = await metrics();
    for (let i = 0; i < 20; i++) {
      await profile(page).click();
      await expect(option(page, "Аналитик")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(option(page, "Аналитик")).toBeHidden();
    }
    await current(page, "Основной");
    const closed = requests;
    expect(closed).toBe(20);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(requests).toBe(closed);
    await expect.poll(metrics).toBeLessThanOrEqual(count);
    expect(env.fake.requests()).toBe(before);
    expect(env.peer.requests()).toBe(0);
    await box(page).fill("Черновик");
    await select(page, "Аналитик");
    await expect(task(page)).toHaveAttribute("data-task", mainId ?? "");
    await expect(feed(page)).toContainText("Первый вопрос D7");
    await expect(box(page)).toHaveValue("Черновик");
    await openSettings(page);
    await page.screenshot({
      path: testInfo.outputPath("profiles.png"),
      animations: "disabled",
      scale: "css",
    });
    await back(page);
    await select(page, "Основной");
    await expect(task(page)).toHaveAttribute("data-task", mainId ?? "");
    await box(page).clear();
    await newChat(page);
    const draft = "Сопоставь два отчёта";
    await box(page).fill(draft);
    await page.locator('input[type="file"][multiple]').setInputFiles(
      ["Север-D7", "Юг-D7"].map((name, index) => ({
        name: `Продажи-${index + 1}.csv`,
        mimeType: "text/csv",
        buffer: Buffer.from(`Отдел,Сумма\n${name},${index + 10}\n`),
      })),
    );
    const files = page.getByRole("button", { name: /^Вложения черновика, 2 файла/ });
    await expect(files).toBeVisible();
    await select(page, "Аналитик");
    await expect(files).toBeVisible();
    await expect(box(page)).toHaveValue(draft);
    expect(env.fake.calls()).toBe(1);
    await button(page, "Отправить").click();
    await completed(page, "Ответ Luna:");
    await expect(feed(page).locator(".msg__author").first()).toHaveText("Аналитик");
    await page.screenshot({
      path: testInfo.outputPath("chat.png"),
      animations: "disabled",
      scale: "css",
    });
    analystId = await task(page).getAttribute("data-task");
    expect(turns.length).toBe(2);
    const analyst = turns[1];
    expect(analyst?.system.includes("Сравни данные")).toBe(true);
    expect(analyst?.tools).not.toContain("write_file");
    for (const marker of [draft, "Север-D7", "Юг-D7"])
      expect(analyst?.users.some((text) => text.includes(marker))).toBe(true);
  });
  await desktop(env, async (page) => {
    await rail(page).getByRole("button", { name: /^сайт/ }).click();
    const list = page.getByRole("list", { name: "Задачи" });
    await list.locator(`button[data-task="${mainId}"]`).click();
    await current(page, "Основной");
    await expect(feed(page)).toContainText("Ответ Luna: Первый вопрос D7");
    await list.locator(`button[data-task="${analystId}"]`).click();
    await current(page, "Аналитик");
    await select(page, "Основной");
    await expect(feed(page).locator(".msg__author").first()).toHaveText("Аналитик");
    await expect(
      feed(page).getByRole("button", { name: /^Вложения сообщения, 2 файла/ }),
    ).toBeVisible();
    expect(env.fake.calls()).toBe(2);
    expect(env.peer.calls()).toBe(0);
    await send(page, "Ещё одна строка");
    await completed(page, "Ответ Luna: Ещё одна строка");
    expect(turns.at(-1)?.system.includes("Сравни данные")).toBe(false);
    expect(turns.at(-1)?.tools).toContain("write_file");
    await expect(feed(page).locator(".msg__author")).toHaveText(["Аналитик", "Основной"]);
    await select(page, "Аналитик");
    await send(page, "Снова сопоставь отчёты");
    await completed(page, "Ответ Luna: Снова сопоставь отчёты");
    expect(turns.at(-1)?.system.includes("Сравни данные")).toBe(true);
  });
});

test("D7 · разработчик ждёт подтверждения, ревьюер не получает запись и терминал", async () => {
  await desktop(env, async (page, app) => {
    await openProject(page, app, env);
    await select(page, "Разработчик");
    const path = join(env.site, "developer.txt");
    await send(page, "напиши файл developer.txt");
    const approval = page.locator("fieldset.approval");
    await expect(approval).toBeVisible();
    expect(existsSync(path)).toBe(false);
    expect(turns[0]?.tools).toContain("write_file");
    await approval.getByRole("button", { name: "Разрешить" }).click();
    await completed(page, "Готово: файл записан.");
    expect(readFileSync(path, "utf8")).toBe("привет из e2e\n");
    // Получатель прежний, профиль меняется в текущем чате.
    const originalId = await task(page).getAttribute("data-task");
    await profile(page).click();
    await option(page, "Ревьюер").click();
    await current(page, "Ревьюер");
    await expect(task(page)).toHaveAttribute("data-task", originalId ?? "");
    await expect(feed(page)).toContainText("Готово: файл записан.");
    await send(page, "напиши файл reviewer.txt");
    await completed(page, "Ответ Luna: напиши файл reviewer.txt");
    const review = turns.at(-1);
    expect(review?.system.includes("Сначала перечисли проблемы")).toBe(true);
    expect(review?.tools).toContain("read_file");
    for (const tool of ["write_file", "edit_file", "delete", "execute"])
      expect(review?.tools).not.toContain(tool);
    expect(existsSync(join(env.site, "reviewer.txt"))).toBe(false);
    expect(env.peer.calls()).toBe(0);
  });
});

test("D7 · сохранение шаблона не меняет чат, удаление не уничтожает переписку", async () => {
  await desktop(env, async (page, app) => {
    await openProject(page, app, env);
    await profile(page).click();
    await button(page, "Настроить профили").click();
    await createProfile(page, env);
    await back(page);
    await current(page, "Основной");
    expect(env.fake.calls()).toBe(0);
    await select(page, own);
    await send(page, "Проверка истории D7");
    await completed(page, "Ответ Luna: Проверка истории D7");
    expect(turns[0]?.system.includes(instruction)).toBe(true);
    expect(turns[0]?.tools).not.toContain("write_file");
    await openSettings(page);
    await option(page, own).click();
    await button(page, "Удалить").click();
    await button(page, "Отмена").click();
    await expect(option(page, own)).toBeVisible();
    await button(page, "Удалить").click();
    await button(page, "Удалить профиль").click();
    await expect(settings(page)).toContainText("Профиль удалён");
    await expect(option(page, own)).toHaveCount(0);
    await back(page);
    await expect(feed(page)).toContainText("Ответ Luna: Проверка истории D7");
    await newChat(page);
    await profile(page).click();
    await expect(option(page, "Аналитик")).toBeVisible();
    await expect(option(page, own)).toHaveCount(0);
    expect(env.fake.calls()).toBe(1);
    expect(env.peer.calls()).toBe(0);
  });
});

test("D7 · локальная копия открывается на чистой установке как черновик без привязки к серверу", async () => {
  const path = join(env.root, "Копия профиля.json");
  await desktop(env, async (page, app) => {
    await openProject(page, app, env);
    await openSettings(page);
    await createProfile(page, env, true);
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({
        canceled: false,
        filePath,
      })) as typeof dialog.showSaveDialog;
    }, path);
    await button(page, "Экспортировать").click();
    const preview = await settings(page).locator("pre").textContent();
    await button(page, "Сохранить JSON").click();
    await expect(settings(page)).toContainText("Файл сохранён");
    const text = readFileSync(path, "utf8");
    expect(text === preview?.replaceAll("\r\n", "\n")).toBe(true);
    expect(JSON.parse(text).spec.target).toBe("inherit");
    expect(env.fake.calls() + env.peer.calls()).toBe(0);
  });

  const fresh = await makeProfileEnv();
  try {
    await desktop(fresh, async (page, app) => {
      await openProject(page, app, fresh);
      await openSettings(page);
      await expect(option(page, own)).toHaveCount(0);
      await stubFolderDialog(app, path);
      await button(page, "Импортировать").click();
      await expect(page.getByLabel("Название", { exact: true })).toHaveValue(own);
      await expect(page.getByRole("textbox", { name: "Инструкции", exact: true })).toHaveValue(
        instruction,
      );
      await button(page, "Отмена").click();
      await expect(option(page, own)).toHaveCount(0);
      await button(page, "Импортировать").click();
      await button(page, "Сохранить").click();
      await expect(option(page, own)).toBeVisible();
      await back(page);
      await current(page, "Основной");
      expect(fresh.fake.calls() + fresh.peer.calls()).toBe(0);
      await select(page, own);
      await send(page, "Проверка копии");
      await completed(page, "Ответ Luna: Проверка копии");
      expect(fresh.fake.calls()).toBe(1);
      expect(fresh.peer.calls()).toBe(0);
      expect(env.peer.calls()).toBe(0);
    });
  } finally {
    await fresh.dispose();
  }
});

test("D7 · профиль с локальным навыком и MCP, без старта при просмотре", async () => {
  const root = join(env.config, "luna");
  const skill = join(root, "skills", "d7-local");
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, "SKILL.md"),
    "---\nname: d7-local\ndescription: D7 local skill\n---\nOnly local",
  );
  const pid = join(env.root, "started.pid");
  const config = join(root, "mcp.json");
  const servers = JSON.parse(readFileSync(config, "utf8"));
  const binary = (process.env.PATH ?? "")
    .split(delimiter)
    .map((d) => join(d, process.platform === "win32" ? "bun.exe" : "bun"))
    .find((p) => existsSync(p));
  if (!binary) throw Error("Bun not found");
  const command = realpathSync.native(binary);
  servers.mcpServers.reports = {
    command,
    args: [
      join(APP_DIR, "../../packages/core/test/fixtures/mcp-echo-server.ts"),
      `--pid-file=${pid}`,
    ],
  };
  // Закрытый режим разрешает ровно этот локальный сервер, с закреплённой программой.
  env.env.LUNA_PLUGIN_POLICY_FILE = join(env.root, "launch-policy.json");
  writeFileSync(
    env.env.LUNA_PLUGIN_POLICY_FILE,
    JSON.stringify({
      mode: "local",
      launchers: [
        {
          command,
          sha256: createHash("sha256").update(readFileSync(command)).digest("hex"),
          cwd: realpathSync.native(env.site),
          args: servers.mcpServers.reports.args,
          env: [],
        },
      ],
    }),
  );
  writeFileSync(config, JSON.stringify(servers));
  await desktop(env, async (page, app) => {
    await openProject(page, app, env);
    await openSettings(page);
    await button(page, "Создать профиль").click();
    await page.getByLabel("Название", { exact: true }).fill(own);
    const local = page.getByRole("checkbox", { name: /d7-local/ });
    await local.check();
    await page.getByRole("checkbox", { name: /reports/ }).check();
    await button(page, "Настроить расширения").click();
    await button(page, "Закрыть магазин").click();
    await expect(local).toBeChecked();
    await button(page, "Проверить профиль").click();
    await expect(
      settings(page).getByRole("status").filter({ hasText: "Получатели материалов" }),
    ).toBeVisible();
    await button(page, "Сохранить").click();
    await expect(option(page, own)).toHaveAttribute("aria-pressed", "true");
    await button(page, "Применить к чату").click();
    await current(page, own);
    expect(existsSync(pid)).toBe(false);
    expect(env.fake.calls()).toBe(0);
    await send(page, "Проверка локальных инструментов");
    await completed(page, "Ответ Luna: Проверка локальных инструментов");
    expect(existsSync(pid)).toBe(true);
    expect(turns[0]?.tools).toContain("skill");
    expect(turns[0]?.tools).toContain("reports_readonly_echo");
    expect(turns[0]?.tools).not.toContain("reports_echo");
  });
});
test("D7 · второй адресат получает только отредактированную сводку после явной отправки", async () => {
  const received: ModelTurn[] = [];
  env.peer.observe((turn) => received.push(turn));
  await desktop(env, async (page, app) => {
    await openProject(page, app, env);
    const original = "Исходный вопрос D7-HISTORY";
    const approved = "Итого 42. Проверь сумму.";
    await send(page, original);
    await completed(page, `Ответ Luna: ${original}`);
    await openSettings(page);
    await createProfile(page, env, true);
    await back(page);
    await profile(page).click();
    await option(page, own).click();
    const summary = button(page, "Подготовить сводку");
    await expect(button(page, "Начать пустой чат")).toBeVisible();
    await expect(page.getByRole("alertdialog")).toContainText(new URL(env.peer.baseUrl).host);
    await expect(button(page, "Применить к чату")).toBeHidden();
    expect(env.peer.calls()).toBe(0);
    await summary.click();
    const editor = page.getByRole("textbox", { name: "Текст сводки" });
    await expect(editor).toHaveValue("");
    await expect(button(page, "Перейти с черновиком")).toBeDisabled();
    await editor.fill("Итого 42");
    await button(page, "Перейти с черновиком").click();
    await current(page, own);
    await expect(box(page)).toHaveValue("Итого 42");
    expect(env.peer.calls()).toBe(0);
    await send(page, approved);
    await completed(page, `Ответ Luna: ${approved}`);
    expect(env.peer.calls()).toBe(1);
    const users = received.flatMap((turn) => turn.users);
    expect(users.length).toBe(1);
    expect(users[0] === approved).toBe(true);
    expect(received.some((turn) => turn.contains("D7-HISTORY"))).toBe(false);
    expect(received[0]?.system.includes(instruction)).toBe(true);
    await page.locator("button[data-task]").filter({ hasText: original }).click();
    await current(page, "Основной");
    await expect(feed(page)).toContainText(original);
    await expect(feed(page)).not.toContainText(approved);
  });
});

async function openAssignment(
  page: Page,
  name: string,
  goal: string,
  done: string,
  result: string,
) {
  const card = feed(page).getByRole("button", { name: `Открыть чат агента ${name}`, exact: true });
  await expect(card).toContainText(name);
  await expect(card).toContainText(goal);
  await card.click();
  const chat = page.getByRole("complementary", { name: `Чат агента ${name}`, exact: true });
  const details = chat.locator("dl");
  await expect(details).toContainText(goal);
  await expect(details).toContainText(done);
  await expect(details).toContainText(FAKE_MODEL);
  await expect(details).toContainText(new URL(env.fake.baseUrl).host);
  await expect(chat.getByRole("log").locator('[data-role="assistant"]')).toContainText(result);
  return chat;
}

test("D7.1 · Основной поручает проверку @Аналитику и получает его итог", async () => {
  await desktop(env, async (page, app) => {
    await openProject(page, app, env);
    await box(page).fill("@");
    await page.getByRole("option", { name: /Аналитик/ }).click();
    await expect(page.getByRole("button", { name: /Убрать исполнителя/ })).toBeVisible();
    const question = "проверь продажи за март. Север 17, Юг 25. Для координатора D71-PRIVATE.";
    const [submitted] = await Promise.all([
      page.waitForRequest(
        (r) => r.method() === "POST" && new URL(r.url()).pathname.endsWith("/messages"),
      ),
      send(page, question),
    ]);
    expect(submitted.postDataJSON()).toMatchObject({
      content: `@[Аналитик](luna-agent:builtin-analyst) ${question}`,
    });
    await completed(page, "По проверке аналитика продажи за март составили 42 рубля.");
    await current(page, "Основной");
    expect(turns).toHaveLength(3);
    expect(turns[0]?.tools).toContain("delegate");
    expect(turns[0]?.users.join("\n")).toContain("builtin-analyst");
    expect(turns[0]?.contains("D71-PRIVATE")).toBe(true);
    expect(turns[1]?.contains("D71-PRIVATE")).toBe(false);
    expect(turns[1]?.system.includes("Сравни данные")).toBe(true);
    expect(turns[1]?.tools).not.toContain("write_file");
    expect(turns[1]?.contains("Север 17, Юг 25")).toBe(true);
    expect(turns[2]?.contains("Сумма по отделам — 42 рубля.")).toBe(true);
    const chat = await openAssignment(
      page,
      "Аналитик",
      "Сложи продажи двух отделов",
      "Укажи сумму в рублях",
      "Сумма по отделам — 42 рубля.",
    );
    await expect(chat.locator("dl")).toContainText("Север 17, Юг 25");
    await expect(chat.locator("dl")).toContainText(/чтение/i);
    await expect(chat.getByRole("button", { name: "Сохранить роль" })).toHaveCount(0);
    await expect(feed(page)).not.toContainText("luna-agent:");
    await box(page).fill("Сохранить мой черновик");
    await chat.getByRole("button", { name: "Переназначить" }).click();
    await page.getByRole("option", { name: /Ревьюер/ }).click();
    await expect(box(page)).toHaveValue(/Сложи продажи двух отделов/);
    await button(page, "Вернуть исходный черновик").click();
    await expect(box(page)).toHaveValue("Сохранить мой черновик");
    await feed(page).getByRole("button", { name: "Открыть чат агента Аналитик" }).click();
    await chat.getByRole("button", { name: "Передать ведение" }).click();
    await option(page, "Аналитик").click();
    await current(page, "Аналитик");
    await expect(box(page)).toHaveValue("Сохранить мой черновик");
    expect(env.fake.calls()).toBe(3);
    expect(env.peer.requests()).toBe(0);
  });
});

test("D7.1 · форма «Сохранить роль» получает имя и инструкцию временного специалиста", async () => {
  await desktop(env, async (page, app) => {
    await openProject(page, app, env);
    await send(page, "Попроси разового специалиста подобрать название отчёта за март.");
    await completed(page, "Специалист предложил название «Итоги марта».");
    expect(turns[1]?.system.includes("Придумывай короткие заголовки")).toBe(true);
    const chat = await openAssignment(
      page,
      "Специалист",
      "Назови отчёт за март",
      "Предложи один вариант",
      "Мой вариант — «Итоги марта».",
    );
    await chat.getByRole("button", { name: "Сохранить роль" }).click();
    const form = chat.getByRole("form", { name: "Сохранить роль" });
    await expect(form.getByLabel("Название роли")).toHaveValue("Специалист");
    await expect(form).toContainText("Придумывай короткие заголовки");
    await form.getByLabel("Где сохранить").selectOption("project");
    await form.getByRole("button", { name: "Сохранить", exact: true }).click();
    await expect(chat).toContainText("сохранена в проекте");
    await profile(page).click();
    await expect(option(page, "Специалист")).toBeVisible();
    expect(env.fake.calls()).toBe(3);
    expect(env.peer.requests()).toBe(0);
  });
});
