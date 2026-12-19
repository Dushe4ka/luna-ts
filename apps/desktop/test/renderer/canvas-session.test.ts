import { expect, test } from "bun:test";
import type { CanvasAction, CanvasDoc } from "@luna/protocol";
import { fireEvent, render } from "@testing-library/react";
import { createElement, useSyncExternalStore } from "react";
import { CanvasPanel } from "../../src/renderer/src/canvas/CanvasPanel.tsx";
import { CanvasSession } from "../../src/renderer/src/canvas/session.ts";
import { listenForReviewComment } from "../../src/renderer/src/state/review-comment.ts";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import { withDom } from "./setup.ts";

withDom();

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const doc: CanvasDoc = {
  id: "d",
  title: "Отчёт",
  content: "А",
  format: "markdown",
  version: 1,
  changes: [],
  turnId: "first",
};

async function setup() {
  const session = new CanvasSession("s");
  const remote = { doc };
  const writes: CanvasAction[] = [];
  const client = {
    canvases: async () => [remote.doc],
    canvasHistory: async () => [],
    canvasAction: async (_id: string, action: CanvasAction) => {
      writes.push(action);
      if (action.kind !== "save" || action.version !== remote.doc.version) throw Error("conflict");
      remote.doc = { ...remote.doc, content: action.content, version: action.version + 1 };
      return remote.doc;
    },
  };
  session.connect(client, true);
  await tick();
  expect(session.doc).toBeNull();
  session.open(doc.id);
  await tick();
  return { session, client, writes, remote };
}

test("Последние клавиши сохраняются даже при закрытии до ответа сервера", async () => {
  const { session, client, writes, remote } = await setup();
  const gate = Promise.withResolvers<void>();
  const save = client.canvasAction;
  client.canvasAction = async (id, action) => {
    await gate.promise;
    return save(id, action);
  };
  session.edit("Б");
  const first = session.flush();
  session.edit("БВ");
  session.close();
  expect(session.value).toBe("БВ");
  gate.resolve();
  await first;
  await tick();
  expect(session.doc).toBeNull();
  expect(remote.doc.content).toBe("БВ");
  expect(writes).toHaveLength(2);
  expect(session.get().dirty).toBe(false);
});

test("Чужая версия не уничтожает неопубликованный черновик и не перезаписывается", async () => {
  const { session, remote } = await setup();
  session.edit("Черновик");
  remote.doc = { ...doc, content: "Другая версия", version: 2 };
  expect(await session.flush()).toBe(false);
  await tick();
  expect(session.value).toBe("Черновик");
  expect(session.conflict).toBe(true);
  session.close();
  await tick();
  expect(session.doc?.id).toBe(doc.id);
  session.discard();
  expect(session.value).toBe("Другая версия");
});

test("Отмена, повтор и восстановление работают на текущей версии", async () => {
  const { session } = await setup();
  session.edit("Б");
  await session.flush();
  await session.move("undo");
  expect(session.value).toBe("А");
  await session.move("redo");
  expect(session.value).toBe("Б");
  expect(await session.restore("В", 1)).toBe(false);
  expect(await session.restore("В", 4)).toBe(true);
  expect(session.value).toBe("В");
});

test("Сначала сохранение черновика, потом запрос к Luna с границами UTF-16", async () => {
  const { session, remote } = await setup();
  let message = "";
  const stop = listenForReviewComment("s", async (text) => {
    message = text;
    return true;
  });
  try {
    session.edit("🌙 Текст");
    await session.ask("Сократи", 3, 8);
    expect(remote.doc.content).toBe("🌙 Текст");
    expect(message).toContain("id=d · version=2");
    expect(message).toContain("[3,8)");
  } finally {
    stop();
  }
});

test("Документы одного хода открываются один раз, запоздавший список игнорируется", async () => {
  const { session, client } = await setup();
  const deferred = Promise.withResolvers<CanvasDoc[]>();
  client.canvases = () => deferred.promise;
  session.refresh(true);
  const first = { ...doc, id: "f", turnId: "next" };
  client.canvases = async () => [doc, first];
  session.refresh(true);
  await tick();
  expect(session.doc?.id).toBe("f");
  deferred.resolve([doc]);
  await tick();
  expect(session.doc?.id).toBe("f");
  session.close();
  await tick();
  client.canvases = async () => [doc, first, { ...first, id: "g" }];
  session.refresh(true);
  await tick();
  expect(session.doc).toBeNull();
  expect(session.get().docs).toHaveLength(3);
});

const html: CanvasDoc = {
  ...doc,
  id: "page",
  format: "html",
  content: "<p>Итоги</p>",
  turnId: "fresh",
};

