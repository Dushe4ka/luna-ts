import { afterEach, expect, test } from "bun:test";
import { type LunaClient, ServerError } from "@luna/client";
import type { QueueAction, TurnEvent } from "@luna/protocol";
import { act, renderHook } from "@testing-library/react";
import { useOrbBridge } from "../../src/renderer/src/orb/useOrbBridge.ts";
import { useOrbChat } from "../../src/renderer/src/orb/useOrbChat.ts";
import type { ProjectsApi } from "../../src/renderer/src/state/projects.ts";
import { SessionCache, sessionKey } from "../../src/renderer/src/state/session-cache.ts";
import type { LunaBridge } from "../../src/shared/bridge.ts";
import type { OrbCommand, OrbEvent } from "../../src/shared/orb.ts";
import { withDom } from "./setup.ts";

withDom();
const caches: SessionCache[] = [];
afterEach(() => {
  for (const cache of caches.splice(0)) cache.dispose();
});

function mount(overrides: Record<string, unknown> = {}) {
  const created: string[] = [];
  const opened: string[] = [];
  const sent: { id: string; text: string; options: unknown }[] = [];
  const cancelled: string[] = [];
  const removed: string[] = [];
  const client = {
    createSession: async (dir: string) => {
      created.push(dir);
      return `orb-${created.length}`;
    },
    createPersonalSession: async () => ({ id: "mine", workdir: "/personal" }),
    history: async () => [],
    async *attach(_id: string, { signal }: { signal: AbortSignal }) {
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
    },
    async *send(id: string, text: string, options: unknown) {
      sent.push({ id, text, options });
      yield { event: "text_delta", text: "Ответ " };
      yield { event: "text_delta", text };
    },
    getSubmission: async () => ({ status: "accepted" }),
    cancel: async (id: string) => {
      cancelled.push(id);
    },
    deleteDraftMaterial: async (_id: string, id: string) => {
      removed.push(id);
    },
    ...overrides,
  } as unknown as LunaClient;
  const sessions = new SessionCache(client, {
    scheduler: {
      schedule(fn) {
        queueMicrotask(fn);
        return () => {};
      },
    },
  });
  caches.push(sessions);
  const projects = {
    selected: "/site",
    selectedItem: { key: "/site", kind: "project", workdir: "/site", exists: true },
    openedTask: { id: "main", workdir: "/site" },
    tasks: [],
    sessions: {},
    isReadOnly: () => false,
    openTask: (id: string) => opened.push(id),
    openPersonal: ({ id }: { id: string }) => opened.push(id),
    select: (key: string) => opened.push(key),
  } as unknown as ProjectsApi;
  const { result, rerender } = renderHook(() =>
    useOrbChat({ client, sessions, projects: { ...projects } }),
  );
  async function send(text: string, files: File[] = []) {
    let accepted = false;
    await act(async () => {
      accepted = await result.current.send(text, files);
    });
    return accepted;
  }
  return { result, rerender, projects, sessions, created, opened, sent, cancelled, removed, send };
}

test("своя задача, общий кэш и продолжение диалога без переключения Мастерской", async () => {
  const h = mount();
  expect(await h.send("   ")).toBe(false);
  expect(await h.send("раз")).toBe(true);
  expect(h.result.current).toMatchObject({ taskId: "orb-1", status: "done", answer: "Ответ раз" });
  expect(await h.send("два")).toBe(true);
  expect(h.created).toEqual(["/site"]);
  expect(h.sent.map((m) => m.id)).toEqual(["orb-1", "orb-1"]);
  expect(h.result.current.answer).toBe("Ответ два");
  expect(h.sessions.peek(sessionKey("orb-1", "/site"))?.getSnapshot().items).toHaveLength(4);
  await act(async () => h.result.current.newTask());
  expect(h.result.current).toMatchObject({ taskId: "orb-2", status: "idle", answer: "" });
  expect(h.opened).toEqual([]);
  act(() => h.result.current.openTask());
  expect(h.opened).toEqual([]);
  h.projects.tasks = [{ id: "orb-2", workdir: "/site", title: "", status: "idle", updated: 0 }];
  h.rerender();
  expect(h.opened).toEqual(["orb-2"]);
});

