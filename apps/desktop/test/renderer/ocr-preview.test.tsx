/** @jsxImportSource react */
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { Material, OcrResult, OcrSource } from "@luna/protocol";
import type { SendTurnOptions, SubmissionResult } from "@luna/react";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { CanvasContext, type CanvasContextValue } from "../../src/renderer/src/canvas/context.ts";
import { CanvasSession } from "../../src/renderer/src/canvas/session.ts";
import { Composer } from "../../src/renderer/src/components/Composer.tsx";
import { FilePanel } from "../../src/renderer/src/preview/FilePanel.tsx";
import { ocrDraft } from "../../src/renderer/src/preview/ocr-draft.ts";
import * as pages from "../../src/renderer/src/preview/ocr-page.ts";
import * as loader from "../../src/renderer/src/preview/pdf/loadPdf.ts";
import { fileTab, type PreviewSource } from "../../src/renderer/src/preview/sources.ts";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();
const restore: Array<() => void> = [];
afterEach(() => {
  for (const undo of restore.splice(0)) undo();
});

function result(page: number): OcrResult {
  return { id: `id-${page}`, page, text: `Готово ${page}`, lowConfidence: page === 2 };
}

function preview(
  source: PreviewSource = { kind: "project", path: "docs/scan.pdf" },
  status = { enabled: true, pack: "ready" },
  total = 3,
) {
  const session = new CanvasSession("chat");
  const draft = ocrDraft(session.readings);
  const readText = mock(async (n: number) => ({ items: [{ str: n === 1 ? "Документ" : "  " }] }));
  const stop = mock();
  const stream = mock(
    (n: number) =>
      new ReadableStream({
        async start(controller) {
          const chunk = await readText(n);
          if (controller.desiredSize === 0) return;
          controller.enqueue(chunk);
          if (n !== 1 || !chunk.items.length) controller.close();
        },
        cancel: stop,
      }),
  );
  const pdf = {
    doc: {
      numPages: total,
      getPage: async (n: number) => ({ streamTextContent: () => stream(n) }),
    },
  } as unknown as loader.LoadedPdf;
  const load = spyOn(loader, "loadPdf").mockResolvedValue(pdf);
  const raster = spyOn(pages, "raster").mockResolvedValue(new Blob(["png"]));
  restore.push(
    () => load.mockRestore(),
    () => raster.mockRestore(),
  );
  const client = {
    ocrStatus: mock(async () => status),
    ocrPages: mock(async (): Promise<OcrResult[]> => []),
    recognizeOcrPage: mock(async (...args: Parameters<LunaClient["recognizeOcrPage"]>) =>
      result(args[2]),
    ),
    clearOcr: mock(async () => {}),
  };
  const bridge = {
    readProjectPreview: async () => new Uint8Array([97, 98, 99]),
  } as unknown as LunaBridge;
  const tab = fileTab(source);
  const panel = (busy: boolean) => (
    <FilePanel
      client={client as unknown as LunaClient}
      session={session}
      tab={tab}
      busy={busy}
      bridge={bridge}
    />
  );
  const ui = render(panel(false));
  const open = async () =>
    fireEvent.click(await ui.findByRole("button", { name: "Распознать текст" }));
  const click = (name: string) => fireEvent.click(ui.getByRole("button", { name }));
  const input = async () =>
    (await ui.findByRole("textbox", { name: "Страницы" })) as HTMLInputElement;
  return {
    session,
    ui,
    client,
    panel,
    stop,
    stream,
    load,
    pdf,
    raster,
    readText,
    draft,
    open,
    click,
    input,
  };
}

test("D6 регистрирует готовый PDF и освобождает его при закрытии", async () => {
  const { ui, load, pdf } = preview();
  await ui.findByLabelText("Номер страницы");
  const key = load.mock.calls[0]?.[0];
  if (!key) throw Error("Нет ключа PDF");
  expect(pages.openedPdfs.get(key)).toBe(pdf);
  ui.unmount();
  expect(pages.openedPdfs.has(key)).toBe(false);
});

