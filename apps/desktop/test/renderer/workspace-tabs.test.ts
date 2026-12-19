import { expect, test } from "bun:test";
import type { LunaClient } from "@luna/client";
import type { CanvasAction, CanvasDoc, Material } from "@luna/protocol";
import { act, renderHook } from "@testing-library/react";
import { CanvasSession } from "../../src/renderer/src/canvas/session.ts";
import { useCanvasWorkspace } from "../../src/renderer/src/canvas/useWorkspace.ts";
import { fileTab, type PreviewSource } from "../../src/renderer/src/preview/sources.ts";
import { withDom } from "./setup.ts";

withDom();

// open, preview и closeTab запускают асинхронный переход и возвращают void.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const keys = (session: CanvasSession) => session.get().tabs.map((tab) => tab.key);
const project = (path: string): PreviewSource => ({ kind: "project", path });
const report = project("data/report.csv");
const log = project("data/run.log");

function material(sessionId: string): Material {
  return {
    id: "0e46fd22-f486-4078-8e79-cb7ff1287da5",
    sessionId,
    kind: "input",
    displayName: "выгрузка.csv",
    mediaType: "text/csv",
    byteSize: 16,
    createdAt: 1,
    status: "ready",
  };
}

async function setup() {
  const session = new CanvasSession("chat");
  const docs: CanvasDoc[] = ["a", "b"].map((id) => ({
    id,
    title: id,
    content: "Исходник",
    format: "text",
    version: 1,
    changes: [],
  }));
  const writes: CanvasAction[] = [];
  const client = {
    canvases: async () => docs.slice(),
    canvasHistory: async () => [],
    async canvasAction(sessionId: string, action: CanvasAction) {
      writes.push(action);
      if (sessionId !== "chat" || action.kind !== "save") throw Error("Неожиданное действие");
      const index = docs.findIndex((doc) => doc.id === action.id);
      const doc = docs[index];
      if (!doc || doc.version !== action.version) throw Error("Конфликт версий");
      const next = { ...doc, version: doc.version + 1, content: action.content };
      docs[index] = next;
      return next;
    },
  };
  session.connect(client, true);
  await settle();
  session.open("a");
  await settle();
  return { session, client, writes, docs };
}

function delaySave(client: Awaited<ReturnType<typeof setup>>["client"]) {
  const gate = Promise.withResolvers<void>();
  const save = client.canvasAction;
  client.canvasAction = async (id, action) => {
    await gate.promise;
    return save(id, action);
  };
  return gate;
}

test("Вкладки холста и файла сохраняют порядок, объект просмотра и независимые позиции", async () => {
  const { session } = await setup();
  session.setPosition("doc:a", 115);
  session.preview(report);
  await settle();
  const tab = session.get().preview;
  if (!tab) throw Error("Нет вкладки файла");
  expect(session.doc).toBeNull();
  expect(session.tabKey).toBe("project:data/report.csv");
  session.setPosition(tab.key, 280);
  const docTab = session.get().tabs.find((item) => item.key === "doc:a");
  if (!docTab) throw Error("Нет вкладки холста");
  session.switchTab(docTab);
  await settle();
  expect(session.doc?.id).toBe("a");
  expect(session.get().preview).toBeNull();
  expect(session.position("doc:a")).toBe(115);
  session.preview(project("data/report.csv"));
  await settle();
  expect(session.get().preview).toBe(tab);
  expect(keys(session)).toEqual(["doc:a", tab.key]);
  session.setFocus(true);
  session.close();
  await settle();
  expect(session.tabKey).toBeNull();
  expect(session.get().focus).toBe(false);
  expect(keys(session)).toEqual(["doc:a", tab.key]);
  session.switchTab(tab);
  await settle();
  expect(session.get().preview).toBe(tab);
  expect(session.position(tab.key)).toBe(280);
});