test("отправка одного файла после обработки с идентификатором сообщения", async () => {
  const file = new File(["abc"], "note.md");
  const uploads: unknown[] = [];
  const material = { sessionId: "orb-1", id: "m1", status: "ready" };
  const h = mount({
    uploadMaterial: async (id: string, f: File) => {
      uploads.push([id, f]);
      return { ...material, status: "processing" };
    },
    getMaterial: async () => material,
  });
  expect(await h.send("", [file])).toBe(true);
  expect(uploads).toEqual([["orb-1", file]]);
  expect(h.sent[0]).toMatchObject({
    id: "orb-1",
    text: "",
    options: { materialIds: ["m1"], clientMessageId: expect.any(String) },
  });
  expect(h.sessions.peek(sessionKey("orb-1", "/site"))?.getSnapshot().items[0]).toMatchObject({
    materials: [material],
  });
});

test("не отправляет текст без неудачного вложения, очищает черновик на сервере", async () => {
  const h = mount({
    uploadMaterial: async (_id: string, file: File) =>
      file.name === "ok.txt"
        ? { id: "first", status: "ready" }
        : { id: "broken", status: "failed" },
  });
  expect(await h.send("текст", [new File(["a"], "ok.txt"), new File(["a"], "bad.exe")])).toBe(
    false,
  );
  expect(h.created).toEqual([]);
  expect(await h.send("текст", [new File(["a"], "ok.txt"), new File(["a"], "bad.pdf")])).toBe(
    false,
  );
  expect(h.result.current.status).toBe("error");
  expect(h.sent).toEqual([]);
  expect(h.removed).toEqual(["broken", "first"]);
});

test("мини ставит вторую реплику в очередь своего чата, пока первая ещё поступает", async () => {
  const finish = Promise.withResolvers<void>();
  const actions: unknown[] = [];
  const h = mount({
    async *send() {
      yield { event: "text_delta", text: "Начало" };
      await finish.promise;
    },
    messageQueue: async (sessionId: string) => ({
      sessionId,
      paused: false,
      mode: "queue",
      items: [],
    }),
    queueAction: async (sessionId: string, a: unknown) => {
      actions.push([sessionId, a]);
      return { sessionId, paused: false, mode: "queue", items: [] };
    },
  });
  try {
    expect(await h.send("начинай")).toBe(true);
    expect(await h.send("  и ещё  ")).toBe(true);
    await act(async () => {
      expect(await h.result.current.send("сейчас", [], true)).toBe(true);
    });
    expect(actions).toMatchObject([
      [
        "orb-1",
        { action: "send", source: "orb", body: { workdir: "/site", content: "  и ещё  " } },
      ],
      ["orb-1", { action: "send", source: "orb", now: true, body: { content: "сейчас" } }],
    ]);
    expect(h.cancelled).toEqual([]);
  } finally {
    await act(async () => finish.resolve());
  }
});

test("мини отклоняет В очередь из IPC, если за время чтения файла включилось прерывание", async () => {
  const actions: QueueAction[] = [];
  const replies: OrbCommand[] = [];
  const queue = { sessionId: "orb-1", mode: "interrupt", paused: false, items: [] };
  const h = mount({
    messageQueue: async () => queue,
    queueAction: async (_id: string, action: QueueAction) => {
      actions.push(action);
      return queue;
    },
    uploadMaterial: async (sessionId: string) => ({ sessionId, id: "m", status: "ready" }),
  });
  h.projects.sessions = {
    "/site": [{ id: "orb-1", workdir: "/site", title: "", status: "running", updated: 1 }],
  };
  let receive: (event: OrbEvent) => void = () => {};
  const bridge = {
    onOrb(cb: typeof receive) {
      receive = cb;
      return () => {};
    },
    orbCommand(command: OrbCommand) {
      replies.push(command);
    },
  } as LunaBridge;
  renderHook(() =>
    useOrbBridge(bridge, {
      client: h.sessions.client,
      sessions: h.sessions,
      projects: h.projects,
    }),
  );
  await act(async () => receive({ type: "new" }));
  const send = (expectedMode: "queue" | "interrupt") =>
    receive({
      type: "send",
      sessionId: "orb-1",
      id: expectedMode,
      expectedMode,
      text: "ещё",
      attachments: [{ name: "note.txt", bytes: new ArrayBuffer(1) }],
    });
  await act(async () => send("queue"));
  expect(replies).toContainEqual({ type: "accepted", id: "queue", ok: false });
  expect(actions).toEqual([]);
  expect(h.sent).toEqual([]);
  await act(async () => send("interrupt"));
  expect(replies).toContainEqual({ type: "accepted", id: "interrupt", ok: true });
  expect(actions).toHaveLength(1);
});