test("HTML запускается только по свежему результату canvas и один раз за ход", async () => {
  const { session, client } = await setup();
  const docs: CanvasDoc[] = [doc, { ...html, id: "old", turnId: doc.turnId }];
  client.canvases = async () => docs.slice();
  session.refresh(true);
  await tick();
  expect(session.tabKey).toBe("doc:d");
  expect(session.get().live).toBeNull();

  docs.push(html);
  session.refresh(true);
  await tick();
  expect(session.tabKey).toBe("doc:page");
  expect(session.get().live).toBe("running");
  session.stopLive();
  docs.push({ ...html, id: "other" });
  session.refresh(true);
  await tick();
  expect(session.tabKey).toBe("doc:page");
  expect(session.get().live).toBeNull();
  session.startLive();
  session.open(doc.id);
  await tick();
  session.open(html.id);
  await tick();
  expect(session.get().live).toBe("running");
});

test("Переподключение возвращает только запущенную вкладку после проверки версии", async () => {
  const { session, client } = await setup();
  client.canvases = async () => [doc, html];
  session.setRunning(true);
  session.setRunning(false);
  await tick();
  expect(session.tabKey).toBe("doc:d");
  session.open(html.id);
  await tick();
  expect(session.get().live).toBeNull();
  session.startLive();
  expect(session.get().live).toBe("running");
  session.cancelList();
  expect(session.get().live).toBeNull();
  client.canvases = async () => [doc, html, { ...html, id: "cached", turnId: "missed" }];
  session.connect(client, true);
  session.refresh(true);
  expect(session.get().live).toBeNull();
  await tick();
  expect(session.tabKey).toBe("doc:page");
  expect(session.get().live).toBe("running");

  session.cancelList();
  client.canvases = async () => [doc, { ...html, version: 2 }];
  session.connect(client, true);
  await tick();
  expect(session.get().live).toBeNull();
});

test("Скрытие сохраняет запуск, остановка, закрытие и внешняя правка фонового HTML сбрасывают его", async () => {
  const { session, client } = await setup();
  let remote = html;
  client.canvases = async () => [doc, remote];
  session.refresh(true);
  await tick();
  session.close();
  await tick();
  expect(session.get().live).toBeNull();
  session.open(html.id);
  await tick();
  expect(session.get().live).toBe("running");
  for (const reason of ["stop", "close", "change"]) {
    session.startLive();
    if (reason === "stop") session.stopLive();
    session.open(doc.id);
    await tick();
    if (reason === "close") session.closeTab("doc:page");
    if (reason === "change") {
      remote = { ...html, version: 2, content: "Извне" };
      session.refresh(false);
      await tick();
    }
    session.open(html.id);
    await tick();
    expect(session.get().live).toBeNull();
  }
});

test("Запуск сохранённого черновика переживает переход, конфликт исключает автозапуск", async () => {
  const { session, client, remote } = await setup();
  remote.doc = html;
  client.canvases = async () => [doc, remote.doc];
  session.refresh(true);
  await tick();
  session.edit("Черновик");
  session.startLive();
  session.open(doc.id);
  await tick();
  session.open(html.id);
  await tick();
  expect(session.get().live).toBe("running");
  session.edit("Новая правка");
  session.startLive();
  remote.doc = { ...html, version: 3, content: "Извне" };
  session.refresh(false);
  await tick();
  expect(session.conflict).toBe(true);
  expect(session.get().live).toBeNull();
  session.discard();
  await session.flush();
  expect(session.get().live).toBeNull();
});

test("Ручная копия HTML не запускается, ввод и восстановление версии отменяют запуск", async () => {
  const { session, client } = await setup();
  const copy = { ...html, turnId: undefined };
  client.canvases = async () => [doc, copy];
  client.canvasAction = async (_, action) =>
    action.kind === "save"
      ? { ...copy, version: action.version + 1, content: action.content }
      : copy;
  await session.createDoc("Копия", "html", html.content);
  await tick();
  expect(session.tabKey).toBe("doc:page");
  expect(session.get().live).toBeNull();
  session.startLive();
  session.edit("<p>Изменено</p>");
  expect(session.get().live).toBeNull();
  session.startLive();
  await session.flush();
  expect(session.get().live).toBe("running");
  await session.restore(html.content, 2);
  expect(session.get().live).toBeNull();
});

test("Ручное переключение до и после запроса списка важнее автоматического открытия", async () => {
  for (const early of [true, false]) {
    const { session, client } = await setup();
    const gate = Promise.withResolvers<CanvasDoc[]>();
    client.canvases = () => gate.promise;
    session.setRunning(true);
    if (!early) session.refresh(true);
    session.preview({ kind: "project", path: "index.html" });
    await tick();
    session.refresh(true);
    session.setRunning(false);
    gate.resolve([doc, html]);
    await tick();
    expect(session.tabKey).toBe("project:index.html");
    expect(session.get().live).toBeNull();
    expect(session.get().docs).toHaveLength(2);
  }
});