test("Возврат в чат восстанавливает активную вкладку и прокрутку, забытая сессия открывается чистой", async () => {
  const { result, rerender } = renderHook(
    (id: string) => useCanvasWorkspace(id, null, false, false),
    { initialProps: "one" },
  );
  const first = result.current.session;
  await act(async () => {
    first.preview(report);
    await settle();
    first.preview(log);
    await settle();
  });
  const current = first.get().preview;
  if (!current) throw Error("Нет журнала");
  first.setPosition(current.key, 300);
  rerender("two");
  expect(result.current.state.tabs).toEqual([]);
  await act(async () => {
    result.current.session.preview(log);
    await settle();
  });
  expect(result.current.session.position(current.key)).toBe(0);
  rerender("one");
  expect(result.current.state.preview).toBe(current);
  expect(keys(result.current.session)).toEqual(["project:data/report.csv", current.key]);
  expect(result.current.session.position(current.key)).toBe(300);
  rerender("two");
  result.current.forget("one");
  rerender("one");
  expect(result.current.state.tabs).toEqual([]);
  expect(result.current.session.position(current.key)).toBe(0);
});

test("Закрытие активирует соседа справа, затем слева, не удаляет документ и очищает позицию", async () => {
  const { session, writes } = await setup();
  session.preview(report);
  await settle();
  session.open("b");
  await settle();
  session.preview(report);
  await settle();
  const key = fileTab(report).key;
  session.setFocus(true);
  session.setPosition(key, 40);
  session.closeTab(key);
  await settle();
  expect(session.tabKey).toBe("doc:b");
  expect(session.get().focus).toBe(true);
  session.setPosition(key, 55);
  expect(session.position(key)).toBe(0);
  session.closeTab("doc:b");
  await settle();
  expect(session.tabKey).toBe("doc:a");
  session.closeTab("doc:a");
  await settle();
  expect(session.tabKey).toBeNull();
  expect(session.get().focus).toBe(false);
  expect(keys(session)).toEqual([]);
  expect(session.get().docs.map((doc) => doc.id)).toEqual(["a", "b"]);
  expect(writes).toEqual([]);
});

test("Лимит 12 учитывает только просмотры и вытесняет старейший при открытии нового файла", async () => {
  const { session } = await setup();
  const files = Array.from({ length: 13 }, () => new File(["x"], "одно имя.txt"));
  for (const file of files.slice(0, 12)) {
    session.preview({ kind: "local", file });
    await settle();
  }
  const before = keys(session);
  expect(new Set(before).size).toBe(13);
  const first = files[0];
  const last = files[12];
  if (!first || !last) throw Error("Нет файлов");
  const key = fileTab({ kind: "local", file: first }).key;
  const closed: string[] = [];
  session.onPreviewClose(key, () => closed.push(key));
  session.setPosition(key, 95);
  session.preview({ kind: "local", file: first });
  await settle();
  expect(keys(session)).toEqual(before);
  session.preview({ kind: "local", file: last });
  await settle();
  expect(keys(session)).toEqual([
    ...before.filter((k) => k !== key),
    fileTab({ kind: "local", file: last }).key,
  ]);
  expect(session.position(key)).toBe(0);
  expect(closed).toEqual([key]);
  expect(session.get().tabs.filter((tab) => "source" in tab)).toHaveLength(12);
});

test("preview игнорирует чужой sessionId до flush и открывает материал своего чата", async () => {
  const { session, writes } = await setup();
  session.edit("Черновик");
  session.preview({ kind: "material", material: material("other") });
  await settle();
  expect(session.tabKey).toBe("doc:a");
  expect(session.get().dirty).toBe(true);
  expect(writes).toEqual([]);
  const own = material("chat");
  session.preview({ kind: "material", material: own });
  await settle();
  expect(session.get().preview?.source).toEqual({ kind: "material", material: own });
  expect(writes).toEqual([{ kind: "save", id: "a", version: 1, content: "Черновик" }]);
});

test("Переключение ждёт весь flush, включая допечатанный текст, и выполняет последний переход", async () => {
  const { session, client, writes } = await setup();
  const gate = delaySave(client);
  session.edit("Один");
  session.preview(report);
  expect(session.get().saving).toBe(true);
  session.edit("Один и два");
  session.open("b");
  await settle();
  expect(session.tabKey).toBe("doc:a");
  expect(session.value).toBe("Один и два");
  gate.resolve();
  await settle();
  expect(writes).toEqual([
    { kind: "save", id: "a", version: 1, content: "Один" },
    { kind: "save", id: "a", version: 2, content: "Один и два" },
  ]);
  expect(keys(session)).toEqual(["doc:a", "doc:b"]);
  expect(session.tabKey).toBe("doc:b");
  expect(session.get()).toMatchObject({ saving: false, dirty: false });
  session.open("a");
  await settle();
  expect(session.value).toBe("Один и два");
});