test("мини сверяет потерянное подтверждение очереди с прежним ключом и вложениями", async () => {
  const actions: QueueAction[] = [];
  const checked: string[] = [];
  let uploads = 0;
  const snapshot = { sessionId: "orb-1", mode: "queue", paused: true, items: [] };
  const h = mount({
    uploadMaterial: async (sessionId: string) => ({
      sessionId,
      id: String(++uploads),
      status: "ready",
    }),
    messageQueue: async () => ({ ...snapshot }),
    queueAction: async (_id: string, action: QueueAction) => {
      actions.push(action);
      if (actions.length === 1) throw new Error("ответ потерян после записи");
      return { ...snapshot };
    },
    getSubmission: async (_id: string, key: string) => {
      checked.push(key);
      throw new ServerError("ещё нет хода", { status: 404 });
    },
  });
  await act(async () => h.result.current.newTask());
  expect(await h.send("текст", files())).toBe(false);
  expect(h.removed).toEqual([]);
  snapshot.paused = false;
  await act(async () => h.result.current.queue.store?.refresh());
  expect(await h.send("текст", files())).toBe(true);
  expect(actions).toHaveLength(2);
  expect(actions[0]).toMatchObject({
    action: "send",
    source: "orb",
    requestId: checked[0],
    body: { material_ids: ["1", "2"], client_message_id: checked[0] },
  });
  expect(actions[1]).toEqual(actions[0]);
  expect(uploads).toBe(2);
  expect(h.sent).toEqual([]);
  expect(h.removed).toEqual([]);
});

test("мини после повреждённого ответа 200 сверяет приём и не отправляет второй раз", async () => {
  const requests: QueueAction[] = [];
  const checked: string[] = [];
  const h = mount({
    uploadMaterial: async (sessionId: string, file: File) => ({
      sessionId,
      id: file.name,
      status: "ready",
    }),
    messageQueue: async (sessionId: string) => ({
      sessionId,
      mode: "queue",
      paused: true,
      items: [],
    }),
    queueAction: async (_id: string, action: QueueAction) => {
      requests.push(action);
      throw new ServerError("malformed answer", { status: 200 });
    },
    getSubmission: async (_id: string, key: string) => {
      checked.push(key);
      return { status: "accepted" };
    },
  });
  await act(async () => h.result.current.newTask());
  expect(await h.send("запрос", files())).toBe(false);
  expect(await h.send("запрос", files())).toBe(true);
  expect(checked).toHaveLength(1);
  expect(requests).toMatchObject([{ action: "send", requestId: checked[0] }]);
  expect(h.removed).toEqual([]);
  expect(h.sent).toEqual([]);
});

test("мини видит быстрый ход done → done и не перечитывает историю по той же метке", async () => {
  let reads = 0;
  const h = mount({
    history: async () => [{ role: "assistant", content: `Ответ ${++reads}` }],
  });
  const row = {
    id: "orb-1",
    workdir: "/site",
    title: "",
    status: "done" as const,
    updated: 1,
    noticeRunId: "one",
    queueRevision: 0,
  };
  h.projects.sessions = { "/site": [row] };
  await act(async () => h.result.current.newTask());
  expect(h.result.current.answer).toBe("Ответ 1");
  row.noticeRunId = "two";
  await act(async () => h.rerender());
  expect(h.result.current.answer).toBe("Ответ 2");
  row.queueRevision++;
  await act(async () => h.rerender());
  expect(reads).toBe(2);
});

