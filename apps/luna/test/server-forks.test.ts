import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AbsPath, Session, toAbsPath } from "@luna/core";
import {
  assistantMessage,
  ConversationFork,
  type Material,
  text,
  userMessage,
} from "@luna/protocol";
import { builtins } from "../src/profiles/presets.ts";
import { resolveProfile } from "../src/profiles/resolve.ts";
import { type LunaApp, shutdown } from "../src/server/app.ts";
import { SessionDeleting } from "../src/server/runtime.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

let tmp: string;
let root: AbsPath;
let app: LunaApp;
let source: Session;
let built: string[];
let trusted: boolean;

beforeEach(() => {
  const fixture = makeEnv("fork-");
  tmp = fixture.tmp;
  root = toAbsPath(join(tmp, "project"));
  mkdirSync(root);
  trusted = true;
  built = [];
  app = makeApp(fixture.env, { built, trustCheck: () => trusted });
  source = Session.create(app.state.log, root, { title: "Родитель" });
});

afterEach(async () => {
  await shutdown(app);
  cleanup(tmp);
});

function post(id: string, body: unknown, route = "fork") {
  return app.request(`/sessions/${id}/${route}`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function fork(turnId: string, mode: "branch" | "edit", id = source.id, title?: string) {
  const response = await post(id, { workdir: root, turnId, mode, title });
  expect(response.status).toBe(200);
  return ConversationFork.parse(await response.json());
}

function turn(turnId: string, question = turnId, session = source, files: Material[] = []) {
  session.append("turn_started", { turn_id: turnId });
  const message = userMessage(question);
  if (files.length) {
    const store = app.state.materials;
    const ids = files.map((item) => item.id);
    store.reserveSubmission(session.id, turnId, turnId, ids, turnId);
    session.appendSubmission(message, userMessage("приватный контекст"), files, () =>
      store.acceptSubmission(session.id, turnId, turnId),
    );
  } else session.append("user", { message });
  session.append("assistant", { message: assistantMessage([text(`ответ ${turnId}`)]) });
  return session.append("turn_done", { turn_id: turnId });
}

async function upload(name: string) {
  const store = app.state.materials;
  const { id } = await store.upload(
    source.id,
    {
      displayName: name,
      mediaType: "text/plain",
      requestId: crypto.randomUUID(),
    },
    (async function* () {
      yield Buffer.from(name);
    })(),
  );
  store.finishExtraction(source.id, id, [{ locator: "text", text: name }]);
  const file = store.get(source.id, id);
  if (!file) throw new Error(name);
  return file;
}

test("branch копирует ровно по turn_done, без следующих событий", async () => {
  const end = turn("first", "  Первый\n вопрос ");
  source.append("run_done", { text: "позднее уведомление" });
  turn("future", "не копировать");
  const original = source.records();
  const changes: unknown[] = [];
  app.state.status.subscribe((event) => changes.push(event));
  const child = await fork("first", "branch");
  expect(child).toEqual({
    id: child.id,
    expectedProfile: null,
    title: "Первый вопрос",
    thread: { rootId: source.id, chatId: child.id, parentId: source.id, forkTurnId: "first" },
  });
  expect(app.state.log.info(child.id)).toMatchObject({
    parentId: source.id,
    forkSeq: end,
    meta: { kind: "fork", thread: child.thread },
  });
  expect(app.state.log.records(child.id).map(({ type, payload }) => [type, payload])).toEqual(
    original.slice(0, end).map(({ type, payload }) => [type, payload]),
  );
  expect(changes).toMatchObject([
    { event: "session_status", session: { id: child.id, thread: child.thread } },
  ]);
  expect(source.records()).toEqual(original);
  expect(source.title).toBe("Родитель");
  expect(built).toEqual([]);
});

test("первое принятое сообщение даёт имя ветке один раз, ручное название сохраняется", async () => {
  turn("start");
  const { log } = app.state;
  const branch = await fork("start", "branch");
  const response = await post(
    branch.id,
    {
      workdir: root,
      expected_profile: null,
      client_message_id: crypto.randomUUID(),
      content: "Первое\n   уточнение",
    },
    "messages",
  );
  expect(await response.text()).toContain("turn_done");
  const session = Session.open(log, branch.id);
  expect(session.title).toBe("Первое уточнение");
  turn("later", "другой вопрос", session);
  expect(session.title).toBe("Первое уточнение");
  const custom = await fork("start", "branch", source.id, "  Своя тема  ");
  expect(custom.title).toBe("Своя тема");
  turn("next", "другой", Session.open(log, custom.id));
  expect(log.info(custom.id)?.title).toBe("Своя тема");
  const renamed = await fork("start", "branch");
  log.setTitle(renamed.id, "переименовано");
  turn("next", "другой", Session.open(log, renamed.id));
  expect(log.info(renamed.id)?.title).toBe("переименовано");
});

test("edit сохраняет ветку и точную версию, индекс учитывает /undo и компакцию", async () => {
  const { log } = app.state;
  const cutoff = turn("one");
  turn("hidden");
  source.append("rewound", { turn_id: "hidden" });
  source.append("compacted", { upto_seq: cutoff, summary: "первый" });
  const before = source.records().length;
  turn("replace");
  const branch = await fork("replace", "branch", source.id, "Ветка");
  const edit = await fork("replace", "edit", branch.id);
  expect(edit.thread).toEqual({
    ...branch.thread,
    editParentId: branch.id,
    editTurnId: "replace",
    editIndex: 1,
    editPending: true,
  });
  expect(edit.title).toBe("Ветка");
  expect(log.records(edit.id)).toHaveLength(before);
  expect(log.info(edit.id)?.forkSeq).toBe(before);
  expect(JSON.stringify(log.records(edit.id))).not.toContain("replace");
  turn("fixed", "исправлено", Session.open(log, edit.id));
  const again = await fork("fixed", "edit", edit.id);
  expect(again.thread).toEqual({ ...edit.thread, editParentId: edit.id, editTurnId: "fixed" });
  const nested = await fork("fixed", "branch", edit.id);
  expect(nested.thread).toEqual({
    rootId: source.id,
    chatId: nested.id,
    parentId: edit.id,
    forkTurnId: "fixed",
  });
  expect((await fork("one", "branch")).title).toBe("one");
  expect(built).toEqual([]);
});

test("первая правка скрыта до принятия, откат и отмена до user сохраняют editPending", async () => {
  turn("first");
  const { log, status } = app.state;
  const edit = await fork("first", "edit");
  expect(log.info(edit.id)?.forkSeq).toBe(0);
  expect(log.records(edit.id)).toEqual([]);
  expect(edit.thread.editIndex).toBe(0);
  expect(edit.thread.chatId).toBe(source.id);
  expect(status.row(edit.id)).toBeNull();
  const session = Session.open(log, edit.id);
  session.append("turn_started", { turn_id: "cancelled" });
  session.append("cancelled", { turn_id: "cancelled" });
  expect(() =>
    session.appendSubmission(userMessage("нет"), userMessage("нет"), [], () => {
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  await Promise.resolve();
  expect(log.info(edit.id)?.meta.thread).toEqual(edit.thread);
  expect(status.row(edit.id)).toBeNull();
  const updates: string[] = [];
  status.subscribe((event) => {
    if (event.event === "session_status" && event.session.id === edit.id)
      updates.push(event.session.status);
  });
  const response = await post(
    edit.id,
    {
      workdir: root,
      content: "исправленный",
      client_message_id: crypto.randomUUID(),
      expected_profile: edit.expectedProfile,
    },
    "messages",
  );
  expect(await response.text()).toContain("turn_done");
  expect(updates).toContain("running");
  expect(status.row(edit.id)?.thread?.editPending).toBeUndefined();
  expect(status.row(edit.id)?.thread?.editIndex).toBe(0);
});

test("редактирование из форка возвращает новые черновики в исходном порядке без отправки", async () => {
  const { log, materials } = app.state;
  const before = await upload("ранее.txt");
  const a = await upload("а.txt");
  const b = await upload("б.txt");
  const future = await upload("позже.txt");
  await upload("личный черновик");
  turn("history", "вопрос", source, [before]);
  turn("selected", "", source, [b, a]);
  turn("future", "позже", source, [future]);
  const branch = await fork("selected", "branch");
  expect(
    materials
      .list(branch.id)
      .inputs.map((m) => m.id)
      .sort(),
  ).toEqual([before.id, a.id, b.id].sort());
  const edit = await fork("selected", "edit", branch.id);
  const drafts = edit.materials ?? [];
  expect(drafts.map((m) => m.displayName)).toEqual([b.displayName, a.displayName]);
  expect(materials.list(edit.id)).toMatchObject({
    draft: drafts,
    inputs: [{ id: before.id }],
    results: [],
  });
  expect(
    materials.resolveAttachments(
      edit.id,
      drafts.map((m) => m.id),
    ),
  ).toEqual(drafts);
  expect(materials.get(edit.id, b.id)).toBeNull();
  expect(materials.get(edit.id, future.id)).toBeNull();
  expect(built).toEqual([]);
  expect(log.delete(branch.id)).toBe(true);
  expect(log.delete(source.id)).toBe(true);
  for (const draft of drafts) {
    expect(draft).toMatchObject({ sessionId: edit.id, status: "ready", kind: "input" });
    expect(materials.isAcceptedInput(edit.id, draft.id)).toBe(false);
    expect(await materials.content(edit.id, draft.id).file.text()).toBe(draft.displayName);
    expect(await materials.readIndex(edit.id, draft.id)).toEqual([
      { locator: "text", text: draft.displayName },
    ]);
  }
  const response = await post(
    edit.id,
    {
      workdir: root,
      content: "новый вопрос",
      client_message_id: crypto.randomUUID(),
      material_ids: drafts.map((m) => m.id),
    },
    "messages",
  );
  expect(await response.text()).toContain("turn_done");
  expect(materials.list(edit.id).draft).toEqual([]);
});

test("неизвестный, скрытый, пустой и незавершённый ход не дают ветку", async () => {
  const request = (turnId: string, mode = "branch") =>
    post(source.id, { workdir: root, turnId, mode });
  turn("undone");
  source.append("rewound", { turn_id: "undone" });
  turn("empty", "");
  for (const type of ["cancelled", "turn_error"] as const) {
    source.append("turn_started", { turn_id: type });
    source.append("user", { message: userMessage("не закончен") });
    source.append(type, { turn_id: type });
  }
  source.append("turn_started", { turn_id: "interrupted" });
  source.append("user", { message: userMessage("до сбоя") });
  turn("next");
  source.append("turn_done", { turn_id: "interrupted" });
  for (const id of ["unknown", "undone", "empty", "cancelled", "turn_error", "interrupted"])
    expect((await request(id)).status).toBe(404);
  expect((await request("undone", "edit")).status).toBe(404);
  expect(app.state.log.children(source.id)).toEqual([]);
  source.append("restored", { turn_id: "undone" });
  expect((await request("undone")).status).toBe(200);
});

test("проверки тела, токена, рабочего каталога и прав на исходную сессию до загрузки", async () => {
  const { log, runtimes } = app.state;
  turn("first");
  const body = { workdir: root, turnId: "first", mode: "branch" };
  expect(
    (
      await app.request(`/sessions/${source.id}/fork`, {
        method: "POST",
        body: JSON.stringify(body),
      })
    ).status,
  ).toBe(401);
  for (const invalid of [
    null,
    [],
    {},
    { ...body, mode: "other" },
    { ...body, turnId: " " },
    { ...body, workdir: "." },
    ...[" ", "a\nb", "я".repeat(121), 12].map((title) => ({ ...body, title })),
  ])
    expect((await post(source.id, invalid)).status).toBe(400);
  expect((await post(source.id, { ...body, workdir: tmp })).status).toBe(400);
  expect((await post("absent", body)).status).toBe(404);
  expect(log.info("absent")).toBeNull();
  const sub = log.create(root, { parentId: source.id, meta: { kind: "subagent" } });
  expect((await post(sub, body)).status).toBe(404);
  trusted = false;
  expect((await post(source.id, body)).status).toBe(403);
  expect(runtimes.all()).toEqual([]);
  expect(log.list()).toHaveLength(2);
});

test("не создаёт копию во время блокировки, ревью, завершения, удаления или фоновой работы", async () => {
  turn("first");
  const { runtimes, reviewing, log } = app.state;
  const id = source.id;
  const rt = await runtimes.get(id, root);
  const check = async () => {
    const response = await post(id, { workdir: root, turnId: "first", mode: "branch" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "session_busy" });
  };
  await rt.lock.run(check);
  reviewing.set(root, root);
  await check();
  reviewing.clear();
  for (const set of [runtimes.finishing, runtimes.deleting]) {
    set.add(id);
    await check();
    set.delete(id);
  }
  const task = Promise.withResolvers<void>();
  rt.background.start("test", () => task.promise, { session: rt.session, owner: rt });
  try {
    await check();
  } finally {
    task.resolve();
    await rt.background.settled(rt);
  }
  expect(log.children(id)).toEqual([]);
});

test("корзина недоступна через HTTP и прямо через RuntimeRegistry, включая кэш", async () => {
  turn("first");
  const { runtimes, log } = app.state;
  const child = await fork("first", "branch");
  await runtimes.get(child.id, root);
  log.setMeta(child.id, { thread: { ...child.thread, deletedAt: Date.now() } });
  await expect(runtimes.get(child.id, root)).rejects.toBeInstanceOf(SessionDeleting);
  await runtimes.drop(child.id);
  await expect(runtimes.get(child.id, root)).rejects.toBeInstanceOf(SessionDeleting);
  expect((await post(child.id, { workdir: root, turnId: "first", mode: "edit" })).status).toBe(404);
});

test("профиль и права берутся из родителя, ожидаемый reviewId защищает отправку", async () => {
  const { runtimes, log } = app.state;
  runtimes.configure(source.id, root, { model: "local", provider: "ollama", access: "ask" });
  const parent = await runtimes.get(source.id, root);
  const record = builtins().find((r) => r.ref.id === "reviewer");
  if (!record) throw new Error("reviewer");
  const { card, recipientIds } = resolveProfile(record, parent.profileContext());
  await parent.bindProfile({ version: 1, record, reviewId: card.reviewId }, recipientIds);
  parent.setPlan(true);
  parent.state.pinned.add("private.txt");
  parent.state.pendingDiagnostics = "private";
  turn("first");
  const body = {
    workdir: root,
    mode: "edit",
    turnId: "first",
    access: "full",
    provider: "foreign",
    profile: null,
  };
  const edit = ConversationFork.parse(await (await post(source.id, body)).json());
  expect(edit.expectedProfile).toBe(card.reviewId);
  const child = await runtimes.get(edit.id, root);
  expect(child.binding()).toEqual(parent.binding());
  expect(child.state).toMatchObject({
    plan: true,
    model: "local",
    provider: "ollama",
    access: "ask",
    pendingDiagnostics: "",
  });
  expect(child.state.pinned.paths).toEqual([]);
  expect(log.info(edit.id)?.meta.profileRecipients).toEqual(
    log.info(source.id)?.meta.profileRecipients,
  );
  log.setMeta(edit.id, { leadProfile: undefined });
  const response = await post(
    edit.id,
    { workdir: root, content: "секрет", expected_profile: edit.expectedProfile },
    "messages",
  );
  expect(response.status).toBe(409);
  expect(log.records(edit.id)).toEqual([]);
  expect(built).toEqual([]);
  log.setMeta(source.id, { leadProfile: {} });
  expect((await post(source.id, body)).status).toBe(409);
});

test("Личное выделяет независимую папку материалов", async () => {
  const { log, runtimes, env } = app.state;
  env.LUNA_PERSONAL_DIR = root;
  turn("first");
  const parent = await runtimes.get(source.id, root);
  const path = parent.materialRoot();
  expect(path).toBeTruthy();
  const edit = await fork("first", "edit");
  expect(runtimes.store.materials(edit.id)).toBeNull();
  const child = await runtimes.get(edit.id, root);
  expect(child.profileContext().root).toBeNull();
  expect(child.materialRoot()).not.toBe(path);
  expect(runtimes.store.materials(source.id)).toBe(path);
  expect(log.info(child.id)?.meta.taskTree).toBeUndefined();
});

test("запрет read_attachment и ошибка копирования не оставляют веток, файлов и статусов", async () => {
  const { log, env, status } = app.state;
  const before = await upload("раннее.txt");
  const a = await upload("первый.txt");
  const b = await upload("второй.txt");
  turn("before", "вопрос", source, [before]);
  turn("edit", "заменить", source, [a, b]);
  const changes: unknown[] = [];
  status.subscribe((event) => changes.push(event));
  mkdirSync(join(root, ".luna"));
  const rules = join(root, ".luna", "permissions.toml");
  writeFileSync(rules, '[permissions]\ndeny = ["read_attachment:*"]\n');
  const body = { workdir: root, turnId: "edit", mode: "edit" };
  expect((await post(source.id, body)).status).toBe(403);
  unlinkSync(rules);
  const dir = `${env.LUNA_DB}.materials`;
  unlinkSync(join(dir, `${b.id}.json`));
  const files = readdirSync(dir).sort();
  const result = await post(source.id, body);
  expect(result.status).toBe(500);
  expect(await result.text()).not.toContain(dir);
  expect(readdirSync(dir).sort()).toEqual(files);
  expect(log.children(source.id)).toEqual([]);
  expect(changes).toEqual([]);
});

test("невозможно продолжить при сбое записи ограниченного доступа", async () => {
  const { log, runtimes } = app.state;
  turn("first");
  (await runtimes.get(source.id, root)).setAccess("ask");
  const save = spyOn(runtimes.store, "save").mockImplementation(() => {});
  try {
    expect((await post(source.id, { workdir: root, mode: "branch", turnId: "first" })).ok).toBe(
      false,
    );
    expect(log.children(source.id)).toEqual([]);
  } finally {
    save.mockRestore();
  }
});

test("подмена оригинала и ссылка на непринятый файл не попадают в черновик", async () => {
  const { log, materials } = app.state;
  const original = await upload("abc.txt");
  const draft = await upload("другое.txt");
  turn("first", "вопрос", source, [original]);
  source.append("turn_started", { turn_id: "invalid" });
  source.append("user", { message: userMessage("нельзя"), materials: [draft] });
  source.append("turn_done", { turn_id: "invalid" });
  const path = materials.content(source.id, original.id).file.name;
  if (!path) throw new Error("Нет копии");
  writeFileSync(path, "xyz.txt");
  for (const turnId of ["first", "invalid"]) {
    const response = await post(source.id, { workdir: root, mode: "edit", turnId });
    expect(response.status).toBe(409);
  }
  expect(log.children(source.id)).toEqual([]);
  expect(built).toEqual([]);
});
