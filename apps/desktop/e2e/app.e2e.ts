// e2e: настоящее окно Electron (собранное, app:// с CSP) + настоящий сервер Luna + поддельная
// модель. Один запуск приложения на все сценарии: они идут по порядку и продолжают друг друга.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ElectronApplication, expect, type Locator, type Page, test } from "@playwright/test";
import {
  alive,
  cleanup,
  type E2eEnv,
  launchApp,
  makeEnv,
  reconnectSeen,
  serverPid,
  stubFolderDialog,
  watchReconnect,
} from "./fixtures.ts";

test.describe.configure({ mode: "serial" });

let e2e: E2eEnv;
let app: ElectronApplication;
let page: Page;
let failed = false;
/** Приложение уже закрыто (сценарий 7). */
let closed = false;
/** pid сервера Luna этого запуска — для проверки после выхода. */
let pid: number | null = null;

test.beforeAll(async () => {
  e2e = await makeEnv();
  ({ app, page } = await launchApp(e2e));
  await app.context().tracing.start({ screenshots: true, snapshots: true });
});

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) failed = true;
});

test.afterAll(async ({}, testInfo) => {
  if (app !== undefined && !closed) {
    await stopTrace(testInfo.outputPath("electron-trace.zip"));
    await app.close().catch(() => {});
  }
  // свой сервер Luna — только он, по pid этого запуска (сценарий 7 уже подтвердил выход — `null`)
  if (pid !== null && alive(pid)) {
    try {
      process.kill(pid);
    } catch {
      // уже завершился
    }
  }
  await e2e?.fake.close();
  if (e2e !== undefined) cleanup(e2e);
});

/** Остановить трассу; сохранить — только если что-то упало (CI выкладывает её артефактом). */
async function stopTrace(path: string): Promise<void> {
  await app
    .context()
    .tracing.stop(failed ? { path } : {})
    .catch(() => {});
}

const rail = () => page.getByRole("navigation", { name: "Проекты" });
/** Кнопка проекта в полосе: подпись начинается с имени (дальше — «: идёт работа» и т. п.). */
const railItem = (name: string) =>
  rail().getByRole("button", { name: new RegExp(`^${name}(:|$)`) });
const tasks = () => page.getByRole("list", { name: "Задачи" });
const taskRow = (n: number) => tasks().getByRole("listitem").nth(n).locator("button[data-task]");
const composer = () => page.getByRole("combobox", { name: "Сообщение для Luna" });
const feed = () => page.getByRole("log", { name: "Лента задачи" });

async function send(text: string): Promise<void> {
  const box = composer();
  await expect(box).toBeEnabled();
  await box.fill(text);
  await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled();
  await box.press("Enter");
}

async function captureDocuments(list: Locator, file: string) {
  const rows = list.locator(".doc-card");
  for (const row of await rows.all()) {
    const box = await row.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeLessThanOrEqual(48);
    const name = row.locator(".material__name");
    await expect(name).toHaveAttribute("title", (await name.textContent()) ?? "");
    await expect(name).toHaveCSS("text-overflow", "ellipsis");
    await expect(row.locator(".material__meta")).toHaveText(/^\d[\d\s,]* (Ки|Ми)?Б$/);
  }
  await page.mouse.move(0, 0);
  await list.screenshot({
    path: test.info().outputPath(file),
    scale: "css",
    animations: "disabled",
  });
}

async function addFolder(path: string, name: string): Promise<Locator> {
  await stubFolderDialog(app, path);
  await rail().getByRole("button", { name: "Открыть папку" }).click();
  const item = railItem(name);
  await expect(item).toBeVisible();
  return item;
}

test("1. запуск без мастера, «+» добавляет папку с кириллицей и пробелом", async () => {
  // продакшен-путь окна: app:// (не dev-сервер Vite)
  expect(page.url()).toMatch(/^app:\/\//);
  await expect(rail()).toBeVisible({ timeout: 30_000 });
  // модель настроена (свой сервер) — мастера нет, сразу «Мастерская»
  await expect(page.getByText("Откройте папку или начните в Личном")).toBeVisible();
  // данные окна и сервер — только временные: не настоящий userData и не чужой сервер
  const userData = await app.evaluate(({ app: electronApp }) => electronApp.getPath("userData"));
  expect(userData).toBe(e2e.appData);
  pid = serverPid(e2e);
  expect(pid).not.toBeNull();

  const site = await addFolder(e2e.site, "сайт");
  await expect(site).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("heading", { name: "сайт" })).toBeVisible();
});

test("2. задача пишет файл после «Разрешить»; done → открыть → idle", async () => {
  const gate = e2e.fake.holdAfterTool();
  await page.getByRole("button", { name: "Новая задача" }).click();
  await composer().click();
  await expect(page.locator(".composer__field")).toHaveCSS("outline-style", "none");
  await send("напиши файл hello.txt");
  const card = page.locator("fieldset.approval");
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Разрешить" }).click();
  await expect.poll(() => existsSync(join(e2e.site, "hello.txt"))).toBe(true);
  expect(readFileSync(join(e2e.site, "hello.txt"), "utf8")).toBe("привет из e2e\n");

  // уйти из задачи, пока модель не ответила: итог увидим в списке как «готово»
  await railItem("сайт").click();
  await expect(page.getByText("Выберите задачу или начните новую")).toBeVisible();
  gate.open();
  const row = taskRow(0);
  await expect(row).toHaveClass(/task--done/, { timeout: 20_000 });
  await expect(row).toContainText("готово");

  await row.click();
  await expect(feed()).toContainText("Готово: файл записан.");
  await expect(taskRow(0)).toHaveClass(/task--idle/);
});