test("Ошибка flush блокирует переход и закрытие активной вкладки, повторное сохранение разблокирует", async () => {
  const { session, client } = await setup();
  session.preview(report);
  await settle();
  session.open("a");
  await settle();
  const save = client.canvasAction;
  client.canvasAction = async () => {
    throw Error("Нет соединения");
  };
  const closed: string[] = [];
  session.onPreviewClose("doc:a", () => closed.push("a"));
  session.edit("Несохранённый текст");
  const reportTab = session.get().tabs.find((item) => item.key === fileTab(report).key);
  if (!reportTab) throw Error("Нет вкладки отчёта");
  session.switchTab(reportTab);
  await settle();
  expect(session.get().error).toContain("Не удалось сохранить");
  expect(session.tabKey).toBe("doc:a");
  session.closeTab("doc:a");
  await settle();
  expect(keys(session)).toEqual(["doc:a", fileTab(report).key]);
  expect(session.value).toBe("Несохранённый текст");
  expect(session.get().error).toContain("Не удалось сохранить");
  expect(session.get().dirty).toBe(true);
  expect(closed).toEqual([]);
  client.canvasAction = save;
  session.closeTab("doc:a");
  await settle();
  expect(closed).toEqual(["a"]);
  expect(session.tabKey).toBe(fileTab(report).key);
  expect(session.get()).toMatchObject({ dirty: false, error: "" });
  expect(session.get().docs.find((doc) => doc.id === "a")?.content).toBe("Несохранённый текст");
});

test("Закрытие фоновой вкладки не сохраняет и не переключает активный черновик", async () => {
  const { session, writes } = await setup();
  session.preview(log);
  await settle();
  const key = fileTab(log).key;
  session.setPosition(key, 72);
  session.open("a");
  await settle();
  session.edit("Правка");
  session.closeTab(key);
  await settle();
  expect(session.position(key)).toBe(0);
  expect(keys(session)).toEqual(["doc:a"]);
  expect(session.value).toBe("Правка");
  expect(writes).toEqual([]);
  expect(await session.flush()).toBe(true);
});

test("switchTab отклоняет вкладку с материалом другой сессии, как и preview", async () => {
  const session = new CanvasSession("chat");
  session.switchTab(fileTab({ kind: "material", material: material("other") }));
  await settle();
  expect(keys(session)).toEqual([]);
});

test("Закрытый во время flush сосед не открывается повторно после сохранения", async () => {
  const { session, client } = await setup();
  session.preview(log);
  await settle();
  session.open("a");
  await settle();
  const gate = delaySave(client);
  session.edit("Правка");
  session.closeTab("doc:a");
  session.closeTab(fileTab(log).key);
  gate.resolve();
  await settle();
  expect(keys(session)).toEqual([]);
});

test("Контрольная копия возвращает вкладку с правкой только своей сессии и очищается после flush", async () => {
  const { session, client, writes } = await setup();
  session.open("b");
  await settle();
  session.edit("Правка перед выходом");
  try {
    expect(session.checkpoint()).toBe(true);
    const other = new CanvasSession("other");
    other.connect(client, true);
    await settle();
    expect(other.tabKey).toBeNull();
    expect(keys(other)).toEqual([]);
    expect(writes).toEqual([]);

    const recovered = new CanvasSession("chat");
    recovered.connect(client, true);
    await settle();
    expect(recovered.tabKey).toBe("doc:b");
    expect(keys(recovered)).toEqual(["doc:b"]);
    expect(recovered.value).toBe("Правка перед выходом");
    expect(recovered.get().dirty).toBe(false);
    expect(writes).toEqual([
      { kind: "save", id: "b", version: 1, content: "Правка перед выходом" },
    ]);
    expect(window.localStorage.getItem("luna.canvas.pending.chat")).toBeNull();
  } finally {
    session.discard();
    await session.flush();
  }
});