test("показывает поток и ожидание решения, останавливает только ход сферы", async () => {
  let finish = () => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const h = mount({
    async *send() {
      yield { event: "text_delta", text: "Начало" };
      await gate;
      yield { event: "cancelled" };
    },
  });
  expect(await h.send("работай")).toBe(true);
  expect(h.result.current).toMatchObject({ answer: "Начало", status: "working" });
  expect(await h.send("повтор")).toBe(false);
  await act(async () => {
    h.sessions.peek(sessionKey("orb-1", "/site"))?.apply({
      event: "approval_needed",
      value: {
        action_requests: [
          { call_id: "a", name: "edit_file", args: {}, description: "", suggested_rule: "" },
        ],
      },
    } as TurnEvent);
  });
  expect(h.result.current.status).toBe("waiting");
  await act(async () => {
    await h.result.current.stop();
    finish();
  });
  expect(h.cancelled).toEqual(["orb-1"]);
  expect(h.opened).toEqual([]);
  expect(h.result.current.status).not.toBe("working");
});

test("история прерванной фоновой сессии не выдаёт частичный ответ за успех", async () => {
  const h = mount({
    history: async () => [
      { role: "user", content: "работай" },
      { role: "assistant", content: "Оборванный ответ" },
      { role: "notice", level: "dim", text: "фоновая сессия «поиск» прервана" },
    ],
  });
  await act(async () => {
    await h.result.current.newTask();
  });
  const store = h.sessions.peek(sessionKey("orb-1", "/site"));
  expect(store?.getSnapshot().items).toHaveLength(3);
  expect(h.result.current.status).toBe("idle");
  expect(h.result.current.answer).toContain("прервана");
  expect(h.result.current.answer).not.toContain("Оборванный ответ");
});

test("отмена остаётся видна после завершения фоновой задачи до нового хода", async () => {
  const h = mount({
    async *send() {
      yield { event: "text_delta", text: "Оборванный ответ" };
      yield { event: "cancelled" };
    },
  });
  await h.send("работай");
  const store = h.sessions.peek(sessionKey("orb-1", "/site"));
  await act(async () => {
    store?.apply({ event: "background_done", handle: "task", ok: true, summary: "" });
  });
  expect(h.result.current.status).toBe("idle");
  expect(h.result.current.answer).toContain("отменён");
  expect(h.result.current.answer).not.toContain("Оборванный ответ");
  await act(async () => {
    store?.append({ kind: "user", text: "Дальше" });
  });
  expect(h.result.current.answer).toBe("");
});

test("не повторяет запрос, если подтверждение пришло после обрыва", async () => {
  let checked = 0;
  let sends = 0;
  const h = mount({
    uploadMaterial: async (_id: string, file: File) => ({
      id: file.name,
      sessionId: "orb-1",
      status: "ready",
    }),
    async *send() {
      sends++;
      yield { event: "turn_started" };
    },
    getSubmission: async () => ({ status: ++checked === 1 ? "reserved" : "accepted" }),
  });
  expect(await h.send("запрос", files())).toBe(false);
  expect(h.result.current.status).toBe("error");
  expect(await h.send("запрос", files())).toBe(true);
  expect(sends).toBe(1);
  expect(h.removed).toEqual([]);
});

test("при переходе в Личное следующий запрос создаёт отдельную личную задачу", async () => {
  const h = mount();
  await h.send("проект");
  h.projects.selected = "personal";
  h.projects.selectedItem = {
    key: "personal",
    kind: "personal",
    workdir: null,
    exists: true,
    name: "Личное",
    waiting: 0,
    running: false,
  };
  h.rerender();
  expect(await h.send("личное")).toBe(true);
  expect(h.sent.map((m) => m.id)).toEqual(["orb-1", "mine"]);
  expect(h.opened).toEqual([]);
  h.result.current.openTask();
  expect(h.opened).toEqual(["mine"]);
});

test("отмена загрузки не запускает ход и не отменяет открытую задачу", async () => {
  let started = () => {};
  const uploading = new Promise<void>((resolve) => {
    started = resolve;
  });
  const aborted: string[] = [];
  const h = mount({
    uploadMaterial: async (_id: string, file: File, _request: string, signal: AbortSignal) =>
      file.name === "photo.png"
        ? { id: "ready", status: "ready" }
        : new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("abort")), { once: true });
            started();
          }),
    cancelMaterialUpload: async (id: string) => {
      aborted.push(id);
    },
  });
  await act(async () => {
    const result = h.result.current.send("текст", files());
    await uploading;
    await h.result.current.stop();
    expect(await result).toBe(false);
  });
  expect(h.sent).toEqual([]);
  expect(h.cancelled).toEqual([]);
  expect(aborted).toEqual(["orb-1"]);
  expect(h.removed).toEqual(["ready"]);
  expect(h.result.current.status).toBe("idle");
});