test("3. две задачи в двух проектах идут параллельно и обе готовы", async () => {
  const gate = e2e.fake.hold("параллельно");
  // проект «сайт» уже выбран: новая задача в нём
  await railItem("сайт").click();
  await page.getByRole("button", { name: "Новая задача" }).click();
  await send("первая задача параллельно");
  await expect.poll(() => e2e.fake.inFlight()).toBe(1);

  await addFolder(e2e.second, "второй проект");
  await page.getByRole("button", { name: "Новая задача" }).click();
  await send("вторая задача параллельно");
  // обе задачи ждут модель одновременно
  await expect.poll(() => e2e.fake.inFlight()).toBe(2);
  expect(e2e.fake.maxInFlight()).toBeGreaterThanOrEqual(2);

  // закрыть открытую задачу, чтобы итог остался «готово», и отпустить модель
  await railItem("второй проект").click();
  gate.open();
  await expect(taskRow(0)).toHaveClass(/task--done/, { timeout: 20_000 });
  await railItem("сайт").click();
  await expect(tasks().locator(".task--done")).toHaveCount(1, { timeout: 20_000 });
  await expect(tasks().locator(".task--done")).toContainText("первая задача параллельно");
});

test("4. «Личное»: вопрос-ответ не создаёт папку материалов", async () => {
  await railItem("Личное").click();
  await page.getByRole("button", { name: "Новая задача" }).click();
  await send("Сколько будет 2+2?");
  await expect(feed()).toContainText("Ответ Luna: Сколько будет 2+2?");
  // ход закончился (открытая задача просмотрена — idle): позже папка уже не появится
  await expect(taskRow(0)).toHaveClass(/task--idle/);
  // папка «Личного» есть (с кириллицей в пути), но папки беседы в ней нет — и не появляется
  // в течение окна устойчивости
  expect(existsSync(e2e.personal)).toBe(true);
  const materials = () =>
    readdirSync(e2e.personal, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name);
  const until = Date.now() + 1500;
  while (Date.now() < until) {
    expect(materials()).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  expect(materials()).toEqual([]);
});

test("D2. Таблица и вставленный снимок в контексте модели, экспорт результата", async () => {
  await railItem("сайт").click();
  await page.getByRole("button", { name: "Новая задача" }).click();
  const report = join(e2e.site, "report.txt");
  const exported = join(e2e.root, "Копия отчёта.txt");
  writeFileSync(report, "Результат D2\n");

  await page.locator('input[type="file"][multiple]').setInputFiles({
    name: "Данные.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("код,значение\nD2-421,42\n"),
  });
  const pasted = readFileSync(
    new URL("../../luna/test/fixtures/materials/pixel.png", import.meta.url),
    "base64",
  );
  await composer().fill("Опубликуй контрольный отчёт");
  await composer().focus();
  // Событие создаётся внутри Chromium, где доступны конструкторы буфера обмена.
  await page.evaluate(`(() => {
    const clipboard = new DataTransfer();
    const bytes = Uint8Array.from(atob(${JSON.stringify(pasted)}), (value) => value.charCodeAt(0));
    clipboard.items.add(new File([bytes], "Снимок.png", { type: "image/png" }));
    document.activeElement.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }),
    );
  })()`);
  const toggle = page.getByRole("button", { name: /^Вложения черновика, 2 файла/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle.locator("img")).toHaveJSProperty("naturalWidth", 1);
  await toggle.click();
  const draft = page.getByRole("list", { name: "Вложения черновика" });
  await expect(draft).toContainText("Данные.csv");
  await expect(draft).toContainText("Снимок.png");
  const preview = draft.locator('img[alt="Предпросмотр Снимок.png"]');
  await expect(preview).toBeVisible();
  await expect(preview).toHaveJSProperty("naturalWidth", 1);
  const cards = draft.locator(".material-row--draft");
  await expect(cards).toHaveCount(2);
  for (const card of await cards.all()) {
    expect((await card.boundingBox())?.height).toBeLessThanOrEqual(64);
  }
  const submit = page.getByRole("button", { name: "Отправить", exact: true });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(composer()).toHaveValue("");
  await expect(page.getByRole("list", { name: "Вложения черновика" })).toHaveCount(0);
  const approval = page.locator("fieldset.approval");
  await approval.getByRole("button", { name: "Разрешить" }).click();
  await expect(feed()).toContainText("Готово: файл записан.");
  const files = feed().getByRole("button", { name: /^Вложения сообщения, 2 файла/ });
  await expect(files).toHaveAttribute("aria-expanded", "false");
  await files.scrollIntoViewIfNeeded();
  await expect(files.locator("img")).toHaveJSProperty("naturalWidth", 1);
  await files.click();
  await expect(feed()).toContainText("Данные.csv");
  await expect(feed()).toContainText("Снимок.png");

  const workspace = page.locator(".canvas-panel");
  const closePreview = workspace.getByRole("button", { name: "Закрыть холст" });
  await feed()
    .getByRole("button", { name: /Посмотреть Данные.csv/ })
    .click();
  await expect(workspace.getByRole("cell", { name: "D2-421" })).toBeVisible();
  await closePreview.click();
  const reportLink = feed().getByRole("button", { name: "Открыть report.txt" });
  await expect(reportLink).toBeVisible();
  const single = feed().locator(".doc-list").filter({ hasText: "report.txt" });
  await expect(single.locator(".doc-card")).toHaveCount(1);
  await captureDocuments(single, "document-single.png");
  expect(
    await single.locator(".material__name").evaluate((node) => {
      const el = node as unknown as { scrollWidth: number; clientWidth: number };
      return el.scrollWidth <= el.clientWidth;
    }),
  ).toBe(true);
  await reportLink.click();
  await expect(workspace.getByText("Результат D2", { exact: true })).toBeVisible();
  await closePreview.click();
  await expect(workspace).toHaveCount(0);
  writeFileSync(report, "Следующая версия");
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = (async () => ({
      canceled: false,
      filePath,
    })) as typeof dialog.showSaveDialog;
  }, exported);
  await page.getByText("Материалы", { exact: true }).click();
  const photo = page.locator(".materials").getByRole("button", { name: /Посмотреть Снимок.png/ });
  await expect(photo.locator("img")).toHaveJSProperty("naturalWidth", 1);
  if (process.env.LUNA_SCREENSHOTS_DIR)
    await page.screenshot({ path: join(process.env.LUNA_SCREENSHOTS_DIR, "stack-history.png") });
  await photo.click();
  const viewer = page.getByRole("dialog", { name: "Снимок.png" });
  await expect(viewer.locator("img")).toHaveJSProperty("naturalWidth", 1);
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  const save = page.getByRole("button", { name: /Сохранить как/ });
  await save.click();
  await expect.poll(() => existsSync(exported)).toBe(true);
  expect(readFileSync(exported, "utf8")).toBe("Результат D2\n");

  const result = page.locator(".material-row").filter({ has: save });
  await expect(result).toHaveAttribute("draggable", "true");
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) throw new Error("Нет окна Electron");
    const isFocused = win.isFocused;
    win.isFocused = () => true;
    const { webContents } = win;
    const startDrag = webContents.startDrag;
    webContents.startDrag = () => {
      webContents.startDrag = startDrag;
      win.isFocused = isFocused;
      throw new Error("Системное перетаскивание недоступно");
    };
  });
  await result.dispatchEvent("dragstart");
  await expect(result.getByRole("alert")).toContainText("Не удалось перетащить файл");
  await expect(save).toBeEnabled();
  expect(readFileSync(join(e2e.appData, "logs", "main.log"), "utf8")).toContain(
    "Не удалось начать системное перетаскивание результата",
  );
});