test("Черновик не вытесняется HTML, отложенный результат не запускается после сохранения", async () => {
  const { session, client } = await setup();
  const gate = Promise.withResolvers<CanvasDoc[]>();
  client.canvases = () => gate.promise;
  session.refresh(true);
  session.edit("Моя правка");
  await session.flush();
  gate.resolve([doc, html]);
  await tick();
  expect(session.value).toBe("Моя правка");
  expect(session.get().live).toBeNull();
});

test("После решения по правкам запуск возвращается только для ранее запущенного HTML с принятыми изменениями", async () => {
  for (const scenario of ["accept", "mixed", "reject", "stopped", "static"]) {
    const { session, client } = await setup();
    let remote = html;
    client.canvases = async () => [doc, remote];
    session.refresh(scenario !== "static");
    await tick();
    if (scenario === "static") {
      session.open(html.id);
      await tick();
    }
    if (scenario === "stopped") session.stopLive();
    const changes = [
      { id: "a", start: 3, end: 8, text: "План" },
      { id: "b", start: 8, end: 8, text: "!" },
    ];
    if (scenario === "mixed") {
      session.open(doc.id);
      await tick();
    }
    remote = { ...html, version: 2, changes };
    session.refresh(true);
    await tick();
    expect(session.tabKey).toBe("doc:page");
    expect(session.get().live).not.toBe("running");
    client.canvasAction = async (_, action) => {
      if (action.kind !== "review") throw Error("Ожидалась рецензия");
      remote = {
        ...remote,
        version: remote.version + 1,
        changes: remote.changes.filter((c) => !action.ids.includes(c.id)),
        content: action.accept ? "<p>План</p>" : remote.content,
      };
      return remote;
    };
    if (scenario === "mixed") {
      session.review(["a"], true);
      await tick();
      expect(session.get().live).toBe("accepted");
      session.open(doc.id);
      await tick();
      session.open(html.id);
      await tick();
      expect(session.get().live).toBe("accepted");
      session.review(["b"], false);
    } else session.review(["a", "b"], scenario !== "reject");
    await tick();
    expect(session.get().live).toBe(
      scenario === "accept" || scenario === "mixed" ? "running" : null,
    );
  }
});

function Panel({ session }: { session: CanvasSession }) {
  useSyncExternalStore(session.subscribe, session.get);
  const current = session.doc;
  if (!current) throw Error("Нет холста");
  const bridge = { preview: async () => true } as unknown as LunaBridge;
  return createElement(CanvasPanel, { client: null, session, bridge, doc: current, busy: false });
}

test("Исходник приостанавливает живой просмотр, а остановка или ввод оставляют безопасную статику", async () => {
  const { session, client } = await setup();
  client.canvases = async () => [doc, html];
  session.refresh(true);
  await tick();
  const ui = render(createElement(Panel, { session }));
  const mode = (value: string) =>
    fireEvent.change(ui.getByLabelText("Режим холста"), { target: { value } });
  const stop = () => ui.getByRole("button", { name: "Остановить" });
  expect(stop()).toBeTruthy();
  mode("document");
  expect(ui.getByLabelText("Исходный текст")).toBeTruthy();
  expect(ui.queryByRole("button", { name: "Остановить" })).toBeNull();
  mode("preview");
  fireEvent.click(stop());
  mode("document");
  mode("preview");
  expect(ui.getByText("Итоги")).toBeTruthy();
  expect(ui.getByRole("button", { name: "Выбрать элемент" })).toBeTruthy();
  fireEvent.click(ui.getByRole("button", { name: "Запустить" }));
  expect(stop()).toBeTruthy();
  mode("document");
  fireEvent.input(ui.getByLabelText("Исходный текст"), { target: { value: "<p>Правка</p>" } });
  mode("preview");
  expect(ui.getByRole("button", { name: "Запустить" })).toBeTruthy();
  ui.unmount();
  session.discard();
  await session.flush();
});

test("При возврате в чат запуск черновика ждёт подтверждения сохранения того же HTML", async () => {
  const { session, client, remote } = await setup();
  remote.doc = html;
  client.canvases = async () => [doc, remote.doc];
  session.refresh(true);
  await tick();
  const gate = Promise.withResolvers<void>();
  const save = client.canvasAction;
  client.canvasAction = async (id, action) => {
    await gate.promise;
    return save(id, action);
  };
  session.edit("<p>Черновик</p>");
  session.startLive();
  session.cancelList();
  const saving = session.flush();
  session.connect(client, true);
  await tick();
  expect(session.get().dirty).toBe(true);
  expect(session.get().live).toBeNull();
  gate.resolve();
  expect(await saving).toBe(true);
  expect(session.get().live).toBe("running");
});
