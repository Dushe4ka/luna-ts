import { type ElectronApplication, expect, test } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import { cleanup, launchApp, makeEnv, stubFolderDialog } from "./fixtures.ts";

async function report(app: ElectronApplication) {
  // Отдельное окно без preload. Печатаем две страницы с текстовым слоем, не интерфейс Luna.
  const encoded = await app.evaluate(async ({ BrowserWindow }) => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, nodeIntegration: false, javascript: false },
    });
    try {
      const html = `<!doctype html><meta charset="utf-8">
        <style>@page {size: A4; margin: 24mm} body {font: 16pt sans-serif} section {break-before: page}</style>
        <h1>November</h1><p>Sales report</p>
        <section><h1>December</h1><p>Booking forecast</p></section>`;
      await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      const pdf = await win.webContents.printToPDF({ pageSize: "A4", preferCSSPageSize: true });
      return pdf.toString("base64");
    } finally {
      win.destroy();
    }
  });
  return Buffer.from(encoded, "base64");
}

const officeType = "application/vnd.openxmlformats-officedocument.";
const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const pkg = "http://schemas.openxmlformats.org/package/2006";

function relationships(type: string, ...paths: string[]) {
  const entries = paths.map(
    (path, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/${type}" Target="${path}"/>`,
  );
  return `<Relationships xmlns="${pkg}/relationships">${entries.join("")}</Relationships>`;
}

function office(main: string, type: string, parts: Record<string, string>) {
  const entries = {
    "[Content_Types].xml": `<Types xmlns="${pkg}/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/${main}" ContentType="${officeType}${type}.main+xml"/>
    </Types>`,
    "_rels/.rels": relationships("officeDocument", main),
    ...parts,
  };
  return Buffer.from(
    zipSync(Object.fromEntries(Object.entries(entries).map(([path, xml]) => [path, strToU8(xml)]))),
  );
}

function docx() {
  return office("word/document.xml", "wordprocessingml.document", {
    "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>План поездок</w:t></w:r></w:p>
        <w:p><w:r><w:t>Подтвердить бронирование до пятницы.</w:t></w:r></w:p>
        <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Карелия</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
      </w:body></w:document>`,
  });
}

function xlsx() {
  const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  function sheet(...cities: string[]) {
    const rows = cities.map(
      (city, i) =>
        `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${city}</t></is></c></row>`,
    );
    return `<worksheet xmlns="${ns}"><sheetData>${rows.join("")}</sheetData></worksheet>`;
  }
  return office("xl/workbook.xml", "spreadsheetml.sheet", {
    "xl/workbook.xml": `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets>
      <sheet name="План" sheetId="1" r:id="rId1"/><sheet name="Факт" sheetId="2" r:id="rId2"/>
      </sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relationships(
      "worksheet",
      "worksheets/sheet1.xml",
      "worksheets/sheet2.xml",
    ),
    "xl/worksheets/sheet1.xml": sheet("Тула"),
    "xl/worksheets/sheet2.xml": sheet("Мурманск", "Псков"),
  });
}

function pptx() {
  const ns = "http://schemas.openxmlformats.org/presentationml/2006/main";
  function slide(title: string) {
    return `<p:sld xmlns:p="${ns}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody>
      </p:sp></p:spTree></p:cSld></p:sld>`;
  }
  return office("ppt/presentation.xml", "presentationml.presentation", {
    "ppt/presentation.xml": `<p:presentation xmlns:p="${ns}" xmlns:r="${rel}"><p:sldIdLst>
      <p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/>
      </p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": relationships(
      "slide",
      "slides/slide1.xml",
      "slides/slide2.xml",
    ),
    "ppt/slides/slide1.xml": slide("Маршруты ноября"),
    "ppt/slides/slide2.xml": slide("Прогноз на декабрь"),
  });
}

test("Локальные файлы на холсте, поиск и возврат на вкладки без обращения к модели", async ({}, info) => {
  const env = await makeEnv();
  const { app, page } = await launchApp(env);
  try {
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(env.appData);
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error("Окно Luna не найдено");
      if (win.isMaximized()) win.unmaximize();
      win.setContentSize(1360, 840);
    });
    await stubFolderDialog(app, env.site);
    await page
      .getByRole("navigation", { name: "Проекты" })
      .getByRole("button", { name: "Открыть папку" })
      .click();
    await page.getByRole("button", { name: "Новая задача", exact: true }).click();

    const panel = page.locator(".canvas-panel");
    const tabs = panel.getByRole("navigation", { name: "Документы на холсте" });
    const tab = (name: string) => tabs.getByRole("button", { name, exact: true });
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    async function open(name: string, mimeType: string, buffer: Buffer) {
      await page.getByLabel("Файл для просмотра").setInputFiles({ name, mimeType, buffer });
      await expect(tab(name)).toHaveAttribute("aria-pressed", "true");
    }
    async function revisit(name: string) {
      await tab(name).click();
      await expect(tab(name)).toHaveAttribute("aria-pressed", "true");
    }

    const pdfText = panel.locator(".pdf-text");
    const scroll = panel.locator(".pdf-scroll");
    await test.step("PDF с локальным worker, вторая страница и увеличение", async () => {
      await open("Итог.pdf", "application/pdf", await report(app));
      await expect(pdfText).toContainText("November");
      await expect(panel.locator(".pdf-sheet canvas")).toBeVisible();
      await expect
        .poll(() => page.workers().map((worker) => worker.url()))
        .toContainEqual(expect.stringMatching(/^app:\/\/bundle\/assets\/pdf\.worker[^/]*\.js$/));
      await button("Следующая страница").click();
      await expect(pdfText).toContainText("December");
      await expect(button("Следующая страница")).toBeDisabled();
      await button("Увеличить").click();
      await expect(panel.getByTitle("По ширине")).toHaveText("125%");
      await expect(pdfText).toContainText("December");
      // При 125% ширина листа гарантированно больше области просмотра.
      await scroll.evaluate((node) => {
        const area = node as unknown as { scrollLeft: number };
        area.scrollLeft = 32;
      });
      await expect(scroll).toHaveJSProperty("scrollLeft", 32);
    });

    await test.step("Заголовок, абзац и таблица DOCX", async () => {
      await open("План.docx", `${officeType}wordprocessingml.document`, docx());
      await expect(panel.getByRole("heading", { name: "План поездок" })).toBeVisible();
      await page.mouse.move(0, 0);
      await page.screenshot({
        scale: "css",
        animations: "disabled",
        path: info.outputPath("split.png"),
      });
      await expect(panel.getByText("Подтвердить бронирование до пятницы.")).toBeVisible();
      await expect(panel.getByRole("cell", { name: "Карелия" })).toBeVisible();
    });

    const sheet = panel.getByLabel("Лист", { exact: true });
    const search = panel.getByLabel("Поиск в таблице");
    await test.step("Переключение листа и поиск в XLSX", async () => {
      await open("Сводка.xlsx", `${officeType}spreadsheetml.sheet`, xlsx());
      await expect(panel.getByRole("cell", { name: "Тула" })).toBeVisible();
      await sheet.selectOption({ label: "Факт" });
      await expect(panel.getByRole("cell", { name: "Псков" })).toBeVisible();
      await search.fill("мурм");
      await expect(panel.getByText("1 из 2 строк")).toBeVisible();
      await expect(panel.getByRole("cell", { name: "Мурманск" })).toBeVisible();
      await expect(panel.getByRole("cell", { name: "Псков" })).toHaveCount(0);
      await button("Выбрать строку 1 для чата").click();
      const quote = page.getByRole("alertdialog");
      await expect(quote).toContainText("Факт, строка 1");
      await expect(quote).toContainText("Мурманск");
      await quote.getByRole("button", { name: "Отмена" }).click();
      await expect(quote).toHaveCount(0);
    });

    await test.step("Слайды PPTX", async () => {
      await open("Обзор.pptx", `${officeType}presentationml.presentation`, pptx());
      await expect(panel.getByRole("heading", { name: "Маршруты ноября" })).toBeVisible();
      await button("Следующий слайд").click();
      await expect(panel.getByRole("heading", { name: "Прогноз на декабрь" })).toBeVisible();
      await expect(button("Следующий слайд")).toBeDisabled();
    });

    const filter = panel.getByLabel("Фильтр строк");
    await test.step("Разделитель, числовая сортировка и фильтр CSV", async () => {
      await open(
        "Заказы.csv",
        "text/csv",
        Buffer.from("\uFEFFГород;Заказы\r\nТула;11\r\nОрёл;2\r\nОмск;15"),
      );
      await button("Заказы").click();
      await expect(panel.locator("tbody tr").first()).toContainText("Орёл");
      await filter.fill("орЁл");
      await expect(panel.getByText("Строки · 1 из 3")).toBeVisible();
      await expect(panel.getByRole("cell", { name: "Орёл" })).toBeVisible();
    });

    const logSearch = panel.getByLabel("Поиск по строкам");
    await test.step("Конец журнала, ошибки и поиск без совпадений", async () => {
      await open(
        "Импорт.log",
        "text/plain",
        Buffer.from(`INFO начало\n${"INFO обработка\n".repeat(100)}ERROR таймаут\nINFO готово`),
      );
      await expect(panel.getByText("INFO начало")).toBeVisible();
      await button("В конец").click();
      await expect(panel.getByText("INFO готово")).toBeVisible();
      await button("Ошибки").click();
      await expect(panel.getByText("Строки · 1 из 103")).toBeVisible();
      await logSearch.fill("нет такой строки");
      await expect(panel.getByText("Нет совпадений")).toBeVisible();
      await logSearch.fill("таймаут");
      await expect(panel.locator("mark")).toHaveText("таймаут");
    });

    await test.step("Вкладки сохраняют своё состояние", async () => {
      await expect(tabs.locator("button[aria-pressed]")).toHaveCount(6);
      await revisit("Итог.pdf");
      await expect(panel.getByLabel("Номер страницы")).toHaveValue("2");
      await expect(panel.getByTitle("По ширине")).toHaveText("125%");
      await expect(pdfText).toContainText("December");
      await expect(scroll).toHaveJSProperty("scrollLeft", 32);
      await revisit("Обзор.pptx");
      await expect(panel.getByRole("heading", { name: "Прогноз на декабрь" })).toBeVisible();
      await revisit("Сводка.xlsx");
      await expect(sheet).toHaveValue("1");
      await expect(search).toHaveValue("мурм");
      await expect(panel.getByText("1 из 2 строк")).toBeVisible();
      await revisit("Заказы.csv");
      await expect(filter).toHaveValue("орЁл");
      await expect(panel.getByText("Строки · 1 из 3")).toBeVisible();
      await expect(panel.getByRole("columnheader", { name: "Заказы" })).toHaveAttribute(
        "aria-sort",
        "ascending",
      );
      await revisit("Импорт.log");
      await expect(logSearch).toHaveValue("таймаут");
      await expect(button("Ошибки")).toHaveAttribute("aria-pressed", "true");
      await expect(panel.locator("mark")).toHaveText("таймаут");
      const theme = page.getByRole("switch", { name: "Тёмная тема" });
      // macOS ограничивает размер окна рабочей областью экрана. В узком окне
      // холст сворачивает панель проектов вместе с переключателем темы.
      const openTasks = page.getByRole("button", { name: "Открыть панель задач" });
      const collapsed = await openTasks.isVisible();
      if (collapsed) await openTasks.click();
      if ((await theme.getAttribute("aria-checked")) !== "true") await theme.click();
      await expect(theme).toBeChecked();
      if (collapsed) await page.getByRole("button", { name: "Свернуть панель задач" }).click();
      await button("Фокус").click();
      await expect(panel).toHaveAttribute("data-focus", "true");
      await revisit("План.docx");
      await expect(panel.getByRole("heading", { name: "План поездок" })).toBeVisible();
      await page.evaluate("document.fonts.ready.then(() => 0)");
      await page.mouse.move(0, 0);
      await page.screenshot({
        scale: "css",
        animations: "disabled",
        path: info.outputPath("canvas-files.png"),
      });
      await tab("Закрыть вкладку «План.docx»").click();
      await expect(tab("План.docx")).toHaveCount(0);
      await expect(tab("Сводка.xlsx")).toHaveAttribute("aria-pressed", "true");
      expect(env.fake.maxInFlight()).toBe(0);
    });
  } finally {
    await app.close().catch(() => {});
    await env.fake.close();
    cleanup(env);
  }
});
