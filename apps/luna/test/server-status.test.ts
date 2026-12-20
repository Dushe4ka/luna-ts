import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, toAbsPath } from "@luna/core";
import { userMessage } from "@luna/protocol";
import { setProjectAccess } from "../src/config/config.ts";
import { dbPath } from "../src/store.ts";
import {
  cleanup,
  type Env,
  type MakeAppOptions,
  makeApp,
  makeEnv,
  readSse,
  type Served,
  seed,
  send,
  serve,
  until,
} from "./support/server.ts";

type Row = { id: string; workdir: string; status: string; error?: string; [k: string]: unknown };
type Event = { event: string; session?: Row; sessions?: Row[]; id?: string };

let tmp: string;
let env: Env;
let wd: string;
let s: Served;
let app: ReturnType<typeof makeApp>;

const start = (opts: MakeAppOptions = {}) => {
  app = makeApp(env, opts);
  s = serve(app);
};

beforeEach(() => {
  ({ tmp, env } = makeEnv("статусы-"));
  wd = join(tmp, "проект");
  mkdirSync(wd);
});
afterEach(async () => {
  await s?.close();
  cleanup(tmp);
});

/** Сессия с сообщением пользователя (видна в списках). */
const newSession = (dir = wd, title = "задача") => seed(app.state.log, dir, title);

/** Открыть `GET /stream`, собрать `n` событий, закрыть. */
const readStream = async (served: Served, n: number): Promise<Event[]> => {
  const resp = await served.fetch("/stream");
  expect(resp.headers.get("content-type")).toStartWith("text/event-stream");
  let seen = 0;
  return (await readSse(resp, () => ++seen >= n)) as Event[];
};

/** Открытый поток `/stream`: события копятся, `until` ждёт нужного. */
const collectStream = (served: Served) => {
  const events: Event[] = [];
  const controller = new AbortController();
  let wake: (() => void) | null = null;
  const done = served.fetch("/stream", { signal: controller.signal }).then((resp) =>
    readSse(resp, (e) => {
      events.push(e as Event);
      wake?.();
      return false;
    }).catch(() => []),
  );
  return {
    events,
    /** События до первого, на котором `pred` истинно (включительно). */
    async until(pred: (e: Event) => boolean, ms = 5000): Promise<Event[]> {
      const deadline = Date.now() + ms;
      for (;;) {
        const k = events.findIndex(pred);
        if (k >= 0) return events.slice(0, k + 1);
        if (Date.now() > deadline) throw new Error(`stream: ${JSON.stringify(events)}`);
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 20);
        });
      }
    },
    async close() {
      controller.abort();
      await done;
    },
  };
};

const listAll = async (): Promise<Row[]> => {
  const resp = await s.fetch("/sessions?all=1");
  return ((await resp.json()) as { sessions: Row[] }).sessions;
};

const seen = (id: string) => s.fetch(`/sessions/${id}/seen`, { method: "POST", body: "{}" });

/** Строка «ход шёл» (как после падения процесса посреди хода). */
const markRunningSince = (id: string) => {
  const db = new Database(dbPath(env));
  try {
    db.query(
      "INSERT INTO luna_session_state(thread_id, workdir, running_since) VALUES (?, ?, 1) " +
        "ON CONFLICT(thread_id) DO UPDATE SET running_since = 1",
    ).run(id, toAbsPath(wd));
  } finally {
    db.close();
  }
};

const write = () => [
  FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }, "c1"),
  FakeProvider.text("done"),
];

test("первое событие /stream — снимок", async () => {
  start();
  const id = newSession();
  // дочерний запуск (субагент) в снимок не попадает
  const child = app.state.log.create(toAbsPath(wd), { parentId: id });
  app.state.log.append(child, "user", { message: userMessage("субагент") });
  const [first] = await readStream(s, 1);
  expect(first?.event).toBe("snapshot");
  const ids = (first?.sessions ?? []).map((r) => r.id);
  expect(ids).toContain(id);
  expect(ids).not.toContain(child);
  expect(first?.sessions?.find((r) => r.id === id)).toMatchObject({
    workdir: toAbsPath(wd),
    title: "задача",
    status: "idle",
  });
});

