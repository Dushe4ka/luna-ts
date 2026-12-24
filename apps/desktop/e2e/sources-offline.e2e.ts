import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { watchOutbound } from "../../../scripts/desktop/smoke-sources.ts";
import {
  alive,
  cleanup,
  type E2eEnv,
  launchApp,
  makeEnv,
  serverPid,
  stubFolderDialog,
} from "./fixtures.ts";

interface NetworkLog {
  constants: { logEventTypes: Record<string, number> };
  events: { type: number; params?: { url?: string; host?: string; address?: string } }[];
}

// Запись с запуска Chromium, включая все окна. Журнал остаётся во временном HOME.
// В ошибку попадают только типы событий, без адресов, заголовков и тел запросов.
function checkNetwork(path: string, port: number) {
  const { constants, events } = JSON.parse(readFileSync(path, "utf8")) as NetworkLog;
  const names = new Map(Object.entries(constants.logEventTypes).map(([key, id]) => [id, key]));
  const allowed = `127.0.0.1:${port}`;
  let local = 0;
  const unexpected = new Set<string>();
  for (const { type, params } of events) {
    const name = names.get(type) ?? "";
    if (name === "URL_REQUEST_START_JOB" && params?.url && /^(https?|wss?):/i.test(params.url)) {
      if (new URL(params.url).origin === `http://${allowed}`) local++;
      else unexpected.add(name);
    }
    if (name === "TCP_CONNECT_ATTEMPT" && params?.address && params.address !== allowed)
      unexpected.add(name);
    if (
      name.startsWith("HOST_RESOLVER") &&
      params?.host &&
      params.host.replace(/^[a-z]+:\/\//i, "") !== allowed
    )
      unexpected.add(name);
    if (
      name === "UDP_BYTES_SENT" ||
      name.startsWith("DNS_TRANSACTION") ||
      name.startsWith("HOST_RESOLVER_SYSTEM_TASK")
    )
      unexpected.add(name);
  }
  expect(local, "NetLog не увидел локальный сервер").toBeGreaterThan(0);
  expect([...unexpected], "Посторонние сетевые события Chromium").toEqual([]);
}

async function desktop(
  env: E2eEnv,
  proxy: string,
  phase: string,
  run: (page: Page) => Promise<void>,
) {
  const log = join(env.root, `net-${phase}.json`);
  const { app, page } = await launchApp(env, [
    "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    `--proxy-server=${proxy}`,
    `--log-net-log=${log}`,
  ]);
  let port: number;
  try {
    await expect(page.getByRole("navigation", { name: "Проекты" })).toBeVisible({ timeout: 30000 });
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(env.appData);
    const server = JSON.parse(readFileSync(join(env.config, "luna", "server.json"), "utf8")) as {
      port: number;
    };
    port = server.port;
    await stubFolderDialog(app, env.site);
    await run(page);
  } finally {
    const pid = serverPid(env);
    await app.close();
    if (pid !== null) await expect.poll(() => alive(pid)).toBe(false);
  }
  checkNetwork(log, port);
}

const link = (page: Page) => page.locator(".feed .source-link");
const hit = (page: Page) => page.locator(".canvas-panel [data-source-hit]");

test("D8 · автономный поиск и повторное открытие истории после отключения модели", async () => {
  const env = await makeEnv();
  const file = join(env.site, "checkout.log");
  const original = `${"ok\r\n".repeat(141)}LUNA_D2_OFFLINE 18%`;
  let guard: Awaited<ReturnType<typeof watchOutbound>> | undefined;
  let taskId: string | null = null;
  let stopped = false;
  try {
    appendFileSync(join(env.config, "luna", "config.toml"), "\n[network]\noffline = true\n");
    writeFileSync(file, original);
    guard = await watchOutbound(env.env);
    await desktop(env, guard.proxy, "search", async (page) => {
      await page
        .getByRole("navigation", { name: "Проекты" })
        .getByRole("button", { name: "Открыть папку" })
        .click();
      await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
      await page.getByRole("button", { name: "Новая задача", exact: true }).click();
      await expect(page.locator(".status-line__offline")).toHaveText("Офлайн");
      expect(env.fake.calls()).toBe(0);
      await page
        .getByRole("combobox", { name: "Сообщение для Luna" })
        .fill("D8-check project checkout.log");
      await page.getByRole("button", { name: "Отправить", exact: true }).click();
      await expect(link(page)).toHaveCount(1);
      await expect(link(page)).toContainText(/checkout\.log.*142/);
      taskId = await page
        .locator('button[data-task][aria-current="true"]')
        .getAttribute("data-task");
      expect(taskId).toBeTruthy();
      expect(env.fake.calls()).toBe(2);
      const requests = env.fake.requests();
      await link(page).click();
      await expect(hit(page)).toContainText("18%");
      await page.getByRole("button", { name: "Закрыть вкладку «checkout.log»" }).click();
      expect(env.fake.requests()).toBe(requests);
    });
    await env.fake.close();
    stopped = true;
    await desktop(env, guard.proxy, "history", async (page) => {
      await page
        .getByRole("navigation", { name: "Проекты" })
        .getByRole("button", { name: /^сайт/ })
        .click();
      await page.locator(`button[data-task="${taskId}"]`).click();
      await expect(link(page)).toHaveCount(1);
      // Даже без модели ответ, его шаги и связь с файлом переносятся локально.
      const question = page.locator(".feed .user-message");
      await question.hover();
      await question.getByRole("button", { name: "Создать ветку" }).click();
      await expect(page.locator(".turn-cut")).toContainText("Начало ветки");
      await expect(link(page)).toHaveCount(1);
      await expect(page.locator(".feed .work-steps")).toHaveAttribute("aria-expanded", "false");
      await link(page).press("Enter");
      await expect(hit(page)).toContainText("18%");
      writeFileSync(file, original.replace("18%", "12%"));
      await link(page).click();
      await expect(page.getByText("Файл изменился после ответа")).toBeVisible();
      await page.getByRole("button", { name: "Открыть текущую версию" }).click();
      // У текущей версии нет цели перехода, строка 142 за пределами первой страницы.
      await page.locator(".tp-search input").fill("12%");
      await expect(page.locator(".tp-body")).toContainText("12%");
      await expect(hit(page)).toHaveCount(0);
      await expect(page.locator(".feed .msg--luna").last()).toContainText("18%");
    });
    expect(guard.attempts(), "Подключения к прокси вне loopback").toBe(0);
  } finally {
    await guard?.close();
    if (!stopped) await env.fake.close();
    cleanup(env);
  }
});