test("Документы в ответе — ссылка на прежний файл и группа новых", async () => {
  for (const name of ["Смета ремонта.xlsx", "Осмотр.docx", "Тарифы.pdf", "Данные.csv"]) {
    writeFileSync(join(e2e.site, name), "тест");
  }
  await send("Собери документы по квартирам");
  const group = feed().locator(".doc-list").last();
  await expect(feed().getByRole("button", { name: "отчёт", exact: true })).toBeVisible();
  await expect(group.locator(".doc-open")).toHaveCount(3);
  const expand = group.getByRole("button", { name: /Показать ещё/ });
  await expect(expand).toBeVisible();
  await captureDocuments(group, "document-group.png");
  if (process.env.LUNA_SCREENSHOTS_DIR)
    await page.screenshot({ path: join(process.env.LUNA_SCREENSHOTS_DIR, "agent-documents.png") });
  await expand.click();
  await expect(group.locator(".doc-open")).toHaveCount(4);
  await group.getByRole("button", { name: "Свернуть" }).click();
  await expect(group.locator(".doc-open")).toHaveCount(3);
});

test("D2. Десять вложений занимают одну строку и раскрываются с клавиатуры", async () => {
  await page.getByText("Материалы", { exact: true }).click();
  const names = [
    "Расходы.csv",
    "План ремонта.md",
    "Кухня.txt",
    "Смета подрядчика.csv",
    "Обмеры.txt",
    "Доставка.csv",
    "Материалы.txt",
    "Сроки.md",
    "Предложение по работам с длинным названием от подрядчика.csv",
    "Черновик.txt",
  ];
  await page.locator('input[type="file"][multiple]').setInputFiles(
    names.map((name) => ({
      name,
      mimeType: name.endsWith(".csv")
        ? "text/csv"
        : name.endsWith(".md")
          ? "text/markdown"
          : "text/plain",
      buffer: Buffer.from("материалы,сумма\nплитка,4000"),
    })),
  );
  await composer().fill("Сравни предложения по ремонту квартиры.");
  const draft = page.getByRole("button", { name: /^Вложения черновика/ });
  await expect(draft).toContainText("10 файлов");
  const submit = page.getByRole("button", { name: "Отправить", exact: true });
  await expect(submit).toBeEnabled();
  expect((await draft.boundingBox())?.height).toBeLessThanOrEqual(52);
  await draft.press("Space");
  const list = page.getByRole("list", { name: "Вложения черновика" });
  await expect(list.getByRole("listitem")).toHaveCount(10);
  expect(
    await list.evaluate((element) => {
      const el = element as unknown as {
        scrollHeight: number;
        clientHeight: number;
        scrollWidth: number;
        clientWidth: number;
      };
      return el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth;
    }),
  ).toBe(true);
  await composer().click();
  if (process.env.LUNA_SCREENSHOTS_DIR)
    await page.screenshot({
      path: join(process.env.LUNA_SCREENSHOTS_DIR, "attachments-draft.png"),
    });
  await list.getByRole("button", { name: "Удалить Черновик.txt" }).click();
  await expect(draft).toContainText("9 файлов");
  await draft.press("Enter");
  await expect(list).toHaveCount(0);
  await submit.click();
  const received = feed().getByRole("button", { name: /^Вложения сообщения, 9 файлов/ });
  await expect(received).toHaveAttribute("aria-expanded", "false");
  await expect(draft).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeVisible();
  if (process.env.LUNA_SCREENSHOTS_DIR)
    await page.screenshot({ path: join(process.env.LUNA_SCREENSHOTS_DIR, "attachments-sent.png") });
  await received.click();
  const sent = feed().getByRole("list", { name: "Вложения сообщения" }).last();
  await expect(sent.getByRole("listitem")).toHaveCount(9);
  await expect(sent).not.toContainText("Черновик.txt");
});

test("4б. кнопка копирует блок кода в системный буфер", async () => {
  const previous = await app.evaluate(({ clipboard }) => clipboard.readText());
  try {
    await railItem("сайт").click();
    await page.getByRole("button", { name: "Новая задача" }).click();
    await send("Расскажи про проект");
    const copy = feed().getByRole("button", { name: "Копировать", exact: true });
    await expect(copy).toBeVisible();
    await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeVisible();
    await expect
      .poll(async () => (await copy.boundingBox())?.width ?? Infinity)
      .toBeLessThanOrEqual(44);
    const codePadding = await feed()
      .locator(".md-code pre")
      .evaluate((block) => {
        const element = block as unknown as {
          ownerDocument: {
            defaultView: {
              getComputedStyle: (value: unknown) => { paddingTop: string };
            };
          };
        };
        return Number.parseFloat(
          element.ownerDocument.defaultView.getComputedStyle(element).paddingTop,
        );
      });
    expect(codePadding).toBeLessThanOrEqual(24);
    await copy.click();
    await expect(feed().getByRole("button", { name: "Скопировано" })).toBeVisible();
    const copied = await app.evaluate(({ clipboard }) => clipboard.readText());
    // Windows хранит многострочный текст в буфере с CRLF; содержимое кода при этом то же.
    expect(copied.replaceAll("\r\n", "\n")).toBe(
      [
        "export async function build(pages: string[]): Promise<void> {",
        "  for (const page of pages) {",
        "    const html = await render(page);",
        '    await write(join("dist", page), minify(html));',
        "  }",
        "}",
      ].join("\n"),
    );
  } finally {
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), previous);
  }
});

