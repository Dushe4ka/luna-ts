import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { type ElectronApplication, expect, test } from "@playwright/test";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

// В Windows зависимости Bun могут быть на другом диске и находиться за junction.
// Переносим сами файлы в проект, чтобы сборщик не выходил за границы его папки.
function copyPackage(source: string, target: string) {
  mkdirSync(target);
  for (const item of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, item.name);
    const to = join(target, item.name);
    if (item.isDirectory()) copyPackage(from, to);
    else if (item.isFile()) copyFileSync(from, to);
  }
}

function titles(app: ElectronApplication) {
  return app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((w) => w.getURL().includes(".preview/"))
      .map((w) => w.getTitle()),
  );
}
async function reachable(url: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/(?:[0-9a-f-]{36}\/)?$/.test(url)) throw Error("Неверный адрес");
  return fetch(url, { signal: AbortSignal.timeout(1200), redirect: "error" }).then(
    async (r) => {
      await r.body?.cancel();
      return r.ok;
    },
    () => false,
  );
}

test("Локальная сборка Vite после согласия и освобождение порта", async ({}, info) => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    const modules = join(env.site, "node_modules");
    mkdirSync(modules);
    const dep = (name: string) =>
      realpathSync.native(join(import.meta.dirname, "../node_modules", name));
    for (const name of ["react", "react-dom", "scheduler"]) {
      const source =
        name === "scheduler"
          ? realpathSync.native(join(dep("react-dom"), "../scheduler"))
          : dep(name);
      const target = join(modules, name);
      copyPackage(source, target);
      expect(JSON.parse(readFileSync(join(target, "package.json"), "utf8")).name).toBe(name);
    }
    symlinkSync(dep("vite"), join(modules, "vite"), "junction");
    writeFileSync(join(env.site, "package.json"), '{"type":"module"}');
    writeFileSync(
      join(env.site, "index.html"),
      '<html lang="ru"><head><title>Загрузка</title></head><body><main id="root"></main><script type="module" src="/main.jsx"></script></body></html>',
    );
    writeFileSync(
      join(env.site, "style.css"),
      "body{color:rgb(21, 33, 59);font:18px system-ui;padding:32px}button{background:#2e63d6;border:none;border-radius:9px;padding:12px 20px;color:white;font:inherit}",
    );
    writeFileSync(
      join(env.site, "main.jsx"),
      `import React from "react";import {createRoot} from "react-dom/client";import "./style.css";
   function Panel(){const [count,change]=React.useState(3);React.useEffect(()=>{document.title="Список "+count+" "+getComputedStyle(document.body).color},[count]);return <><h1>Задачи на сегодня</h1><p>В работе · {count}</p><button onClick={()=>change(count+1)}>Добавить задачу</button></>}
   createRoot(document.getElementById('root')).render(<Panel/>);`,
    );
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    await page.getByRole("button", { name: "Добавить файлы или холст" }).click();
    await page.getByRole("menuitem", { name: "Локальный сайт" }).click();
    const panel = page.locator(".canvas-panel");
    const start = panel.getByRole("button", { name: "Запустить проект", exact: true });
    await expect(start).toBeEnabled();
    await panel.screenshot({ path: info.outputPath("start.png"), scale: "css" });
    await app.evaluate(({ dialog }, root) => {
      dialog.showMessageBox = (async (_win: unknown, opt: { detail?: string }) => ({
        response: opt?.detail?.includes(root) ? 1 : 0,
        checkboxChecked: false,
      })) as typeof dialog.showMessageBox;
    }, env.site);
    await start.click();
    const status = panel.getByRole("alert");
    await expect
      .poll(async () => ((await status.count()) ? await status.textContent() : titles(app)), {
        timeout: 20000,
      })
      .toEqual(["Список 3 rgb(21, 33, 59)"]);
    const url = await panel.getByLabel("Адрес локальной страницы").inputValue();
    expect(await reachable(url)).toBe(true);
    await page.screenshot({ path: info.outputPath("project.png"), scale: "css" });
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = (async () => ({
        response: 0,
        checkboxChecked: false,
      })) as typeof dialog.showMessageBox;
    });
    await panel.getByRole("button", { name: "Обновить", exact: true }).click();
    await expect(panel.getByText(/Пересборка отменена/)).toBeVisible();
    await expect.poll(() => titles(app)).toEqual(["Список 3 rgb(21, 33, 59)"]);
    expect(await reachable(url)).toBe(true);
    await panel.getByRole("button", { name: "Закрепить сервер", exact: true }).click();
    await expect(panel.getByRole("button", { name: "Открепить сервер" })).toBeVisible();
    // Внешнюю вкладку имитируем чистым окном Chromium, без preload и профиля пользователя.
    await app.evaluate(({ BrowserWindow, shell }) => {
      shell.openExternal = async (url: string) => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            partition: "external-preview-test",
          },
        });
        await w.loadURL(url);
      };
    });
    await panel.getByRole("button", { name: "Открыть в браузере", exact: true }).click();
    await expect
      .poll(
        () =>
          app.evaluate(
            ({ BrowserWindow }, url) =>
              BrowserWindow.getAllWindows()
                .find((w) => w.webContents.getURL() === url)
                ?.webContents.getTitle(),
            url,
          ),
        { timeout: 5500 },
      )
      .toBe("Список 3 rgb(21, 33, 59)");
    await app.evaluate(({ BrowserWindow }, url) => {
      BrowserWindow.getAllWindows()
        .find((w) => w.webContents.getURL() === url)
        ?.destroy();
    }, url);
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((w) => w.contentView.children.length);
      if (!window) throw Error("Нет окна");
      window.hide();
      window.show();
    });
    expect(await reachable(url)).toBe(true);
    await page.bringToFront();
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox", { name: "Поиск команд" }).fill("Настройки");
    await page.keyboard.press("Enter");
    const settings = page.getByRole("region", { name: "Настройки" });
    await settings.getByText("Предпросмотр", { exact: true }).first().click();
    const hours = settings.getByLabel("Останавливать серверы при простое");
    await expect(hours).toHaveValue("24");
    await hours.focus();
    await hours.press("Shift");
    await hours.selectOption("12");
    await expect(hours).toHaveValue("12");
    await expect(settings.getByText("Закреплён", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("preview-settings.png"), scale: "css" });
    await settings.getByRole("button", { name: /Открепить —/ }).click();
    await expect(settings.getByRole("button", { name: /Закрепить —/ })).toBeVisible();
    await settings.getByRole("button", { name: "Назад", exact: true }).click();
    await expect(panel.getByLabel("Адрес локальной страницы")).toHaveValue(url);
    await expect(
      panel.getByRole("button", { name: "Закрепить сервер", exact: true }),
    ).toBeVisible();
    await panel.getByRole("button", { name: "Остановить", exact: true }).click();
    await expect.poll(() => reachable(url)).toBe(false);
    await expect.poll(() => titles(app)).toEqual([]);
    expect(env.fake.maxInFlight()).toBe(0);
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});