test("ход: running → done; /seen → idle", async () => {
  start({ default: [FakeProvider.text("привет")] });
  const id = newSession();
  const events = collectStream(s);
  await events.until((e) => e.event === "snapshot");
  await send(s, id, wd, "привет");
  const statuses = (await events.until((e) => e.session?.status === "done"))
    .filter((e) => e.session?.id === id)
    .map((e) => e.session?.status);
  expect(statuses).toContain("running");
  expect(statuses.at(-1)).toBe("done");
  const resp = await seen(id);
  expect(await resp.json()).toEqual({ ok: true });
  await events.until((e) => e.session?.id === id && e.session.status === "idle");
  expect((await listAll()).find((r) => r.id === id)?.status).toBe("idle");
  await events.close();
});

test("ожидание подтверждения — waiting; ответ — дальше running", async () => {
  start({ default: write() });
  const id = newSession();
  const events = collectStream(s);
  await events.until((e) => e.event === "snapshot");
  await send(s, id, wd, "запиши", { decide: { type: "approve" } });
  const statuses = (await events.until((e) => e.session?.status === "done"))
    .filter((e) => e.session?.id === id)
    .map((e) => e.session?.status);
  const waiting = statuses.indexOf("waiting");
  expect(waiting).toBeGreaterThan(0);
  expect(statuses[waiting + 1]).toBe("running");
  expect(statuses.at(-1)).toBe("done");
  await events.close();
});

test("ошибка модели — error до /seen", async () => {
  start({ default: [[new Error("insufficient balance")]] });
  const id = newSession();
  await send(s, id, wd, "привет");
  await until(() => app.state.finishing.size === 0);
  let row = (await listAll()).find((r) => r.id === id);
  expect(row?.status).toBe("error");
  expect(row?.error).toContain("insufficient balance");
  // повторный снимок помнит ошибку
  const [snap] = await readStream(s, 1);
  expect(snap?.sessions?.find((r) => r.id === id)?.status).toBe("error");
  await seen(id);
  row = (await listAll()).find((r) => r.id === id);
  expect(row?.status).toBe("idle");
});

test("переподключение получает снимок с актуальными статусами", async () => {
  start({ default: [FakeProvider.text("ok")] });
  const id = newSession();
  const [before] = await readStream(s, 1);
  expect(before?.sessions?.find((r) => r.id === id)?.status).toBe("idle");
  await send(s, id, wd, "привет");
  const [after] = await readStream(s, 1);
  expect(after?.sessions?.find((r) => r.id === id)?.status).toBe("done");
  await seen(id);
  const [last] = await readStream(s, 1);
  expect(last?.sessions?.find((r) => r.id === id)?.status).toBe("idle");
});

test("падение посреди хода: после перезапуска — error «interrupted by a restart»", async () => {
  start();
  const id = newSession();
  markRunningSince(id);
  await s.close();
  start();
  const row = (await listAll()).find((r) => r.id === id);
  expect(row?.status).toBe("error");
  expect(row?.error).toBe("interrupted by a restart");
  // После /seen восстановление клиента должно отличать прерывание от пустого чата.
  await seen(id);
  const [snapshot] = await readStream(s, 1);
  for (const rows of [snapshot?.sessions, await listAll()]) {
    expect(rows?.find((r) => r.id === id)).toMatchObject({ status: "idle", interrupted: true });
  }
  // разбор однократный: строка больше не «идёт»
  const db = new Database(dbPath(env));
  try {
    const state = db
      .query<{ running_since: number | null }, [string]>(
        "SELECT running_since FROM luna_session_state WHERE thread_id = ?",
      )
      .get(id);
    expect(state?.running_since).toBeNull();
  } finally {
    db.close();
  }
  await send(s, id, wd, "новый ход");
  await until(() => app.state.finishing.size === 0);
  await seen(id);
  expect((await listAll()).find((r) => r.id === id)?.interrupted).toBeUndefined();
});