test("4в. свёрнутая панель «О задаче» не перекрывает сообщения", async () => {
  await railItem("Личное").click();
  await page.getByRole("button", { name: "Новая задача" }).click();
  await expect(page.getByRole("complementary", { name: "О задаче" })).toBeVisible();
  await page.getByRole("button", { name: "Свернуть панель «О задаче»" }).click();
  const toggle = page.getByRole("button", { name: "О задаче", exact: true });
  await expect(toggle).toBeVisible();
  const control = await toggle.boundingBox();
  const chat = await page.locator(".workshop-main__bar + *").boundingBox();
  if (!chat || !control) throw new Error("Не видны чат и кнопка «О задаче»");
  expect(control.y + control.height).toBeLessThanOrEqual(chat.y);
  if (process.env.LUNA_SCREENSHOTS_DIR)
    await page.screenshot({ path: join(process.env.LUNA_SCREENSHOTS_DIR, "task-bar.png") });
  await toggle.click();
  await expect(page.getByRole("complementary", { name: "О задаче" })).toBeVisible();
});

test("4г. границы скрывают панели, наведение показывает их поверх чата, закрепление возвращает в сетку", async () => {
  const workshop = page.locator(".workshop");
  const main = workshop.locator(".workshop-main");
  const box = await workshop.boundingBox();
  if (!box) throw new Error("Мастерская не видна");
  const y = box.y + box.height / 2;
  const leave = () => page.mouse.move(box.x + box.width / 2, y);
  const mainWidth = async () => {
    const bounds = await main.boundingBox();
    if (!bounds) throw new Error("Область чата не видна");
    return bounds.width;
  };
  const sides = [
    {
      edge: box.x + 1,
      panel: workshop.getByRole("complementary", { name: "Задачи проекта" }),
      handle: workshop.getByRole("separator", { name: "Ширина панели задач" }),
      pin: workshop.getByRole("button", { name: "Закрепить панель задач" }),
    },
    {
      edge: box.x + box.width - 1,
      panel: workshop.getByRole("complementary", { name: "О задаче" }),
      handle: workshop.getByRole("separator", { name: "Ширина панели «О задаче»" }),
      pin: workshop.getByRole("button", { name: "Закрепить панель «О задаче»" }),
    },
  ];

  const original = await mainWidth();
  const savedWidths: number[] = [];
  for (const { edge, panel, handle } of sides) {
    const before = await mainWidth();
    const prior = Number(await handle.getAttribute("aria-valuenow"));
    const grip = await handle.boundingBox();
    if (!grip) throw new Error("Граница не видна");
    const x = grip.x + grip.width / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + Math.sign(edge - x) * 18, y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(mainWidth).toBeGreaterThan(before);
    const saved = Number(await handle.getAttribute("aria-valuenow"));
    expect(saved).toBeLessThan(prior);
    expect(await mainWidth()).toBeCloseTo(before + prior - saved, 0);
    savedWidths.push(saved);
    await expect(panel).toBeVisible();
    await handle.hover();
    await page.mouse.down();
    try {
      await page.mouse.move(edge, y, { steps: 12 });
    } finally {
      await page.mouse.up();
    }
    await leave();
    await expect(panel).toBeHidden();
    await expect(handle).toBeHidden();
  }

  for (const { edge, panel, handle, pin } of sides) {
    const width = await mainWidth();
    await page.mouse.move(edge, y);
    await expect(panel).toBeVisible();
    await expect(pin).toBeVisible();
    expect(await mainWidth()).toBe(width);
    await leave();
    await expect(panel).toBeHidden();
    await expect(handle).toBeHidden();

    await page.mouse.move(edge, y);
    await pin.click();
    await leave();
    await expect(pin).toBeHidden();
    await expect.poll(mainWidth).toBeLessThan(width);
    await expect(handle).toHaveAttribute("aria-valuenow", String(savedWidths.shift()));
  }

  // Следующие сценарии продолжают работу в том же окне с обеими панелями.
  for (const { panel, handle } of sides) {
    await expect(panel).toBeVisible();
    await expect(handle).toBeVisible();
  }
  await expect(rail()).toBeVisible();
  expect(await mainWidth()).toBeGreaterThan(original);
  for (const { handle, edge } of sides) {
    const before = await mainWidth();
    const width = Number(await handle.getAttribute("aria-valuenow"));
    const limit = Number(await handle.getAttribute("aria-valuemax"));
    const step = Math.min(16, limit - width);
    expect(step).toBeGreaterThan(0);
    await handle.focus();
    await page.keyboard.press(edge < box.width / 2 ? "ArrowRight" : "ArrowLeft");
    await expect(handle).toHaveAttribute("aria-valuenow", String(width + step));
    await expect.poll(mainWidth).toBeCloseTo(before - step, 0);
  }
});

test("6. «Проверить подключение» — модель вызывает инструменты", async () => {
  await rail().getByRole("button", { name: "Настройки" }).click();
  const settings = page.getByRole("region", { name: "Настройки" });
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "Модель и сервер" }).click();
  await settings.getByRole("button", { name: "Проверить подключение" }).click();
  await expect(settings.getByText("Модель вызывает инструменты")).toBeVisible();
  await expect(settings.getByText(/Окно контекста: 32\s768 токенов/)).toBeVisible();
});

test("6б. «Доступ»: правило сохраняется (PUT /permissions проходит CORS окна)", async () => {
  const settings = page.getByRole("region", { name: "Настройки" });
  await settings.getByRole("button", { name: "Доступ", exact: true }).click();
  await settings.getByRole("textbox", { name: "Новое правило: разрешено" }).fill("fs:docs/**");
  await settings.getByRole("button", { name: "Добавить" }).first().click();
  await expect(settings.getByRole("list", { name: "Разрешено" })).toContainText("fs:docs/**");
  await expect(settings.getByRole("alert")).toHaveCount(0);
});