test("Четыре несохранённые сессии не вытесняют новую активную вкладку из кэша", async () => {
  const doc: CanvasDoc = {
    id: "a",
    title: "Черновик",
    format: "text",
    content: "",
    version: 1,
    changes: [],
  };
  const offline = {
    canvases: async () => [doc],
    canvasHistory: async () => [],
    canvasAction: async () => {
      throw Error("Нет соединения");
    },
  };
  const { result, rerender } = renderHook(
    (id: string | null) => useCanvasWorkspace(id, null, false, false),
    { initialProps: null as string | null },
  );
  const drafts: CanvasSession[] = [];
  for (const id of ["one", "two", "three", "four"]) {
    rerender(id);
    const session = result.current.session;
    drafts.push(session);
    await act(async () => {
      session.connect(offline, true);
      await settle();
      session.open(doc.id);
      await settle();
      session.edit(id);
    });
  }
  rerender("five");
  const active = result.current.session;
  await act(async () => {
    active.preview(report);
    await settle();
  });
  expect(drafts.map((s) => s.get().dirty)).toEqual([true, true, true, true]);
  expect(active.get().dirty).toBe(false);
  const tab = active.get().preview;
  if (!tab) throw Error("Нет вкладки отчёта");

  // Уход без открытия другого чата не запускает новое вытеснение из кэша.
  rerender(null);
  rerender("five");
  expect(result.current.state.preview).toBe(tab);
  expect(result.current.session).toBe(active);
  for (const draft of drafts) {
    rerender(draft.sessionId);
    expect(result.current.session).toBe(draft);
    expect(result.current.session.value).toBe(draft.sessionId);
  }
});

test("Только удаление вкладки вызывает последний обработчик, включая исчезновение документа", async () => {
  const { session, docs } = await setup();
  const closed: string[] = [];
  session.onPreviewClose("doc:a", () => closed.push("устаревший"));
  session.onPreviewClose("doc:a", () => closed.push("a"));
  session.preview(report);
  await settle();
  const key = fileTab(report).key;
  session.onPreviewClose(key, () => closed.push("report"));
  session.close();
  await settle();
  expect(closed).toEqual([]);
  session.closeTab(key);
  session.closeTab(key);
  expect(closed).toEqual(["report"]);
  session.open("a");
  await settle();
  docs.shift();
  session.refresh(false);
  await settle();
  expect(closed).toEqual(["report", "a"]);
});

test("Уход из чата сохраняет гостей до вытеснения, удаления задачи или размонтирования", async () => {
  const { result, rerender, unmount } = renderHook(
    (id: string) => useCanvasWorkspace(id, null, false, false),
    { initialProps: "one" },
  );
  const closed: string[] = [];
  for (const id of ["one", "two", "three", "four"]) {
    rerender(id);
    const session = result.current.session;
    await act(async () => {
      session.preview(report);
      await settle();
    });
    session.onPreviewClose(fileTab(report).key, () => closed.push(id));
  }
  rerender("one");
  expect(closed).toEqual([]);
  rerender("five");
  expect(closed).toEqual(["two"]);
  result.current.forget("one");
  result.current.forget("one");
  expect(closed).toEqual(["two", "one"]);
  unmount();
  expect(closed.sort()).toEqual(["four", "one", "three", "two"]);
});

test("Переход после сохранения не воскрешает закрытую за это время вкладку", async () => {
  const { session, client } = await setup();
  session.preview(report);
  await settle();
  const target = session.get().preview;
  if (!target) throw Error("Нет вкладки отчёта");
  session.open("a");
  await settle();
  const gate = delaySave(client);
  session.edit("Изменения");
  session.switchTab(target);
  session.closeTab(target.key);
  gate.resolve();
  await settle();
  expect(keys(session)).toEqual(["doc:a"]);
  expect(session.tabKey).toBe("doc:a");
});

test("В двух чатах с одинаковым id холста запуск восстанавливается только в исходном чате", async () => {
  const page: CanvasDoc = {
    id: "page",
    title: "HTML",
    content: "<p>Пример</p>",
    format: "html",
    version: 1,
    changes: [],
  };
  const client = { canvases: async () => [page] } as unknown as LunaClient;
  const { result, rerender } = renderHook(
    (id: string) => useCanvasWorkspace(id, client, false, false),
    { initialProps: "one" },
  );
  for (const id of ["one", "two"]) {
    rerender(id);
    await act(async () => {
      await settle();
      result.current.session.open(page.id);
      await settle();
    });
    expect(result.current.state.live).toBeNull();
    if (id === "one") act(() => result.current.session.startLive());
  }
  rerender("one");
  expect(result.current.state.live).toBeNull();
  await act(settle);
  expect(result.current.state.live).toBe("running");
  act(() => result.current.session.stopLive());
  rerender("two");
  await act(settle);
  rerender("one");
  await act(settle);
  expect(result.current.state.live).toBeNull();
});