test("Многофайловый сайт загружает только местные ресурсы и остаётся запущенным после закрытия", async () => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  const paths: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    paths.push(path);
    if (path === "/js/start.js") {
      res.writeHead(200, { "Content-Type": "text/javascript" });
      res.end('import { title } from "./name.js";document.title = title;');
      return;
    }
    if (path === "/js/name.js") {
      res.writeHead(200, { "Content-Type": "text/javascript" });
      res.end('export const title="Всё готово"');
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      path === "/next.html"
        ? "<title>Вторая</title>"
        : '<title>Первая</title><a style="display:block;height:100px" href="next.html">Далее</a><script type="module" src="js/start.js"></script><img src="/.env"><script>fetch("/api").catch(()=>{});</script>',
    );
  });
  try {
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error();
    const url = `http://127.0.0.1:${addr.port}/`;
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();
    await page.getByRole("button", { name: "Добавить файлы или холст" }).click();
    await page.getByRole("menuitem", { name: "Локальный сайт" }).click();
    const panel = page.locator(".canvas-panel");
    await panel.getByLabel("Загрузить ресурсы сайта").check();
    const field = panel.getByLabel("Адрес локальной страницы");
    await field.fill(url);
    await field.press("Enter");
    await expect
      .poll(async () => [await titles(app), paths])
      .toEqual([["Всё готово"], ["/", "/js/start.js", "/js/name.js"]]);
    await expect(panel.getByRole("button", { name: "Выбрать элемент" })).toBeEnabled();
    await app.evaluate(({ webContents }) => {
      const w = webContents.getAllWebContents().find((w) => w.getURL().includes(".preview/"));
      if (!w) throw Error("Нет сайта");
      for (const type of ["mouseDown", "mouseUp"] as const)
        w.sendInputEvent({ type, x: 18, y: 18, button: "left", clickCount: 1 });
    });
    await expect.poll(() => titles(app)).toEqual(["Вторая"]);
    await panel.getByRole("button", { name: "Назад", exact: true }).click();
    await expect.poll(() => titles(app)).toEqual(["Всё готово"]);
    await panel.getByRole("button", { name: "Вперёд", exact: true }).click();
    await expect.poll(() => titles(app)).toEqual(["Вторая"]);
    await panel.getByRole("button", { name: "Закрыть вкладку «Локальный сайт»" }).click();
    await expect.poll(() => titles(app)).toEqual([]);
    expect(paths).not.toContain("/api");
    expect(paths).not.toContain("/.env");
    expect(await reachable(url)).toBe(true);
  } finally {
    server.close();
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