test("D3.1. Установка локального скила после подтверждения и сохранение переключателя", async () => {
  const source = join(e2e.root, "demo-skill");
  mkdirSync(source);
  writeFileSync(
    join(source, "SKILL.md"),
    "---\nname: demo-skill\ndescription: Local example\n---\nExample",
  );
  const settings = page.getByRole("region", { name: "Настройки" });
  const open = settings.getByRole("button", { name: "Плагины" });
  await open.click();
  const shot = async (name: string) => {
    if (process.env.LUNA_SCREENSHOTS_DIR)
      await page.screenshot({ path: join(process.env.LUNA_SCREENSHOTS_DIR, `${name}.png`) });
  };
  const manual = () => settings.getByRole("button", { name: "Добавить вручную" }).click();
  await manual();
  await expect(settings.getByRole("button", { name: "Подключить сервис" })).toBeEnabled();
  await shot("extensions");
  await expect(settings.getByRole("heading", { name: "Встроенные" })).toHaveCount(0);
  await settings.getByRole("button", { name: "Подключить сервис" }).click();
  await settings.getByRole("button", { name: "Файлы", exact: true }).click();
  await expect(settings.getByLabel("Аргумент 1", { exact: true })).toHaveValue("-y");
  await shot("extensions-args");
  await settings.getByRole("radio", { name: /Все проекты/ }).check();
  await expect(settings.getByText(/При смене проекта пути/)).toBeVisible();
  await shot("extensions-scope");
  await settings.getByRole("button", { name: "Проверить настройки" }).click();
  await expect(settings.locator("pre")).toContainText("server-filesystem");
  await settings.getByRole("button", { name: "Отмена", exact: true }).click();
  await manual();
  await settings.getByRole("button", { name: "Научить Luna новому" }).click();
  await settings.getByRole("button", { name: "С компьютера" }).click();
  await settings.getByLabel("Путь к папке").fill(source);
  await settings.getByRole("button", { name: "Проверить настройки" }).click();
  await expect(settings.locator("pre")).toContainText(source);
  const toggle = settings.getByRole("switch", { name: /demo-skill/ });
  await expect(toggle).toHaveCount(0);
  await settings.getByRole("button", { name: "Установить скил" }).click();
  await expect(toggle).toBeChecked();
  const edit = settings.getByRole("button", { name: /Открыть скил «demo-skill»/ });
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "demo-skill" });
  const instructions = dialog.getByLabel("Инструкции для Luna");
  await expect(instructions).toHaveValue("Example");
  await shot("skill-reader");
  await instructions.fill("Сверяй итоги по кварталам.");
  await dialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(dialog.getByText("Сохранено")).toBeVisible();
  await dialog.getByRole("button", { name: "Закрыть редактор" }).click();
  await edit.click();
  await expect(instructions).toHaveValue("Сверяй итоги по кварталам.");
  await instructions.press("Escape");
  await expect(dialog).toHaveCount(0);
  await settings.getByText("demo-skill", { exact: true }).click();
  await expect(toggle).not.toBeChecked();
  await settings.getByRole("button", { name: "К настройкам" }).click();
  await settings.getByRole("button", { name: "Доступ", exact: true }).click();
  await open.click();
  await settings.getByRole("button", { name: "Установленные", exact: true }).click();
  await expect(toggle).toBeAttached();
  await expect(toggle).not.toBeChecked();
});

test("MCP · сохранение и замена конфигурации без запуска сервера", async () => {
  const settings = page.getByRole("region", { name: "Настройки" });
  const click = async (name: string) => settings.getByRole("button", { name, exact: true }).click();
  const review = async () => click("Проверить настройки");
  await click("Добавить вручную");
  await click("Подключить сервис");
  await click("GitHub");
  await review();
  await expect(settings.locator("pre")).toContainText("GITHUB_MCP_AUTHORIZATION");
  await click("Отмена");
  await click("Добавить вручную");
  await click("Подключить сервис");
  await click("У меня есть команда");
  await settings.getByLabel("Имя сервера").fill("demo-local");
  await settings.getByLabel("Программа", { exact: true }).fill("node");
  await click("Добавить аргумент");
  await settings.getByLabel("Аргумент 1", { exact: true }).fill("--version");
  await review();
  await click("Подключить сервер");
  const toggle = settings.getByRole("switch", { name: /demo-local/ });
  await expect(toggle).toBeChecked();
  await settings.getByText("demo-local", { exact: true }).click();
  await expect(toggle).not.toBeChecked();
  await settings.getByRole("button", { name: /Настроить demo-local/ }).click();
  await click("У меня есть команда");
  await expect(settings.getByLabel("Программа", { exact: true })).toHaveValue("");
  await settings.getByLabel("Программа", { exact: true }).fill("node");
  await click("Добавить аргумент");
  await settings.getByLabel("Аргумент 1", { exact: true }).fill("-v");
  await review();
  await click("Сохранить");
  await expect(toggle).not.toBeChecked();
  await expect(settings.getByText(/Сохранено. Изменения/)).toBeVisible();
  await click("К настройкам");
});

test("5. «Без интернета» — под полем ввода «Офлайн»", async () => {
  const settings = page.getByRole("region", { name: "Настройки" });
  await settings.getByRole("button", { name: "Без интернета" }).click();
  const toggle = settings.getByRole("switch", { name: "Работать без интернета" });
  // щелчок по подписи, как у человека: сам флажок прикрыт нарисованной дорожкой
  await settings.getByText("Работать без интернета").click();
  await expect(toggle).toBeChecked();
  await settings.getByRole("button", { name: "Назад" }).click();
  await expect(settings).toBeHidden();
  // открыта задача «Личного» из сценария 4
  await expect(page.locator(".status-line__offline")).toHaveText("Офлайн");
});