test("пока открыт /stream, ждущее подтверждение без клиента хода не отменяется", async () => {
  start({ default: write(), unattendedMs: 50 });
  const id = newSession();
  const events = collectStream(s);
  await events.until((e) => e.event === "snapshot");
  const resp = await s.fetch(`/sessions/${id}/background`, {
    method: "POST",
    json: { workdir: wd, content: "запиши" },
  });
  expect(resp.status).toBe(200);
  await events.until((e) => e.session?.id === id && e.session.status === "waiting");
  await Bun.sleep(150);
  expect(app.state.manager.get(id)?.status).toBe("waiting");
  expect((await listAll()).find((r) => r.id === id)?.status).toBe("waiting");
  // последний /stream отключился — срок снова идёт, и ход отменяется
  await events.close();
  await until(() => app.state.manager.get(id)?.finished !== null);
  expect(app.state.manager.get(id)?.status).toBe("cancelled");
});

test("/sessions?all=1 — сессии двух папок с workdir и status", async () => {
  const other = join(tmp, "другой");
  const hidden = join(tmp, "чужой");
  mkdirSync(other);
  mkdirSync(hidden);
  start({ trustCheck: (dir) => dir !== toAbsPath(hidden) });
  const a = newSession(wd, "первая");
  const b = newSession(other, "вторая");
  const c = newSession(hidden, "скрытая");
  const rows = await listAll();
  expect(rows.find((r) => r.id === a)).toMatchObject({ workdir: toAbsPath(wd), status: "idle" });
  expect(rows.find((r) => r.id === b)).toMatchObject({
    workdir: toAbsPath(other),
    status: "idle",
  });
  expect(rows.map((r) => r.id)).not.toContain(c);
  // обычный список папки получил поле status
  const resp = await s.fetch(`/sessions?workdir=${encodeURIComponent(wd)}`);
  const { sessions } = (await resp.json()) as { sessions: Row[] };
  expect(sessions.find((r) => r.id === a)?.status).toBe("idle");
});

test("удаление сессии публикует session_removed", async () => {
  start();
  const id = newSession();
  const events = collectStream(s);
  await events.until((e) => e.event === "snapshot");
  const resp = await s.fetch(`/sessions/${id}`, { method: "DELETE" });
  expect(await resp.json()).toEqual({ deleted: true });
  await events.until((e) => e.event === "session_removed" && e.id === id);
  await events.close();
});

test("/seen неизвестной сессии — 404", async () => {
  start();
  const resp = await seen("нет-такой");
  expect(resp.status).toBe(404);
});

const row = async (id: string) => (await listAll()).find((r) => r.id === id);

test("остановка сервера посреди хода: после перезапуска — error «interrupted by a restart»", async () => {
  start({ default: write() });
  const id = newSession();
  const { events } = await send(s, id, wd, "запиши");
  expect(events.at(-1)?.event).toBe("approval_needed");
  await s.close();
  start();
  const after = await row(id);
  expect(after?.status).toBe("error");
  expect(after?.error).toBe("interrupted by a restart");
});

test("отмена по сроку неотвеченного подтверждения — error с текстом таймера", async () => {
  start({ default: write(), unattendedMs: 50 });
  const id = newSession();
  const resp = await s.fetch(`/sessions/${id}/background`, {
    method: "POST",
    json: { workdir: wd, content: "запиши" },
  });
  expect(resp.status).toBe(200);
  await until(() => app.state.manager.get(id)?.finished != null);
  const after = await row(id);
  expect(after?.status).toBe("error");
  expect(after?.error).toStartWith("cancelled: an approval waited");
});

test("отмена пользователем — done, не error", async () => {
  start({ default: write() });
  const id = newSession();
  await send(s, id, wd, "запиши");
  const resp = await s.fetch(`/sessions/${id}/cancel`, { method: "POST", body: "{}" });
  expect(await resp.json()).toEqual({ cancelled: true });
  await until(() => app.state.manager.get(id)?.finished != null);
  const after = await row(id);
  expect(after?.status).toBe("done");
  expect(after?.error).toBeUndefined();
});

