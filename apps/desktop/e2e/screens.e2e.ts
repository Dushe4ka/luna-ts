// Снимки экранов для дизайн-прохода (`bun run desktop:screens`, в CI не идёт): настоящее окно,
// настоящий сервер Luna и поддельная модель; обе темы, 1100×760 (узкое окно — 720×520).
// Итог — docs/superpowers/notes/desktop-screens/<имя>-<тема>.png.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ElectronApplication, expect, type Page, test } from "@playwright/test";
import { IPC, type ServerState } from "../src/shared/bridge.ts";
import {
  APP_DIR,
  alive,
  bringToFront,
  cleanup,
  type E2eEnv,
  launchApp,
  makeEnv,
  serverPid,
  stubFolderDialog,
} from "./fixtures.ts";

const OUT =
  process.env.LUNA_SCREENSHOTS_DIR ??
  join(APP_DIR, "..", "..", "docs", "superpowers", "notes", "desktop-screens");

/** Темы: тёмная «Лунный свет» и светлая. */
const THEMES = [
  { id: "dark", label: "Лунный свет" },
  { id: "light", label: "светлая" },
] as const;
type Theme = (typeof THEMES)[number]["id"];

const WIDE = { width: 1100, height: 760 };
const NARROW = { width: 720, height: 520 };

interface Run {
  e2e: E2eEnv;
  app: ElectronApplication;
  page: Page;
  /** pid серверов Luna этого запуска (после перезапуска их может быть два). */
  pids: Set<number>;
}

/** Запуск с темой: тема и «меньше движения» (неподвижный фон) — до первой отрисовки. */
async function start(theme: Theme, configured: boolean): Promise<Run> {
  const e2e = await makeEnv({ configured });
  const { app, page } = await launchApp(e2e);
  await page.waitForLoadState("domcontentloaded");
  await page.evaluate((mode) => {
    localStorage.setItem("luna.theme", mode);
    localStorage.setItem(
      "luna.appearance",
      JSON.stringify({ background: true, density: "medium", reduceMotion: true }),
    );
  }, theme);
  await page.reload();
  const run: Run = { e2e, app, page, pids: new Set() };
  await resize(run, WIDE);
  return run;
}

async function stop(run: Run | undefined): Promise<void> {
  if (run === undefined) return;
  const last = serverPid(run.e2e);
  if (last !== null) run.pids.add(last);
  // открытые снимками ворота модели — отпустить, чтобы ходы закончились
  await run.e2e.fake.close();
  if (run.app.process().exitCode === null) await run.app.close().catch(() => {});
  // в задачах остались ожидающие решения — сервер при выходе не останавливается; он наш
  for (const pid of run.pids) {
    if (!alive(pid)) continue;
    try {
      process.kill(pid);
    } catch {
      // уже завершился
    }
  }
  cleanup(run.e2e);
}

/** Размер содержимого окна. */
async function resize(run: Run, size: { width: number; height: number }): Promise<void> {
  await run.app.evaluate(({ BrowserWindow }, { width, height }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win === undefined) return;
    if (win.isMaximized()) win.unmaximize();
    win.setContentSize(width, height);
  }, size);
  await expect
    .poll(() => run.page.evaluate<number[]>("[innerWidth, innerHeight]"))
    .toEqual([size.width, size.height]);
}

async function shoot(run: Run, name: string, theme: Theme): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  // строкой: у главного процесса в типах нет DOM
  await run.page.evaluate("document.fonts.ready.then(() => 0)");
  // кнопки под курсором (hover) не должны попасть в снимок
  await run.page.mouse.move(0, 0);
  await run.page.screenshot({
    path: join(OUT, `${name}-${theme}.png`),
    animations: "disabled",
    caret: "hide",
    // ровно 1100×760 (720×520) точек, без удвоения на Retina
    scale: "css",
  });
}

/** Состояние сервера в окно напрямую — как его прислал бы главный процесс. */
async function sendState(run: Run, state: ServerState): Promise<void> {
  await run.app.evaluate(
    ({ BrowserWindow }, { channel, value }) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel, value);
    },
    { channel: IPC.serverState, value: state },
  );
}