test("D3.1. Просьба к Luna дополняет черновик без отправки", async () => {
  await composer().fill("Мой текст");
  await rail().getByRole("button", { name: "Настройки" }).click();
  const settings = page.getByRole("region", { name: "Настройки" });
  await settings.getByRole("button", { name: "Плагины" }).click();
  await settings.getByRole("button", { name: "Попросить Luna" }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("textbox").fill("Нужен календарь");
  await dialog.getByRole("button", { name: "Подготовить запрос" }).click();
  await expect(dialog.getByRole("textbox")).toHaveValue(/Нужен календарь/);
  await dialog.getByRole("button", { name: "Добавить в чат" }).click();
  await expect(settings).toBeHidden();
  await expect(composer()).toHaveValue(/^Мой текст\s+Помоги подключить/);
  await composer().fill("");
});

test("8. сервер упал — баннер поверх «Мастерской», после перезапуска всё работает", async () => {
  const old = pid as number;
  expect(alive(old)).toBe(true);
  await watchReconnect(page);
  // убить сервер этого запуска: проверка здоровья (раз в 5 с) увидит потерю и перезапустит
  process.kill(old);
  const banner = page.locator(".lost-banner");
  // новый сервер (новый порт — окно перезагрузится с новым CSP), баннер ушёл
  await expect
    .poll(
      () => {
        const next = serverPid(e2e);
        return next !== null && next !== old;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  pid = serverPid(e2e);
  await expect(banner).toBeHidden({ timeout: 30_000 });
  await expect(rail()).toBeVisible({ timeout: 30_000 });
  await expect(railItem("сайт")).toBeVisible();
  // пока шёл перезапуск: баннер поверх «Мастерской», экрана «Luna запускается…» не было
  const seen = await reconnectSeen(page);
  expect(seen.bannerOverWorkshop).toBe(true);
  expect(seen.startupScreen).toBeUndefined();
  expect(alive(pid as number)).toBe(true);
  expect(alive(old)).toBe(false);

  await railItem("сайт").click();
  const d2 = tasks().getByRole("button", { name: /Опубликуй контрольный отчёт/ });
  await d2.click();
  const files = feed().getByRole("button", { name: /^Вложения сообщения, 2 файла/ });
  await expect(files).toHaveAttribute("aria-expanded", "false");
  await files.scrollIntoViewIfNeeded();
  await expect(files.locator("img")).toHaveJSProperty("naturalWidth", 1);
  await files.click();
  await expect(feed()).toContainText("Данные.csv");
  await expect(feed()).toContainText("Снимок.png");
  await page.getByText("Материалы", { exact: true }).click();
  await expect(page.getByRole("button", { name: /Сохранить как.*report\.txt/ })).toBeVisible();
});

test("D3.2. Карточка, остановка исследователя и восстановление истории", async () => {
  const gate = e2e.fake.hold("D32-child");
  try {
    await page.getByRole("button", { name: "Новая задача" }).click();
    await send("D32-start");
    await expect(feed().locator(".agent")).toContainText("researcher");
    const openAgent = feed().getByRole("button", { name: "Открыть чат агента researcher" });
    await openAgent.click();
    const chat = page.getByRole("complementary", { name: "Чат агента researcher" });
    await expect(chat).toContainText("D32-child");
    const note = chat.getByRole("textbox");
    await note.fill("Проверь также документацию");
    await note.press("Enter");
    await expect(chat.getByRole("log")).toContainText("Проверь также документацию");
    if (process.env.LUNA_SCREENSHOTS_DIR)
      await page.screenshot({
        path: join(process.env.LUNA_SCREENSHOTS_DIR, "agent-conversation.png"),
      });
    await expect(note).toHaveValue("");
    await chat.getByRole("button", { name: "Закрыть чат агента" }).click();
    await expect(openAgent).toBeFocused();
    await page.getByRole("tab", { name: "Агенты" }).click();
    const panel = page.getByRole("region", { name: "Активность агентов" });
    await panel.getByRole("button", { name: /Остановить агента researcher/ }).click();
    await expect(panel.locator(".agent")).toHaveAttribute("data-status", "cancelled");
    await expect(feed()).toContainText("Готово: файл записан.");
    await railItem("сайт").click();
    await tasks()
      .getByRole("button", { name: /D32-start/ })
      .click();
    await expect(feed().locator(".agent")).toHaveAttribute("data-status", "cancelled");
    await openAgent.click();
    await expect(chat).toContainText("Проверь также документацию");
    await expect(chat.getByRole("textbox")).toHaveCount(0);
    await chat.getByRole("button", { name: "Закрыть чат агента" }).click();
  } finally {
    gate.open();
  }
});

test("D4. Изоляция от незакоммиченного файла, комментарий и выборочный коммит", async () => {
  const root = join(e2e.home, "Пример Git");
  mkdirSync(root);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...Object.fromEntries(Object.entries(e2e.env).filter(([k]) => !/^GIT_/i.test(k))),
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Fixture");
  const file = "sample.txt";
  writeFileSync(join(root, file), "base\n");
  git(root, "add", file);
  git(root, "commit", "-m", "baseline");
  writeFileSync(join(root, file), "unsaved\n");
  await addFolder(root, "Пример Git");
  await page.getByRole("button", { name: "Изолированная задача", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Создать", exact: true }).click();
  const slot = page.locator("[data-workdir][data-session]");
  await expect(slot).toHaveAttribute("data-workdir", /worktrees/);
  await expect(taskRow(0)).toHaveAttribute("data-isolated", "true");
  const dir = await slot.getAttribute("data-workdir");
  if (!dir) throw new Error("Missing worktree");
  expect(readFileSync(join(dir, file), "utf8").trim()).toBe("base");
  writeFileSync(join(dir, file), "changed\n");
  writeFileSync(join(dir, "later.txt"), "later\n");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Поиск команд" }).fill("Изменения");
  await page.keyboard.press("Enter");
  const review = page.getByRole("region", { name: "Ревью изменений" });
  await review.locator("summary").filter({ hasText: file }).click();
  await review.getByRole("button", { name: "Комментировать sample.txt:1", exact: true }).click();
  await review.getByLabel("Комментарий", { exact: true }).fill("D4-comment");
  if (process.env.LUNA_SCREENSHOTS_DIR)
    await page.screenshot({ path: join(process.env.LUNA_SCREENSHOTS_DIR, "d4-review.png") });
  await review.getByRole("button", { name: "Отправить агенту" }).click();
  await expect(feed()).toContainText("D4-comment");
  await expect(feed()).toContainText("Ответ Luna");
  const selected = review.getByLabel("Включить в коммит sample.txt");
  await expect(selected).toBeEnabled();
  await selected.check();
  await review.getByLabel("Включить в коммит later.txt").uncheck();
  await review.getByRole("button", { name: "Коммит (1)" }).click();
  await review.getByLabel("Сообщение коммита").fill("D4 sample");
  await review.getByRole("button", { name: "Подтвердить коммит" }).click();
  await expect(review).toContainText("Коммит создан");
  const mode = (name: string) => review.getByRole("button", { name, exact: true }).click();
  const files = review.locator("summary");
  const shot = async (name: string) => {
    if (process.env.LUNA_SCREENSHOTS_DIR)
      await page.screenshot({ path: join(process.env.LUNA_SCREENSHOTS_DIR, `${name}.png`) });
  };
  await expect(files).toHaveCount(1);
  await mode("За всю задачу");
  await expect(files).toHaveCount(2);
  await expect(review.getByRole("checkbox")).toHaveCount(0);
  await files.filter({ hasText: file }).click();
  await expect(review).toContainText("+changed");
  await shot("task");
  await mode("История");
  await expect(review.getByRole("button", { name: /baseline/ })).toBeVisible();
  await shot("history");
  await review.getByRole("button", { name: /D4 sample/ }).click();
  await expect(files).toHaveCount(1);
  await files.filter({ hasText: file }).click();
  await expect(review).toContainText("+changed");
  await expect(review).not.toContainText("later.txt");
  await shot("commit");
  await mode("К истории");
  await mode("Текущие");
  await expect(review.getByLabel("Включить в коммит later.txt")).toBeEnabled();
  expect(git(dir, "log", "-1", "--format=%s")).toBe("D4 sample");
  expect(git(dir, "status", "--porcelain")).toBe("?? later.txt");
  expect(git(root, "log", "-1", "--format=%s")).toBe("baseline");
  expect(readFileSync(join(root, file), "utf8")).toBe("unsaved\n");
  await railItem("Пример Git").click();
  await taskRow(0).click();
  await expect(slot).toHaveAttribute("data-workdir", dir);
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win?.isMaximized()) win.unmaximize();
    win?.setContentSize(800, 620);
  });
  await expect(page.locator(".workshop")).toHaveAttribute("data-compact", "true");
  await page.getByRole("button", { name: "О задаче", exact: true }).click();
  await page.getByRole("tab", { name: "Изменения" }).click();
  await expect(review).toContainText("later.txt");
  await mode("История");
  await expect(review.getByRole("button", { name: /baseline/ })).toBeVisible();
  await shot("history-drawer");
  await mode("Текущие");
  await expect(review).toContainText("later.txt");
  if (process.env.LUNA_SCREENSHOTS_DIR)
    await page.screenshot({ path: join(process.env.LUNA_SCREENSHOTS_DIR, "d4-drawer.png") });
  await page.keyboard.press("Escape");
  await expect(review).toBeHidden();
});

test("Строка чата — наведение, клавиатура, переименование и удаление с сохранением файлов", async () => {
  const root = join(e2e.home, "Аналитика");
  mkdirSync(root);
  const file = join(root, "sample.txt");
  writeFileSync(file, "sample");
  await addFolder(root, "Аналитика");
  const rows = tasks().getByRole("listitem");
  const row = rows.first();
  const actions = row.locator(".task-actions");
  const edit = row.getByRole("button", { name: "Переименовать" });
  const remove = row.getByRole("button", { name: "Удалить чат" });
  const dialog = page.getByRole("alertdialog");
  const shot = async (name: string) => {
    if (process.env.LUNA_SCREENSHOTS_DIR)
      await tasks().screenshot({
        path: join(process.env.LUNA_SCREENSHOTS_DIR, `task-${name}.png`),
      });
  };
  const create = page.getByRole("button", { name: "Новая задача" });
  const expectReply = async (title: string) => {
    await expect(feed()).toContainText(`Ответ Luna: ${title}`);
    await expect(taskRow(0)).toHaveClass(/task--idle/);
    await expect(taskRow(0)).toContainText(title);
  };
  await create.click();
  await send("План на неделю");
  await expectReply("План на неделю");

  // В Windows ввод успевал целиком пройти до ответа POST /sessions.
  // Удерживаем именно этот запрос, независимо от скорости машины.
  const previous = await taskRow(0).getAttribute("data-task");
  const release = Promise.withResolvers<void>();
  const sessions = "**/sessions";
  let held = false;
  await page.route(sessions, async (route) => {
    if (route.request().method() === "POST") {
      held = true;
      await release.promise;
    }
    await route.continue();
  });
  const submit = page.getByRole("button", { name: "Отправить", exact: true });
  try {
    await composer().fill("Черновик плана");
    await create.click();
    await expect.poll(() => held).toBe(true);
    await expect(composer()).toBeFocused();
    await expect(composer()).toHaveValue("");
    await composer().fill("Отчёт");
    await expect(submit).toBeDisabled();
    await composer().press("Enter");
    await expect(composer()).toHaveValue("Отчёт");
  } finally {
    release.resolve();
  }
  await expect(submit).toBeEnabled();
  await page.unroute(sessions);
  await expect(composer()).toBeFocused();
  await expect(composer()).toHaveValue("Отчёт");
  await page.keyboard.press("Enter");
  await expectReply("Отчёт");
  expect(await taskRow(0).getAttribute("data-task")).not.toBe(previous);
  await taskRow(1).click();
  await expect(composer()).toHaveValue("Черновик плана");
  await expect(feed()).toContainText("Ответ Luna: План на неделю");
  await expect(feed()).not.toContainText("Отчёт");
  await taskRow(0).click();
  await expect(composer()).toHaveValue("");
  await expect(rows).toHaveCount(2);
  await create.hover();
  await create.focus();
  await expect(actions).toHaveCSS("opacity", "0");
  const before = await rows.last().boundingBox();
  await row.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  await expect(row.locator(".task__label")).toHaveCSS("transform", "none");
  await expect(rows.last().locator(".task-actions")).toHaveCSS("opacity", "0");
  expect(await rows.last().boundingBox()).toEqual(before);
  await shot("short");

  await create.hover();
  await taskRow(0).focus();
  await expect(actions).toHaveCSS("opacity", "1");
  await page.keyboard.press("Tab");
  await expect(edit).toBeFocused();
  await expect(actions).toHaveCSS("opacity", "1");
  await shot("keyboard");
  await page.keyboard.press("Enter");
  const title = "Статистика обращений за квартал и сравнение с прошлым годом";
  await dialog.getByRole("textbox").fill(title);
  await dialog.getByRole("textbox").press("Enter");
  await expect(taskRow(0)).toContainText(title);
  await expect(edit).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(remove).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: "Отмена" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(remove).toBeFocused();
  await expect(rows).toHaveCount(2);

  const label = row.locator(".task__label");
  const theme = await page.locator("html").getAttribute("data-theme");
  const switchTheme = async (value: string | null) =>
    page.evaluate(
      value === null
        ? "delete document.documentElement.dataset.theme"
        : `document.documentElement.dataset.theme = ${JSON.stringify(value)}`,
    );
  await create.focus();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await switchTheme("light");
  await expect(actions).toHaveCSS("opacity", "0");
  await shot("rest");
  await row.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  await shot("hover");
  await expect(label).toHaveCSS("transform", /matrix\(1, 0, 0, 1, -/);
  if (process.env.LUNA_SCREENSHOTS_DIR) {
    await page.evaluate(
      'Promise.all([...document.querySelector(".task__name").getAnimations({ subtree: true })].map(a => a.finished))',
    );
    await shot("end");
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(label).toHaveCSS("transform", "none");
  await switchTheme("dark");
  await remove.hover();
  await shot("dark");
  await switchTheme("light");
  await create.hover();
  const cdp = await app.context().newCDPSession(page);
  try {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await expect(actions).toHaveCSS("opacity", "1");
    for (const button of [edit, remove]) {
      await expect(button).toHaveCSS("width", "44px");
      await expect(button).toHaveCSS("height", "44px");
    }
    await shot("touch");
  } finally {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await cdp.detach();
  }
  await switchTheme(theme);
  await page.emulateMedia({ reducedMotion: null });

  await row.hover();
  await remove.click();
  await expect(dialog).toContainText(title);
  await dialog.getByRole("button", { name: "Удалить", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(taskRow(0)).toContainText("План на неделю");
  expect(readFileSync(file, "utf8")).toBe("sample");
});

test("7. выход — процессов luna от этого запуска не осталось", async ({}, testInfo) => {
  const appPid = app.process().pid;
  expect(pid).not.toBeNull();
  expect(alive(pid as number)).toBe(true);
  // трасса окна пишется до закрытия (после него контекста нет); сохраняем её всегда и
  // удаляем ниже, если сценарий прошёл — падение в проверках после выхода её сохранит
  const trace = testInfo.outputPath("electron-trace.zip");
  await app
    .context()
    .tracing.stop({ path: trace })
    .catch(() => {});
  closed = true;
  await app.close();
  await expect.poll(() => alive(pid as number), { timeout: 15_000 }).toBe(false);
  pid = null;
  if (appPid !== undefined) expect(alive(appPid)).toBe(false);
  // сервер убрал за собой server.json
  expect(serverPid(e2e)).toBeNull();
  if (!failed) rmSync(trace, { force: true });
});

test("Чистый профиль: колесо, каталог моделей и все три шага", async () => {
  const env = await makeEnv({ configured: false });
  const { app: fresh, page: win } = await launchApp(env);
  try {
    const saveShot = async (name: string) => {
      if (process.env.LUNA_SCREENSHOTS_DIR)
        await win.screenshot({ path: join(process.env.LUNA_SCREENSHOTS_DIR, `${name}.png`) });
    };
    await win.getByLabel("Провайдер").selectOption({ label: "+ Свой сервер…" });
    await fresh.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((w) => w.isVisible())
        ?.setContentSize(760, 540),
    );
    const viewport = win.locator(".wizard__viewport");
    await viewport.evaluate((el) => {
      (el as unknown as { scrollTop: number }).scrollTop = 0;
    });
    await saveShot("first-start");
    await win.mouse.move(75, 280);
    await win.mouse.wheel(0, 600);
    await expect
      .poll(() => viewport.evaluate((el) => (el as unknown as { scrollTop: number }).scrollTop))
      .toBeGreaterThan(0);
    await win.mouse.wheel(0, -950);
    await expect
      .poll(() => viewport.evaluate((el) => (el as unknown as { scrollTop: number }).scrollTop))
      .toBe(0);
    await win.getByLabel("Название", { exact: true }).fill("office");
    await win.getByLabel("Адрес", { exact: true }).fill(env.fake.baseUrl);
    await win.getByLabel("Ключ API").fill("test-only");
    await win.getByLabel("Доступные модели").selectOption("fake-model");
    await expect(win.getByLabel("Модель", { exact: true })).toHaveValue("fake-model");
    await win.getByLabel("Модель", { exact: true }).scrollIntoViewIfNeeded();
    await saveShot("first-model");
    await win.getByRole("button", { name: "Сохранить и продолжить" }).click();
    await expect(win.getByText("Шаг 2 из 3")).toBeVisible();
    await saveShot("first-network");
    await win.getByRole("button", { name: "Да, без интернета" }).click();
    await expect(win.getByText("Шаг 3 из 3")).toBeVisible();
    await saveShot("first-folder");
    await win.getByText("Начать в Личном").click();
    const guide = win.getByRole("heading", { name: "Быстрый старт" });
    await expect(guide).toBeVisible();
    await expect(win.getByRole("button", { name: "Закрыть памятку" })).toBeInViewport({ ratio: 1 });
    await saveShot("first-guide");
    await win.getByRole("button", { name: "Перейти к работе" }).click();
    await expect(guide).toHaveCount(0);
    await expect(viewport).toHaveCount(0);
  } finally {
    await fresh.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