test("session_status и снимок видят одни и те же сессии", async () => {
  start({ default: [FakeProvider.text("ok")] });
  const created = await s.fetch("/sessions", { method: "POST", json: { workdir: wd } });
  const empty = ((await created.json()) as { id: string }).id;
  const other = newSession();
  const events = collectStream(s);
  const [snap] = await events.until((e) => e.event === "snapshot");
  expect(snap?.sessions?.map((r) => r.id)).not.toContain(empty);
  // пустая сессия без запуска строки не получает, как и в снимке
  await seen(empty);
  await seen(other);
  await events.until((e) => e.session?.id === other);
  expect(events.events.some((e) => e.session?.id === empty)).toBe(false);
  // запуск делает её видимой: каждая опубликованная строка есть и в следующем снимке
  await send(s, empty, wd, "привет");
  await events.until((e) => e.session?.id === empty && e.session.status === "done");
  expect(
    events.events.filter((e) => e.session?.id === empty).map((e) => e.session?.status),
  ).toContain("running");
  await events.close();
  const [next] = await readStream(s, 1);
  const ids = next?.sessions?.map((r) => r.id) ?? [];
  for (const e of events.events) if (e.session) expect(ids).toContain(e.session.id);
});

test("?all=1 и снимок несут access сессии", async () => {
  start();
  const created = await s.fetch("/sessions", {
    method: "POST",
    json: { workdir: wd, access: "edits" },
  });
  const id = ((await created.json()) as { id: string }).id;
  app.state.log.append(id, "user", { message: userMessage("привет") });
  expect((await row(id))?.access).toBe("edits");
  const [snap] = await readStream(s, 1);
  expect(snap?.sessions?.find((r) => r.id === id)?.access).toBe("edits");
});

test("строки несут действующий уровень: full папки из [access.projects], пока его не снимут", async () => {
  setProjectAccess(wd, "full", env);
  start();
  const id = newSession();
  expect((await row(id))?.access).toBe("full");
  const [snap] = await readStream(s, 1);
  expect(snap?.sessions?.find((r) => r.id === id)?.access).toBe("full");
  // снять full папки: кэш уровня сбрасывается на settings_changed
  setProjectAccess(wd, null, env);
  expect((await s.fetch("/settings", { method: "PATCH", json: { offline: false } })).status).toBe(
    200,
  );
  expect((await row(id))?.access).toBe("ask");
});

test("строки без уровня сессии — уровень пользовательского конфига", async () => {
  start();
  expect((await s.fetch("/settings", { method: "PATCH", json: { access: "auto" } })).status).toBe(
    200,
  );
  const id = newSession();
  expect((await row(id))?.access).toBe("auto");
});

test("/access --project снимает full папки и в строках других сессий", async () => {
  setProjectAccess(wd, "full", env);
  start();
  const a = newSession(wd, "первая");
  const b = newSession(wd, "вторая");
  expect((await row(b))?.access).toBe("full");
  const resp = await s.fetch(`/sessions/${a}/command`, {
    method: "POST",
    json: { workdir: wd, line: "/access edits --project" },
  });
  expect(resp.status).toBe(200);
  expect((await row(a))?.access).toBe("edits");
  expect((await row(b))?.access).toBe("ask");
});

test("обзор при старте не открывает .luna.toml чужих папок, активная задача читает свой", async () => {
  writeFileSync(join(wd, ".luna.toml"), '[agent]\naccess = "edits"\n');
  start();
  const id = newSession();
  expect((await s.fetch("/projects")).status).toBe(200);
  expect((await row(id))?.access).toBe("ask");
  const [snap] = await readStream(s, 1);
  expect(snap?.sessions?.find((r) => r.id === id)?.access).toBe("ask");
  expect((await s.fetch("/health")).status).toBe(200);
  const active = await s.fetch(`/sessions/${id}/state?workdir=${encodeURIComponent(wd)}`);
  expect((await active.json()).access).toBe("edits");
  expect((await row(id))?.access).toBe("edits");
});