test("фоновая отправка сохраняет текущий ход основного чата", async () => {
  let finish = () => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const h = mount({
    async *send(id: string) {
      yield { event: "text_delta", text: id };
      if (id === "main") await gate;
    },
  });
  const main = h.sessions.open("main", "/site", false);
  await h.sessions.whenLoaded(main);
  const running = main.send("длинный запрос");
  expect(await h.send("быстрый запрос")).toBe(true);
  expect(h.sessions.peek(sessionKey("main", "/site"))).toBe(main);
  expect(main.getSnapshot().busy).toBe(true);
  expect(h.result.current.answer).toBe("orb-1");
  expect(h.opened).toEqual([]);
  finish();
  await running;
  expect(main.getSnapshot().items.at(-1)).toMatchObject({ kind: "assistant", text: "main" });
});

test("ошибка после приёма сообщения остаётся видна в панели", async () => {
  const h = mount({
    async *send() {
      yield { event: "text_delta", text: "Начало" };
      yield { event: "error", message: "Ошибка модели" };
    },
  });
  expect(await h.send("запрос")).toBe(true);
  expect(h.result.current).toMatchObject({ status: "error", answer: "Ошибка модели" });
});

test("на новом профиле без выбранного проекта первый запрос попадает в Личное", async () => {
  const h = mount();
  h.projects.selected = null;
  h.projects.selectedItem = null;
  h.projects.openedTask = null;
  h.projects.rail = [
    {
      key: "personal",
      kind: "personal",
      workdir: null,
      exists: true,
      name: "Личное",
      waiting: 0,
      running: false,
    },
  ];
  h.rerender();
  expect(await h.send("первый запрос")).toBe(true);
  expect(h.result.current.taskId).toBe("mine");
  expect(h.sent[0]).toMatchObject({
    id: "mine",
    text: "первый запрос",
    options: { workdir: "/personal" },
  });
  expect(h.created).toEqual([]);
  expect(h.opened).toEqual([]);
  h.result.current.openTask();
  expect(h.opened).toEqual(["mine"]);
});

function files() {
  return [new File(["abc"], "photo.png"), new File(["def"], "note.txt")];
}

test("все вложения идут одним сообщением в порядке выбора", async () => {
  const h = mount({
    uploadMaterial: async (sessionId: string, file: File) => ({
      sessionId,
      id: file.name,
      status: "ready",
    }),
  });
  expect(await h.send("сравни", files())).toBe(true);
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0]).toMatchObject({
    text: "сравни",
    options: { materialIds: ["photo.png", "note.txt"] },
  });
  expect(h.sessions.peek(sessionKey("orb-1", "/site"))?.getSnapshot().items[0]).toMatchObject({
    materials: [{ id: "photo.png" }, { id: "note.txt" }],
  });
});

for (const change of ["порядок", "содержимое", "количество"]) {
  test(`после подтверждения отправляет новый набор, если изменились ${change}`, async () => {
    let sends = 0;
    let checked = 0;
    const h = mount({
      uploadMaterial: async (sessionId: string, file: File) => ({
        sessionId,
        id: file.name,
        status: "ready",
      }),
      async *send() {
        sends++;
        yield { event: "turn_started" };
      },
      getSubmission: async () => ({ status: ++checked === 1 ? "reserved" : "accepted" }),
    });
    expect(await h.send("", files())).toBe(false);
    const next = files();
    if (change === "порядок") next.reverse();
    if (change === "содержимое") next[1] = new File(["xyz"], "note.txt");
    if (change === "количество") next.pop();
    expect(await h.send("", next)).toBe(true);
    expect(sends).toBe(2);
    expect(h.removed).toEqual([]);
  });
}

