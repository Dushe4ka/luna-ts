import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ElectronApplication, expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

// Chromium пишет в NetLog имя уже после применения host-resolver-rules.
// Отдельный loopback для подсказки позволяет отличить её от запросов окна.
const dnsHost = "dns.d6.invalid";
const dnsMarker = "127.0.0.2";
const report = `<!doctype html><meta charset="utf-8">
<link rel="dns-prefetch" href="//${dnsHost}">
<link rel="preconnect" href="https://connect.d6.invalid">
<h1>Локальный отчёт</h1>
<button onclick="this.textContent='42'">Итого</button>
<script>
  const blocked = new Set();
  addEventListener("securitypolicyviolation", event => {
    blocked.add(event.effectiveDirective);
    if (blocked.has("connect-src") && blocked.has("img-src")) document.title = "Изолирован";
  });
  fetch("https://fetch.d6.invalid/data").catch(() => {});
  new Image().src = "https://image.d6.invalid/chart";
</script>`;

async function scan(app: ElectronApplication) {
  const encoded = await app.evaluate(async ({ BrowserWindow }) => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, javascript: false },
    });
    try {
      const html = '<svg width="200" height="100"><rect width="100" height="80"/></svg>';
      await win.loadURL(`data:text/html,${encodeURIComponent(html)}`);
      return (await win.webContents.printToPDF({})).toString("base64");
    } finally {
      win.destroy();
    }
  });
  return Buffer.from(encoded, "base64");
}

interface NetLog {
  constants: { logEventTypes: Record<string, number> };
  events: { type: number; params?: { url?: string; host?: string; address?: string } }[];
}

// NetLog охватывает и отдельные сессии WebContentsView. Не заменяем обработчики
// webRequest продукта. В ошибки не попадают адреса, заголовки и содержимое журнала.
async function checkNetwork(path: string, port: number) {
  const { constants, events } = JSON.parse(await readFile(path, "utf8")) as NetLog;
  const names = new Map(Object.entries(constants.logEventTypes).map(([key, id]) => [id, key]));
  const server = `127.0.0.1:${port}`;
  const unexpected = new Set<string>();
  let localRequests = 0;
  let prefetch = 0;
  for (const { type, params } of events) {
    const name = names.get(type) ?? "";
    // Этот UDP_CONNECT есть и в контрольном прогоне без dns-prefetch. Любая отправка
    // данных (в том числе на этот адрес) или другой UDP-адрес — ошибка.
    if (
      name === "UDP_BYTES_SENT" ||
      (name === "UDP_CONNECT" && params?.address && params.address !== "[2001:4860:4860::8888]:443")
    ) {
      unexpected.add(name);
    }
    if (name === "URL_REQUEST_START_JOB" && params?.url && /^(https?|wss?):/i.test(params.url)) {
      if (new URL(params.url).origin === `http://${server}`) localRequests++;
      else unexpected.add(name);
    }
    if (name.startsWith("HOST_RESOLVER") && params?.host) {
      const host = params.host.replace(/^[a-z]+:\/\//i, "");
      if (host === dnsMarker || host === dnsHost) prefetch++;
      else if (host !== server) unexpected.add(name);
    }
    if (name.startsWith("DNS_TRANSACTION") || name.startsWith("HOST_RESOLVER_SYSTEM_TASK")) {
      unexpected.add(name);
    }
    if (name === "TCP_CONNECT_ATTEMPT" && params?.address && params.address !== server) {
      unexpected.add(name);
    }
    if (params && JSON.stringify(params).includes(".d6.invalid")) unexpected.add(name);
  }
  expect(localRequests, "NetLog должен видеть запросы окна к серверу Luna").toBeGreaterThan(0);
  expect.soft([...unexpected], "Посторонние сетевые события Chromium").toEqual([]);
  expect(prefetch, "Подсказка dns-prefetch отчёта дошла до резолвера Chromium").toBe(0);
}

function guests(app: ElectronApplication) {
  return app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((w) => w.getURL().startsWith("app://preview/"))
      .map((w) => ({ id: w.id, title: w.getTitle() })),
  );
}

// Останавливаем JS внутри отчёта. Сигнал Electron подаём сами после подтверждения
// паузы: ждать системного детектора зависания под отладчиком ненадёжно.
async function suspendReport(app: ElectronApplication, id: number) {
  await app.evaluate(async ({ webContents }, id) => {
    const guest = webContents.fromId(id);
    if (!guest) throw Error("Нет страницы отчёта");
    const cdp = guest.debugger;
    await cdp.sendCommand("Debugger.enable");
    const paused = new Promise<void>((resolve) => {
      cdp.on("message", (_event, method) => {
        if (method === "Debugger.paused") resolve();
      });
    });
    await cdp.sendCommand("Runtime.evaluate", { expression: "setTimeout(() => { debugger; }, 0)" });
    await paused;
    if (!guest.emit("unresponsive")) throw Error("Нет обработчика зависания");
  }, id);
}