for (const status of [
  { enabled: true, pack: "missing" },
  { enabled: false, pack: "ready" },
  { enabled: true, pack: "invalid_pack" },
]) {
  test(`packAbsent · нет действий и обхода страниц ${JSON.stringify(status)}`, async () => {
    const { ui, client, readText } = preview(undefined, status);
    await ui.findByLabelText("Номер страницы");
    await waitFor(() => expect(client.ocrStatus).toHaveBeenCalled());
    expect(ui.queryByText("Распознать текст")).toBeNull();
    expect(client.ocrPages).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
  });
}

test("selectPages · смешанный PDF, только выбранные страницы, пропуск и очистка черновика", async () => {
  const { ui, client, load, raster, readText, draft, open, click, input } = preview();
  await ui.findByLabelText("Номер страницы");
  expect(readText).not.toHaveBeenCalled();
  expect(client.ocrPages).not.toHaveBeenCalled();
  await open();
  const field = await input();
  await waitFor(() => expect(field.value).toBe("2, 3"));
  expect(client.ocrPages).toHaveBeenCalledWith("chat", {
    origin: { kind: "project", path: "docs/scan.pdf" },
    revision: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  });
  expect(client.recognizeOcrPage).not.toHaveBeenCalled();
  expect(raster).not.toHaveBeenCalled();
  client.recognizeOcrPage
    .mockResolvedValueOnce(result(2))
    .mockResolvedValueOnce({ ...result(3), text: " " });
  click("Распознать");
  await ui.findByText(/Сверьте/);
  expect(ui.getByText(/Пропущено.*3/)).toBeTruthy();
  expect(client.recognizeOcrPage.mock.calls.map((args) => args[2])).toEqual([2, 3]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(draft.snapshot()).toBeNull();
  click("Использовать в сообщении");
  expect(draft.snapshot()?.ids).toEqual(["id-2"]);
  expect(draft.snapshot()?.label).toContain("scan.pdf");
  click("Очистить результаты");
  click("Подтвердить очистку");
  await waitFor(() => expect(draft.snapshot()).toBeNull());
  expect(client.clearOcr).toHaveBeenCalledTimes(1);
});

test("reuseLocalResult · ручной диапазон, лимит, готовые страницы не растеризуются", async () => {
  const { ui, client, readText, raster, open, input, click, draft } = preview(
    undefined,
    undefined,
    50,
  );
  client.ocrPages.mockResolvedValue([result(1)]);
  await open();
  const field = await input();
  await waitFor(() => expect(field.value.split(",")).toHaveLength(20));
  expect(readText).toHaveBeenCalledTimes(21);
  for (const value of ["0", "1-21", "3-2", "51", "1,", "1-9999999999"]) {
    fireEvent.input(field, { target: { value } });
    expect(ui.getByRole("alert")).toBeTruthy();
    expect(ui.queryByText("Распознать")?.hasAttribute("disabled") ?? true).toBe(true);
  }
  fireEvent.input(field, { target: { value: "1-2, 2" } });
  click("Распознать");
  await ui.findByText(/Сверьте/);
  expect(raster).toHaveBeenCalledTimes(1);
  expect(client.recognizeOcrPage.mock.calls.map((a) => a[2])).toEqual([2]);
  click("Использовать в сообщении");
  expect(draft.snapshot()?.ids).toEqual(["id-1", "id-2"]);
});

test("Отмена и закрытие прерывают текущую страницу, поздний ответ не запускает следующую", async () => {
  const { client, ui, open, click, input } = preview();
  const pending = Promise.withResolvers<OcrResult>();
  client.recognizeOcrPage.mockReturnValue(pending.promise);
  await open();
  await waitFor(async () => expect((await input()).value).toBe("2, 3"));
  click("Распознать");
  await waitFor(() => expect(client.recognizeOcrPage).toHaveBeenCalledTimes(1));
  expect(ui.getByText(/1 из 2/)).toBeTruthy();
  click("Отмена");
  expect(client.recognizeOcrPage.mock.calls[0]?.[4]?.aborted).toBe(true);
  click("Распознать");
  await waitFor(() => expect(client.recognizeOcrPage).toHaveBeenCalledTimes(2));
  ui.unmount();
  expect(client.recognizeOcrPage.mock.calls[1]?.[4]?.aborted).toBe(true);
  await act(async () => pending.resolve(result(2)));
  expect(client.recognizeOcrPage).toHaveBeenCalledTimes(2);
});

test("Изображение · локальный File требует bind именно этой копии и не открывает PDF", async () => {
  const file = new File(["abc"], "scan.png");
  const { session, client, load, open, ui, click, draft } = preview({ kind: "local", file });
  session.readings.bind(new File(["xyz"], file.name), "other");
  await open();
  await ui.findByText(/Прикрепите файл/);
  expect(client.ocrPages).not.toHaveBeenCalled();
  expect(ui.queryByText("Распознать")).toBeNull();
  act(() => session.readings.bind(file, "attached"));
  await ui.findByText("Распознать");
  click("Распознать");
  await ui.findByText("Использовать в сообщении");
  expect(client.recognizeOcrPage.mock.calls[0]?.[1].origin).toEqual({
    kind: "material",
    id: "attached",
  });
  expect(client.recognizeOcrPage.mock.calls[0]?.[2]).toBe(1);
  expect(load).not.toHaveBeenCalled();
  click("Использовать в сообщении");
  expect(draft.snapshot()?.ids).toEqual(["id-1"]);
});

test("Прерываем чтение PDF при первом тексте и при переходе на ручной выбор", async () => {
  const { ui, readText, open, click, stop, input, stream } = preview();
  const pending = Promise.withResolvers<{ items: { str: string }[] }>();
  readText.mockImplementation(async (n) =>
    n === 1 ? { items: [{ str: "Достаточно" }] } : pending.promise,
  );
  await open();
  await ui.findByText(/Проверяю текст · 2/);
  expect(stop).toHaveBeenCalledTimes(1);
  click("Отмена");
  expect(stop).toHaveBeenCalledTimes(2);
  const field = await input();
  fireEvent.input(field, { target: { value: "1" } });
  await act(async () => pending.resolve({ items: [] }));
  expect(stream).toHaveBeenCalledTimes(2);
  expect(field.value).toBe("1");
});

test("Повторный рендер чата не сбрасывает ручной выбор и не запрашивает результат дважды", async () => {
  const file = new File(["abc"], "scan.pdf");
  const { ui, client, session, panel, input, open } = preview({ kind: "local", file });
  session.readings.bind(file, "bound");
  await open();
  const field = await input();
  await waitFor(() => expect(field.value).toBe("2, 3"));
  fireEvent.input(field, { target: { value: "1" } });
  await act(async () => {
    ui.rerender(panel(true));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(client.ocrPages).toHaveBeenCalledTimes(1);
  expect(field.value).toBe("1");
});

test("Готовый текст ручной страницы можно выбрать повторно без OCR", async () => {
  const { ui, client, click, open, draft, raster } = preview();
  client.ocrPages.mockResolvedValue([result(1)]);
  await open();
  await ui.findByText("Выбрать готовые");
  click("Выбрать готовые");
  click("Использовать в сообщении");
  expect(draft.snapshot()?.ids).toEqual(["id-1"]);
  expect(raster).not.toHaveBeenCalled();
});

test("Отмена растра освобождает холст и объекты страницы PDF, документ остаётся открыт", async () => {
  const controller = new AbortController();
  const paint = Promise.withResolvers<void>();
  const cancel = mock(() => paint.reject(new Error("Отмена")));
  const cleanup = mock();
  const renderPage = mock(() => ({ promise: paint.promise, cancel }));
  const sheet = {
    getViewport: ({ scale }: { scale: number }) => ({ width: 12000 * scale, height: 2500 * scale }),
    render: renderPage,
    cleanup,
  };
  const pdf = { doc: { getPage: async () => sheet } } as unknown as loader.LoadedPdf;
  let canvas: HTMLCanvasElement | undefined;
  const prototype: { getContext(type: "2d"): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  const context = spyOn(prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    canvas = this;
    return {} as CanvasRenderingContext2D;
  });
  restore.push(() => context.mockRestore());
  const raster = pages.raster(new Blob(), pdf, 2, controller.signal);
  await waitFor(() => expect(renderPage).toHaveBeenCalledTimes(1));
  if (!canvas) throw Error("Нет холста");
  expect(canvas.width).toBeLessThanOrEqual(4096);
  expect(canvas.width * canvas.height).toBeLessThanOrEqual(4000000);
  controller.abort();
  await expect(raster).rejects.toThrow("Отмена");
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(canvas.width).toBe(0);
  expect(cleanup).toHaveBeenCalledTimes(1);
});

test("Ошибка чтения результата допускает повтор без закрытия PDF", async () => {
  const { client, open, ui, click, input, load } = preview();
  client.ocrPages.mockRejectedValueOnce(new Error("Файл занят."));
  await open();
  await ui.findByText("Файл занят.");
  click("Повторить");
  const field = await input();
  await waitFor(() => expect(field.value).toBe("2, 3"));
  expect(load).toHaveBeenCalledTimes(1);
});

function mockImage(width: number, height: number) {
  const close = mock();
  const decode = mock(async () => ({ width, height, close }));
  const previous = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap");
  Object.defineProperty(globalThis, "createImageBitmap", { configurable: true, value: decode });
  const prototype: { getContext(type: "2d"): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  const context = spyOn(prototype, "getContext").mockReturnValue({
    fillRect: mock(),
    drawImage: mock(),
  } as unknown as CanvasRenderingContext2D);
  const png = spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) =>
    cb(new Blob(["png"])),
  );
  restore.push(
    () => context.mockRestore(),
    () => png.mockRestore(),
    () => {
      if (previous) Object.defineProperty(globalThis, "createImageBitmap", previous);
      else Reflect.deleteProperty(globalThis, "createImageBitmap");
    },
  );
  return { decode, close };
}

function pngHeader(width: number, height: number) {
  const bytes = new Uint8Array(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function jpegHeader(width: number, height: number) {
  // APP1 содержит ложное начало кадра. Размер берём из следующего SOF2.
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe1,
    0,
    12,
    0xff,
    0xc0,
    0,
    8,
    8,
    0,
    1,
    0,
    1,
    0,
    0xff,
    0xff,
    0xc2,
    0,
    11,
    8,
    height >> 8,
    height,
    width >> 8,
    width,
    1,
    1,
    17,
    0,
  ]);
}

for (const header of [pngHeader, jpegHeader]) {
  test(`OCR · ${header.name} проверяет площадь и стороны до декодирования`, async () => {
    const { decode } = mockImage(2001, 2000);
    for (const bytes of [header(2001, 2000), header(1, 4097), header(60000, 60000)]) {
      await expect(
        pages.raster(new Blob([bytes]), undefined, 1, new AbortController().signal),
      ).rejects.toThrow(/слишком велико/i);
    }
    expect(decode).not.toHaveBeenCalled();
  });

  test(`OCR · ${header.name} допускает ровно 4 Мп и освобождает bitmap`, async () => {
    const { decode, close } = mockImage(2000, 2000);
    const blob = new Blob([header(2000, 2000)]);
    await pages.raster(blob, undefined, 1, new AbortController().signal);
    expect(decode).toHaveBeenCalledWith(blob);
    expect(close).toHaveBeenCalledTimes(1);
  });
}

test("OCR · неизвестный, обрезанный и некорректный заголовок отклоняется без декодирования", async () => {
  const { decode } = mockImage(1, 1);
  for (const bytes of [
    new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 1]),
    new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, ...jpegHeader(1, 1).slice(16)]),
    jpegHeader(20, 30).slice(0, -2),
    pngHeader(0, 1),
    pngHeader(1, 2).slice(0, 20),
    new Uint8Array(80),
  ]) {
    await expect(
      pages.raster(new Blob([bytes]), undefined, 1, new AbortController().signal),
    ).rejects.toThrow();
  }
  expect(decode).not.toHaveBeenCalled();
});