for (const { id: theme, label } of THEMES) {
  test.describe(`Мастерская — ${label}`, () => {
    test.describe.configure({ mode: "serial" });
    let run: Run;
    test.beforeAll(async () => {
      run = await start(theme, true);
    });
    test.afterAll(async () => {
      await stop(run);
    });

    const page = () => run.page;
    const rail = () => page().getByRole("navigation", { name: "Проекты" });
    const railItem = (name: string) =>
      rail().getByRole("button", { name: new RegExp(`^${name}(:|$)`) });
    const tasks = () => page().getByRole("list", { name: "Задачи" });
    const row = (title: string) => tasks().getByRole("button").filter({ hasText: title });
    const composer = () => page().getByRole("combobox", { name: "Сообщение для Luna" });
    const feed = () => page().getByRole("log", { name: "Лента задачи" });

    /** Отправить; новая задача ещё может подключаться — тогда повторить, пока текст не уйдёт. */
    async function send(text: string): Promise<void> {
      await expect(async () => {
        await expect(composer()).toBeEnabled();
        if ((await composer().inputValue()) === "") await composer().fill(text);
        await composer().press("Enter");
        await expect(composer()).toHaveValue("", { timeout: 1000 });
      }).toPass({ timeout: 15_000 });
    }

    /** «Новая задача»; в занятом проекте — «Запустить» в вопросе о параллельной работе. */
    async function newTask(): Promise<void> {
      const main = page().locator("main.workshop-main");
      const before = await main.getAttribute("data-session");
      await page().getByRole("button", { name: "Новая задача" }).click();
      const dialog = page().getByRole("alertdialog");
      const asked = await dialog.waitFor({ timeout: 1500 }).then(
        () => true,
        () => false,
      );
      if (asked) await dialog.getByRole("button", { name: "Запустить" }).click();
      // открыта именно новая задача (а не прежняя), её поле ввода готово
      await expect
        .poll(async () => {
          const now = await main.getAttribute("data-session");
          return now !== null && now !== before;
        })
        .toBe(true);
      await expect(composer()).toBeVisible();
    }

    /** Задача, итог которой виден в списке: ответ модели ждёт, пока задачу не закроют. */
    async function finishedAway(text: string, marker: string): Promise<void> {
      const gate = run.e2e.fake.hold(marker);
      await newTask();
      await send(text);
      await expect.poll(() => run.e2e.fake.inFlight()).toBeGreaterThan(0);
      await railItem("сайт").click();
      gate.open();
    }

    test("1. пустой запуск", async () => {
      await expect(rail()).toBeVisible({ timeout: 30_000 });
      await expect(page().getByText("Откройте папку или начните в Личном")).toBeVisible();
      const pid = serverPid(run.e2e);
      if (pid !== null) run.pids.add(pid);
      await shoot(run, "01-empty", theme);
    });

    test("D2. Вложения и материалы на широком и узком экранах", async () => {
      await railItem("Личное").click();
      await newTask();
      await page()
        .locator('input[type="file"][multiple]')
        .setInputFiles({
          name: "Продажи — квартальный отчёт.csv",
          mimeType: "text/csv",
          buffer: Buffer.from("месяц,заказы\nмарт,42\n"),
        });
      const pasted = readFileSync(
        new URL("../../luna/test/fixtures/materials/pixel.png", import.meta.url),
        "base64",
      );
      await composer().focus();
      await page().evaluate(`(() => {
        const clipboard = new DataTransfer();
        const bytes = Uint8Array.from(atob(${JSON.stringify(pasted)}), (value) => value.charCodeAt(0));
        clipboard.items.add(new File([bytes], "Снимок.png", { type: "image/png" }));
        document.activeElement.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }),
        );
      })()`);
      await page()
        .getByRole("button", { name: /^Вложения черновика/ })
        .click();
      const draft = page().getByRole("list", { name: "Вложения черновика" });
      await expect(draft.getByText("Готово", { exact: false })).toHaveCount(2);
      const preview = draft.locator('img[alt="Предпросмотр Снимок.png"]');
      await expect(preview).toBeVisible();
      await expect(preview).toHaveJSProperty("naturalWidth", 1);
      await composer().fill("Посмотри квартальный отчёт");
      await shoot(run, "d2-attachments", theme);
      await send("Посмотри квартальный отчёт");
      await feed()
        .getByRole("button", { name: /^Вложения сообщения/ })
        .click();
      await expect(feed().getByRole("list", { name: "Вложения сообщения" })).toBeVisible();

      await resize(run, NARROW);
      await shoot(run, "d2-attachments-narrow", theme);
      await page().getByRole("button", { name: "О задаче" }).click();
      await page().getByText("Материалы", { exact: true }).click();
      await expect(page().getByRole("heading", { name: /^От вас/ })).toBeVisible();
      await expect(page().locator(".materials img")).toHaveJSProperty("naturalWidth", 1);
      await shoot(run, "d2-materials-narrow", theme);
      await page().keyboard.press("Escape");
      await resize(run, WIDE);

      // Повторяющиеся имена не должны приводить к потере отдельных вложений.
      const image = readFileSync(new URL("../build/icon.png", import.meta.url));
      await page()
        .locator('input[type="file"][multiple]')
        .setInputFiles(
          Array.from({ length: 4 }, () => ({
            name: "image.png",
            mimeType: "image/png",
            buffer: image,
          })),
        );
      await expect(page().getByRole("button", { name: "Отправить", exact: true })).toBeEnabled();
      await send("Проверь четыре снимка");
      const materials = page().locator(".materials");
      const toggle = materials.getByRole("button", { name: "Материалы", exact: true });
      if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
      const group = materials.getByRole("button", { name: /image.png.*×4/ });
      await expect(group).toBeVisible();
      await group.click();
      const copies = materials.getByRole("list", { name: "image.png" });
      await expect(copies.getByRole("listitem")).toHaveCount(4);
      await expect(copies.locator("img")).toHaveCount(4);
      await shoot(run, "d2-stack-copies", theme);
    });

    test("2–4. задачи во всех статусах, лента, полный доступ", async () => {
      await stubFolderDialog(run.app, run.e2e.site);
      await rail().getByRole("button", { name: "Открыть папку" }).click();
      await expect(railItem("сайт")).toBeVisible();

      // ждёт решения: длинный ответ с кодом, затем запись файла → карточка с diff
      await newTask();
      await send("Расскажи про проект");
      await expect(feed()).toContainText("Структура проекта");
      await send("Напиши файл notes.md");
      await expect(page().locator("fieldset.approval")).toBeVisible();

      // готово, с полным доступом (и снимок диалога полного доступа)
      const doneGate = run.e2e.fake.hold("обзор");
      await newTask();
      await page()
        .getByRole("button", { name: /^Доступ:/ })
        .click();
      await page().getByRole("menuitemradio", { name: "Полный доступ" }).click();
      await expect(page().getByRole("alertdialog")).toBeVisible();
      await shoot(run, "04-full-access", theme);
      await page().getByRole("alertdialog").getByRole("button", { name: "Включить" }).click();
      await expect(page().getByRole("alertdialog")).toBeHidden();
      await send("Сделай обзор проекта");
      await expect.poll(() => run.e2e.fake.inFlight()).toBeGreaterThan(0);
      await railItem("сайт").click();
      doneGate.open();
      await expect(row("Сделай обзор проекта")).toHaveClass(/task--done/, { timeout: 20_000 });

      // ошибка сервера модели
      run.e2e.fake.failOn("сборку");
      await finishedAway("Проверь сборку", "сборку");
      await expect(row("Проверь сборку")).toHaveClass(/task--error/, { timeout: 30_000 });

      // задачи идут (модель держит ответ), лишние ждут слот модели — «в очереди». Сколько
      // слотов свободно, решает сервер (после ошибки модели темп может быть снижен), поэтому
      // проверяем только, что есть и идущие, и ожидающие; у ждущей слот задачи ещё нет
      // названия (оно появляется с началом хода)
      run.e2e.fake.hold("стили");
      run.e2e.fake.hold("тесты");
      run.e2e.fake.hold("зависимости");
      for (const text of ["Перепиши стили", "Добавь тесты", "Обнови зависимости"]) {
        await newTask();
        await send(text);
      }
      await railItem("сайт").click();
      await expect(tasks().locator(".task--running").first()).toBeVisible({ timeout: 20_000 });
      await expect(tasks().locator(".task--queued").first()).toBeVisible({ timeout: 20_000 });

      // «Мастерская»: открыта задача, ждущая решения
      await row("Расскажи про проект").click();
      await expect(page().locator("fieldset.approval")).toBeVisible();
      await shoot(run, "02-workshop", theme);

      // лента: карточка с diff и длинный ответ с блоком кода
      await page().locator("fieldset.approval").scrollIntoViewIfNeeded();
      await shoot(run, "03-chat-approval", theme);
      await feed()
        .getByRole("heading", { name: "Структура проекта" })
        .evaluate((el) =>
          (el as unknown as { scrollIntoView(o: object): void }).scrollIntoView({ block: "start" }),
        );
      await shoot(run, "03-chat-markdown", theme);
    });

    test("5. настройки — все разделы", async () => {
      await rail().getByRole("button", { name: "Настройки" }).click();
      const settings = page().getByRole("region", { name: "Настройки" });
      await expect(settings).toBeVisible();
      const sections = [
        ["model", "Модель и сервер"],
        ["offline", "Без интернета"],
        ["access", "Доступ"],
        ["extensions", "Плагины"],
        ["projects", "Проекты"],
        ["appearance", "Внешний вид"],
      ] as const;
      for (const [id, name] of sections) {
        await settings
          .getByRole("navigation", { name: "Разделы настроек" })
          .getByRole("button", { name })
          .click();
        if (id === "extensions") {
          const store = page().getByRole("dialog", { name: "Магазин плагинов" });
          await expect(store.getByRole("heading", { name: "Магазин плагинов" })).toBeVisible();
          await shoot(run, "05-settings-extensions", theme);
          await store.getByRole("button", { name: "Закрыть магазин" }).click();
          continue;
        }
        await expect(settings.getByRole("heading", { name, level: 2 })).toBeVisible();
        if (id === "model") {
          await settings.getByRole("button", { name: "Проверить подключение" }).click();
          await expect(settings.getByText("Модель вызывает инструменты")).toBeVisible();
        }
        await shoot(run, `05-settings-${id}`, theme);
      }
      await settings.getByRole("button", { name: "Назад" }).click();
      await expect(settings).toBeHidden();
    });

    test("5b. выбор модели и свёрнутая панель задачи", async () => {
      await row("Сделай обзор проекта").click();
      const model = page().getByRole("button", { name: /^Сменить модель:/ });
      await expect(model).toBeEnabled();
      await model.click();
      const picker = page().getByRole("dialog", { name: "Выбор модели" });
      await expect(picker).toBeVisible();
      await expect(picker.getByRole("searchbox", { name: "Поиск модели" })).toBeFocused();
      await shoot(run, "05b-model-picker", theme);
      await model.click();
      await expect(picker).toBeHidden();

      await page().getByRole("button", { name: "Свернуть панель «О задаче»" }).click();
      await expect(page().getByRole("complementary", { name: "О задаче" })).toBeHidden();
      const reopen = page().getByRole("button", { name: "О задаче" });
      await expect(reopen).toBeVisible();
      await expect.poll(async () => (await reopen.boundingBox())?.height).toBeLessThan(48);
      await shoot(run, "05c-info-collapsed", theme);
      await reopen.click();
      await expect(page().getByRole("complementary", { name: "О задаче" })).toBeVisible();
      await row("Расскажи про проект").click();
    });

    test("7. узкое окно 720×520: «Мастерская» и лента", async () => {
      await resize(run, NARROW);
      await expect(page().locator(".workshop[data-compact='true']")).toBeVisible();
      await shoot(run, "07-narrow", theme);
      // панель «О задаче» — за кнопкой, выезжает поверх ленты
      await page().getByRole("button", { name: "О задаче" }).click();
      await expect(page().getByRole("complementary", { name: "О задаче" })).toBeVisible();
      await shoot(run, "07-narrow-info", theme);
      await page().keyboard.press("Escape");
      await expect(page().getByRole("complementary", { name: "О задаче" })).toBeHidden();
      await resize(run, WIDE);
    });

    test("8. «Связь с Luna потеряна»", async () => {
      // настоящий путь: убить сервер этого запуска; баннер виден, пока надзор перезапускает
      // сервер (около секунды) — снимок сразу; не успели — дождаться нового и повторить
      const banner = page().locator(".lost-banner");
      let shot = false;
      for (let attempt = 0; attempt < 3 && !shot; attempt += 1) {
        const pid = serverPid(run.e2e);
        expect(pid).not.toBeNull();
        run.pids.add(pid as number);
        await bringToFront(run.app);
        process.kill(pid as number);
        // функция, не строка: CSP окна не разрешает eval
        await run.page.waitForFunction(
          () =>
            (
              globalThis as unknown as { document: { querySelector(s: string): unknown } }
            ).document.querySelector(".lost-banner") !== null,
          undefined,
          { polling: 25, timeout: 20_000 },
        );
        await shoot(run, "08-lost", theme);
        shot = await banner.isVisible();
        await expect
          .poll(
            () => {
              const next = serverPid(run.e2e);
              return next !== null && next !== pid;
            },
            { timeout: 30_000 },
          )
          .toBe(true);
        const next = serverPid(run.e2e);
        if (next !== null) run.pids.add(next);
        await expect(banner).toBeHidden({ timeout: 30_000 });
        await expect(rail()).toBeVisible({ timeout: 30_000 });
      }
      expect(shot).toBe(true);
    });

    test("9. «Работает другая версия Luna»", async () => {
      await sendState(run, { kind: "busy-other", version: "0.9.0" });
      await expect(page().getByText(/Работает другая версия Luna \(0\.9\.0\)/)).toBeVisible();
      await shoot(run, "09-busy-other", theme);
      // подтверждение: вуаль на всё окно, а не только на стеклянную карточку
      await page().getByRole("button", { name: "Остановить другую версию" }).click();
      await expect(page().getByRole("alertdialog")).toBeVisible();
      await shoot(run, "09b-busy-other-confirm", theme);
      await page().keyboard.press("Escape");
      await expect(page().getByRole("alertdialog")).toBeHidden();
    });

    test("10. «Не удалось запустить Luna»", async () => {
      await sendState(run, {
        kind: "failed",
        message: "Сервер Luna не ответил за 20 секунд.",
        logPath: "~/Library/Logs/Luna/server.log",
      });
      await expect(
        page().getByRole("heading", { name: "Не удалось запустить Luna" }),
      ).toBeVisible();
      await shoot(run, "10-failed", theme);
    });
  });

  test.describe(`Мастер первого запуска — ${label}`, () => {
    test.describe.configure({ mode: "serial" });
    let run: Run;
    test.beforeAll(async () => {
      run = await start(theme, false);
    });
    test.afterAll(async () => {
      await stop(run);
    });

    test("6. шаги мастера 1–3", async () => {
      const page = run.page;
      await expect(page.getByText("Шаг 1 из 3")).toBeVisible({ timeout: 30_000 });
      const pid = serverPid(run.e2e);
      if (pid !== null) run.pids.add(pid);
      await shoot(run, "06-wizard-1", theme);

      await page.getByLabel("Провайдер").selectOption({ label: "+ Свой сервер…" });
      await page.getByLabel("Название").fill("fake");
      await page.getByLabel("Адрес").fill(run.e2e.fake.baseUrl);
      await page.getByLabel("Модель", { exact: true }).fill("fake-model");
      await page.getByRole("button", { name: "Сохранить и продолжить" }).click();
      await expect(page.getByText("Шаг 2 из 3")).toBeVisible();
      await shoot(run, "06-wizard-2", theme);

      await page.getByRole("button", { name: "Нет, интернет есть" }).click();
      await expect(page.getByText("Шаг 3 из 3")).toBeVisible();
      await shoot(run, "06-wizard-3", theme);
    });
  });
}