test("D6.6 · локальные PDF и восстановление интерактивного отчёта без внешней сети", async () => {
  const env = await makeEnv();
  const log = join(env.root, "netlog.json");
  let electron: ElectronApplication | undefined;
  try {
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      `--host-resolver-rules=MAP ${dnsHost} ${dnsMarker}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`,
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    electron = app;
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(env.appData);
    await app.evaluate(({ netLog }, path) => netLog.startLogging(path), log);
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();

    const input = page.getByLabel("Файл для просмотра", { exact: true });
    const panel = page.getByRole("region", { name: "Холст", exact: true });
    const button = (name: string) => panel.getByRole("button", { name, exact: true });

    await test.step("Повреждённый PDF, затем страница без текстового слоя", async () => {
      await input.setInputFiles({
        name: "Обрыв.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-1.7\n1 0 obj\n"),
      });
      await expect(panel.getByRole("alert")).toContainText("Не удалось открыть PDF");
      await input.setInputFiles({
        name: "Скан.pdf",
        mimeType: "application/pdf",
        buffer: await scan(app),
      });
      await expect(
        panel.getByText("Текст на этой странице недоступен для выделения."),
      ).toBeVisible();
      await expect(panel.locator(".pdf-sheet canvas")).toBeVisible();
    });

    const inspect = button("Выбрать элемент");
    async function ready() {
      await expect(inspect).toBeEnabled();
      await expect
        .poll(() => guests(app))
        .toEqual([{ id: expect.any(Number), title: "Изолирован" }]);
      const [guest] = await guests(app);
      if (!guest) throw Error("Отчёт закрыт");
      return guest.id;
    }
    await input.setInputFiles({
      name: "Отчёт.html",
      mimeType: "text/html",
      buffer: Buffer.from(report),
    });
    await expect(panel.getByText("Локальный отчёт")).toBeVisible();
    expect(await guests(app)).toEqual([]);
    await button("Запустить").click();
    const first = await ready();
    await test.step("Зависание, освобождение страницы и повторный запуск", async () => {
      await suspendReport(app, first);
      await expect(panel.getByRole("alert")).toContainText("перестала отвечать");
      await expect
        .poll(() => app.evaluate(({ webContents }, id) => !!webContents.fromId(id), first))
        .toBe(false);
      await button("Обновить").click();
      const next = await ready();
      expect(next).not.toBe(first);
      expect(
        await app.evaluate(
          ({ webContents }, id) =>
            webContents.fromId(id)?.executeJavaScript(`document.querySelector("button").click();
          document.querySelector("button").textContent`),
          next,
        ),
      ).toBe("42");
      await button("Остановить").click();
      await expect.poll(() => guests(app)).toEqual([]);
    });

    await app.evaluate(({ netLog }) => netLog.stopLogging());
    const { port }: { port: number } = JSON.parse(
      await readFile(join(env.config, "luna", "server.json"), "utf8"),
    );
    expect(env.fake.maxInFlight()).toBe(0);
    await checkNetwork(log, port);
  } finally {
    await electron?.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});

test("D6.1 · без интернета отмена второго чата не прерывает первый и не отправляет запрос", async () => {
  const env = await makeEnv();
  const gate = env.fake.hold("Первый отчёт");
  let electron: ElectronApplication | undefined;
  try {
    await appendFile(join(env.config, "luna", "config.toml"), "\n[network]\noffline = true\n");
    await writeFile(join(env.site, ".luna.toml"), "[model]\nmax_concurrent = 1\n");
    const { app, page } = await launchApp(env, [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=socks5://127.0.0.1:0",
    ]);
    electron = app;
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    const create = page.getByRole("button", { name: "Новая задача", exact: true });
    const box = page.getByRole("combobox", { name: "Сообщение для Luna" });
    const send = async (text: string) => {
      // Черновик доступен уже во время создания задачи. Дождаться готовности сервера.
      await box.fill(text);
      await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled();
      await expect(box).toHaveValue(text);
      await box.press("Enter");
    };
    await create.click();
    const csv = {
      name: "Продажи.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("Отдел,Итого\nСевер-D61,42\n"),
    };
    await page.getByLabel("Файл для просмотра", { exact: true }).setInputFiles(csv);
    await expect(page.locator(".canvas-panel")).toContainText("Север");
    await page.getByRole("button", { name: "Закрыть вкладку «Продажи.csv»" }).click();
    await page.locator('input[type="file"][multiple]').setInputFiles(csv);
    await expect(
      page.getByRole("button", { name: /^Вложения черновика, Продажи\.csv/ }),
    ).toBeVisible();
    await send("Первый отчёт");
    await expect.poll(() => env.fake.inFlight()).toBe(1);
    const tasks = page.getByRole("list", { name: "Задачи" });
    await expect(tasks).toBeVisible();
    const firstId = await tasks.locator("button[data-task]").getAttribute("data-task");
    const first = tasks.locator(`button[data-task="${firstId}"]`);
    await expect(first).toHaveClass(/task--running/);
    await create.click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Запустить", exact: true })
      .click();
    await send("Отменить до отправки");
    await expect(tasks.getByText("в очереди к модели", { exact: true })).toBeVisible();
    const stop = page.getByRole("button", { name: "Стоп", exact: true });
    await stop.click();
    await expect(stop).toBeHidden();
    await expect(first).toHaveClass(/task--running/);
    gate.open();
    await first.click();
    const feed = page.getByRole("log", { name: "Лента задачи" });
    await expect(feed).toContainText("Ответ Luna: Первый отчёт");
    expect(env.fake.maxInFlight()).toBe(1);
    expect(env.fake.lastUser()).toContain("Первый отчёт");
    expect(env.fake.lastUser()).toContain("Север-D61");
    expect(env.fake.calls()).toBe(1);
    await send("Продолжить работу");
    await expect(feed).toContainText("Ответ Luna: Продолжить работу");
    expect(env.fake.calls()).toBe(2);
    expect(env.fake.lastUser()).toContain("Продолжить работу");
  } finally {
    gate.open();
    await electron?.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