function attachment(id: string, name = "Скан.pdf", mediaType = "application/pdf"): Material {
  return {
    id,
    sessionId: "chat",
    kind: "input",
    displayName: name,
    mediaType,
    byteSize: 3,
    createdAt: 1,
    status: "ready",
  };
}

const scan: Material = { ...attachment("scan"), status: "failed", errorCode: "no_text" };

function composeWithOcr(files: Material[], source: PreviewSource) {
  const panel = preview(source);
  const { session, client } = panel;
  const send = mock(
    async (_message: string, options?: SendTurnOptions): Promise<SubmissionResult> => ({
      status: "accepted",
      materialIds: options?.materialIds ?? [],
    }),
  );
  const remove = mock(async () => {});
  const previewFile = mock();
  const saved: OcrResult[] = [];
  Object.assign(client, {
    listMaterials: async () => ({ draft: files, inputs: [], results: [] }),
    uploadMaterial: async () => scan,
    deleteDraftMaterial: remove,
    commands: async () => [],
    state: async () => ({}),
    materialPreview: async () => new Blob(["abc"]),
    getSubmission: async () => ({ status: "accepted" }),
    ocrPages: async (_id: string, { origin }: OcrSource) =>
      origin.kind === "material" && origin.id === "scan" ? [...saved] : [],
  });
  client.recognizeOcrPage.mockImplementation(async (_id, { origin }, page) => {
    const item = result(page);
    if (origin.kind === "material" && origin.id === "scan") saved.push(item);
    return item;
  });
  const canvas: CanvasContextValue = {
    sessionId: session.sessionId,
    readings: session.readings,
    active: null,
    docs: [],
    busy: false,
    create() {},
    open() {},
    refresh() {},
    preview: previewFile,
    prepare: async (text) => text,
  };
  const form = render(
    <CanvasContext.Provider value={canvas}>
      <Composer
        client={client as unknown as LunaClient}
        session={{
          live: true,
          send,
          cancel: async () => {},
          decide: async () => {},
          view: {
            items: [],
            busy: false,
            thought: "",
            approvals: [],
            usage: null,
            cost: null,
            todos: [],
            error: null,
          },
        }}
        sessionId={session.sessionId}
        workdir="/task"
        status={null}
        readOnly={false}
        listFiles={async () => []}
      />
    </CanvasContext.Provider>,
  );
  return {
    ...panel,
    form,
    send,
    remove,
    previewFile,
    button: () => form.getByRole("button", { name: "Отправить" }) as HTMLButtonElement,
    enter: () => {
      const input = form.getByRole("combobox");
      input.focus();
      fireEvent.keyDown(input, { key: "Enter" });
    },
  };
}