test("не удаляет неподтверждённые вложения, после прерывания очищает все и загружает заново", async () => {
  let count = 0;
  let checked = 0;
  const h = mount({
    uploadMaterial: async (sessionId: string) => ({
      sessionId,
      id: String(++count),
      status: "ready",
    }),
    async *send() {
      yield { event: "turn_started" };
    },
    getSubmission: async () => ({
      status: ["reserved", "reserved", "interrupted", "interrupted"][checked++],
    }),
  });
  expect(await h.send("", files())).toBe(false);
  expect(await h.send("", files())).toBe(false);
  expect(h.removed).toEqual([]);
  expect(count).toBe(2);
  expect(await h.send("", files())).toBe(false);
  expect(h.removed).toEqual(["1", "2", "3", "4"]);
  expect(count).toBe(4);
});

const leadCard = (id: string, name: string) => ({
  record: { ref: { scope: "builtin", id }, revision: "rev", spec: { name } },
  reviewId: `${id}-review`,
  blocked: [],
  missing: [],
});
const reviewer = leadCard("reviewer", "Ревьюер"),
  analyst = leadCard("analyst", "Аналитик");
test("выбор профиля не создаёт пустой чат, следующий ответ не меняет предыдущего автора", async () => {
  const created: unknown[] = [];
  const applied: unknown[] = [];
  const h = mount({
    profiles: async () => ({ cards: [reviewer, analyst] }),
    createSession: async (_dir: string, opts: unknown) => {
      created.push(opts);
      return "orb-1";
    },
    applyProfile: async (...args: unknown[]) => {
      applied.push(args);
      return analyst;
    },
    async *send() {
      yield {
        event: "turn_started",
        turn_id: "t",
        author: { ref: reviewer.record.ref, name: "Ревьюер" },
      };
      yield { event: "text_delta", text: "Проверено" };
    },
  });
  async function select(index: number) {
    const menu = await h.result.current.profiles();
    if (!("options" in menu)) throw Error("Не удалось открыть список");
    const key = menu.options[index]?.key;
    expect(key).toBeTruthy();
    await act(async () => {
      expect(await h.result.current.profiles(key)).toEqual({ applied: true });
    });
  }
  await select(0);
  expect(created).toHaveLength(0);
  expect(await h.send("ревью")).toBe(true);
  expect(created).toEqual([
    { profile: { ref: reviewer.record.ref, revision: "rev", reviewId: reviewer.reviewId } },
  ]);
  await select(1);
  expect(applied).toEqual([
    [
      "orb-1",
      { ref: analyst.record.ref, revision: "rev", reviewId: analyst.reviewId },
      reviewer.reviewId,
    ],
  ]);
  expect(h.result.current.speakers).toMatchObject({
    lead: { name: "Аналитик" },
    author: { name: "Ревьюер" },
  });
  expect(h.result.current.answer).toBe("Проверено");
});
test("панель не переносит выбор в другой проект и отправляет ожидаемую привязку", async () => {
  const h = mount({ profiles: async () => ({ cards: [reviewer] }) });
  const list = await h.result.current.profiles();
  if (!("options" in list)) throw Error("Нет списка");
  const key = list.options[0]?.key;
  if (!h.projects.selectedItem) throw Error("Нет проекта");
  h.projects.selectedItem = { ...h.projects.selectedItem, key: "/docs", workdir: "/docs" };
  h.rerender();
  expect(await h.result.current.profiles(key)).toHaveProperty("error");
  expect(await h.send("вопрос")).toBe(true);
  expect(h.sent[0]?.options).toMatchObject({ expectedProfile: null });
});

test("мини не передаёт историю другому профилю без подтверждения в полном чате", async () => {
  const h = mount({
    profiles: async () => ({ cards: [analyst] }),
    applyProfile: async () => {
      throw new ServerError("confirm", { status: 409, code: "profile_confirm_history" });
    },
  });
  expect(await h.send("вопрос")).toBe(true);
  const menu = await h.result.current.profiles();
  if (!("options" in menu) || !menu.options[0]) throw Error("Нет профиля");
  const result = await h.result.current.profiles(menu.options[0].key);
  expect(result).toMatchObject({ openChat: true });
  expect(h.result.current.speakers.lead.name).toBe("Основной");
  expect(h.sent).toHaveLength(1);
  expect(h.created).toHaveLength(1);
});