test("T9 · PDF без слоя заменяется выбранной страницей, одноимённое вложение остаётся", async () => {
  const file = new File(["abc"], scan.displayName);
  const other = attachment("other");
  const { form, open, input, click, button, enter, send, remove, previewFile, draft, readText } =
    composeWithOcr([other], { kind: "local", file });
  readText.mockResolvedValue({ items: [] });
  const picker = form.container.querySelector('input[type="file"][multiple]');
  if (!picker) throw Error("Нет поля для вложений");
  fireEvent.change(picker, { target: { files: [file] } });
  await form.findByText(/нет текстового слоя/);
  await open();
  const field = await input();
  await waitFor(() => expect(field.value).toBe("1, 2, 3"));
  expect(button().disabled).toBe(true);
  click("Распознать");
  await form.findByText("Использовать в сообщении");
  fireEvent.input(field, { target: { value: "2" } });
  click("Использовать в сообщении");
  await waitFor(() => expect(button().disabled).toBe(false));
  expect(form.queryByText(/нет текстового слоя/)).toBeNull();
  fireEvent.click(form.getByTitle(/Убрать распознанный текст/));
  expect(button().disabled).toBe(true);
  click("Использовать в сообщении");
  await waitFor(() => expect(button().disabled).toBe(false));
  send.mockResolvedValueOnce({ status: "rejected" });
  await act(async () => {
    enter();
  });
  expect(send.mock.calls[0]?.[1]).toMatchObject({
    ocrIds: ["id-2"],
    materialIds: ["other"],
    materials: [other],
  });
  expect(draft.snapshot()?.ids).toEqual(["id-2"]);
  fireEvent.click(form.getByRole("button", { name: /Открыть оригинал/ }));
  expect(previewFile).toHaveBeenCalledWith({ kind: "material", material: scan });
  await act(async () => {
    fireEvent.click(button());
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(remove).not.toHaveBeenCalled();
  expect(draft.snapshot()).toBeNull();
  expect(form.queryByRole("button", { name: /^Вложения черновика/ })).toBeNull();
});

test("T9 · OCR из проекта не разблокирует одноимённый PDF без слоя", async () => {
  const { open, click, form, button, enter, send } = composeWithOcr([scan], {
    kind: "project",
    path: scan.displayName,
  });
  await open();
  fireEvent.click(await form.findByRole("button", { name: "Распознать" }));
  await form.findByText("Использовать в сообщении");
  click("Использовать в сообщении");
  await waitFor(() => expect(form.queryByText("Проверяю страницы…") === null).toBe(true));
  await act(async () => {
    enter();
  });
  expect(button().disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

test("T9 · после проверки отправки OCR не остаётся изображение для следующего сообщения", async () => {
  const image = attachment("scan", "Скан.png", "image/png");
  const file = new File(["abc"], image.displayName);
  const { form, session, open, click, button, enter, send, remove, draft } = composeWithOcr(
    [image],
    { kind: "local", file },
  );
  act(() => session.readings.bind(file, image.id));
  await open();
  fireEvent.click(await form.findByRole("button", { name: "Распознать" }));
  await form.findByText("Использовать в сообщении");
  click("Использовать в сообщении");
  await waitFor(() => expect(button().disabled).toBe(false));
  send.mockResolvedValueOnce({ status: "unknown" });
  await act(async () => {
    enter();
  });
  const check = form.getByRole("button", { name: "Проверить отправку" });
  await act(async () => {
    fireEvent.click(check);
  });
  expect(send.mock.calls[0]?.[1]).toMatchObject({
    materialIds: [],
    materials: [],
    ocrIds: ["id-1"],
  });
  expect(draft.snapshot()).toBeNull();
  expect(remove).not.toHaveBeenCalled();
  expect(form.queryByRole("button", { name: /^Вложения черновика/ })).toBeNull();
  expect(button().disabled).toBe(true);
});

test("T9 · дополнительное фото не отправляется с OCR и остаётся в черновике", async () => {
  const photo = attachment("photo", "Фото.jpg", "image/jpeg");
  const { open, click, form, enter, send, button, remove, draft } = composeWithOcr([photo], {
    kind: "project",
    path: "Отчёт.pdf",
  });
  await open();
  fireEvent.click(await form.findByRole("button", { name: "Распознать" }));
  await form.findByText("Использовать в сообщении");
  click("Использовать в сообщении");
  await form.findByText(/Отправьте изображение отдельно/);
  await act(async () => {
    enter();
  });
  expect(button().disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(draft.snapshot()?.ids).toEqual(["id-2", "id-3"]);
  expect(form.getByText(photo.displayName)).toBeTruthy();
  fireEvent.click(form.getByTitle(/Убрать распознанный текст/));
  expect(button().disabled).toBe(false);
});

test("T9 · сбой сверки и поздний ответ не позволяют отправить или потерять оригинал", async () => {
  const { draft, form, client, button, enter, send, remove } = composeWithOcr([scan], {
    kind: "project",
    path: "test.pdf",
  });
  await form.findByText(/нет текстового слоя/);
  const choice = { label: "Скан.pdf · с. 2", ids: ["id-2"] };
  const pages = mock(async (): Promise<OcrResult[]> => []);
  client.ocrPages = pages;
  pages.mockRejectedValueOnce(Error("offline"));
  act(() => draft.set(choice));
  await form.findByText(/Не удалось проверить оригинал/);
  expect(button().disabled).toBe(true);
  const pending = Promise.withResolvers<OcrResult[]>();
  pages.mockReturnValueOnce(pending.promise);
  act(() => draft.set({ ...choice }));
  await waitFor(() => expect(pages).toHaveBeenCalledTimes(2));
  enter();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(form.getByTitle(/Убрать распознанный текст/));
  await act(async () => pending.resolve([result(2)]));
  expect(draft.snapshot()).toBeNull();
  expect(form.getByText(/нет текстового слоя/)).toBeTruthy();
  expect(button().disabled).toBe(true);
  expect(remove).not.toHaveBeenCalled();
});

test("OCR · проверка заголовка читает ограниченный фрагмент и учитывает отмену", async () => {
  const { decode } = mockImage(2, 1);
  const blob = new Blob([pngHeader(2, 1), new Uint8Array(1024 * 1024)]);
  const slice = spyOn(blob, "slice");
  const read = spyOn(blob, "arrayBuffer");
  const controller = new AbortController();
  const raster = pages.raster(blob, undefined, 1, controller.signal);
  controller.abort();
  await expect(raster).rejects.toThrow();
  expect(slice).toHaveBeenCalledWith(0, 256 * 1024);
  expect(read).not.toHaveBeenCalled();
  expect(decode).not.toHaveBeenCalled();
});
