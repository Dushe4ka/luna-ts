import { afterEach, expect, test } from "bun:test";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { ProjectIndex, toAbsPath } from "@luna/core";
import { assistantMessage, ChannelStatus, text, userMessage } from "@luna/protocol";
import { ChannelRoutes } from "../src/channels/routes.ts";
import { shutdown } from "../src/server/app.ts";
import { makeTrustCheck } from "../src/server/trust.ts";
import { dbPath } from "../src/store.ts";
import { cleanup, makeApp, makeEnv, seed } from "./support/server.ts";

function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error("Expected test fixture");
  return value;
}
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of close.splice(0)) await done();
});
function setup() {
  const { tmp, env } = makeEnv("channel-access-");
  const app = makeApp(env, { trustCheck: makeTrustCheck(env) });
  const index = new ProjectIndex(dbPath(env));
  close.push(async () => {
    index.close();
    await shutdown(app);
    cleanup(tmp);
  });
  const routes = new ChannelRoutes(app.state);
  const folder = (name: string, trusted = true) => {
    const raw = join(tmp, name);
    mkdirSync(raw);
    const path = toAbsPath(raw);
    if (trusted) index.trust(path);
    return path;
  };
  const log = app.state.log;
  const status = (binding: string) => routes.status({ binding, state: "connected", projects: [] });
  return { env, folder, routes, log, status, index };
}

test("legacy grants, including an empty list, are never silently expanded", () => {
  const { routes, folder, log, status } = setup();
  const path = folder("notes");
  const store = log.channels();
  for (const binding of ["default", "limited", "none"]) {
    routes.init(binding, "selected");
    if (binding === "limited") routes.configure(binding, [{ path, access: "read" }]);
    if (binding !== "none") {
      const old = JSON.parse(store.config(binding) ?? "{}");
      delete old.projectMode;
      store.save(binding, JSON.stringify(old));
    }
  }
  expect(status("default")).toMatchObject({
    projectMode: "selected",
    projects: [],
  });
  expect(status("limited")).toMatchObject({
    projectMode: "selected",
    projects: [{ path, access: "read" }],
  });
  expect(routes.list("limited")[1]?.p.chatVersion).toBeUndefined();
  expect(status("none")).toMatchObject({ projectMode: "selected", projects: [] });
  routes.init("new");
  folder("future");
  expect(status("limited").projects.length).toBe(1);
  expect(status("none").projects).toHaveLength(0);
  expect(status("default").projects).toHaveLength(0);
  expect(status("new").projects).toHaveLength(2);
  expect(routes.grants("new")[0]?.chatVersion).toBeDefined();
});

test("all discovers only trusted projects, scales past 64 and preserves existing button identities", () => {
  const { routes, index, folder, status, env } = setup();
  routes.init("owner");
  const first = folder("first");
  const original = routes.list("owner")[1]?.p;
  expect(original?.path).toBe(first);
  index.trust(toAbsPath(required(env.HOME)));
  folder("other", false);
  for (let i = 1; i <= 65; i++) folder(String(i));
  expect(routes.select("owner", "1")).toBe("first");
  const current = ChannelStatus.parse(status("owner"));
  expect(current.projects).toHaveLength(66);
  expect(routes.select("owner", `#${original?.version}`)).toBe("first");
  expect(routes.selected("owner")?.grant).toEqual(original);
  index.untrust(first);
  expect(routes.select("owner", "1")).toBeNull();
  expect(routes.selected("owner")).toBeUndefined();
  expect(routes.select("owner", `#${original?.version}`)).toBeNull();
  expect(status("owner").projects).toHaveLength(65);
});

test("explicit planner delivery sees a new trusted project before the owner opens the menu", () => {
  const { folder, routes, log } = setup();
  routes.init("owner");
  routes.init("limited", "selected");
  const project = folder("new");
  const chat = seed(log, project, "Задача");
  const target = routes.destination("owner", chat, project);
  expect(target?.id).toBe("owner");
  expect(routes.destination("limited", chat, project)).toBeNull();
  expect(routes.list("owner")[1]?.p.version).toEqual(target?.version);
  routes.configure("owner", [], "selected");
  expect(routes.destination("owner", chat, project)).toBeNull();
});

test("a project includes its own task conversations, not standalone directories or other bots", () => {
  const { routes, log, folder, index } = setup();
  const root = folder("project");
  const branch = folder("branch", false);
  const id = seed(log, branch, "Ветка");
  log.setMeta(id, { taskTree: { workdir: branch, projectRoot: root } });
  const privateId = seed(log, root, "Чужой бот");
  log.setMeta(privateId, { telegram: { binding: "other", project: root, version: "other" } });
  seed(log, folder("other", false), "Другой каталог");
  routes.init("owner");
  expect(routes.select("owner", "project")).toBe("project");
  const page = routes.chats("owner", 1, 10);
  expect(page?.chats.map((c) => c.id)).toEqual([id]);
  const key = required(page?.chats[0]).key;
  expect(routes.choose("owner", key)?.scope.project).toBe(root);
  expect(routes.current("owner")).toBe(id);
  index.untrust(root);
  expect(routes.choose("owner", key)).toBeUndefined();
  expect(routes.current("owner")).toBeUndefined();
});

test("personal chat pages are opt-in, limited to one selection and invalidated when access changes", () => {
  const { routes, log } = setup();
  routes.init("owner");
  const personal = required(routes.grants("owner")[0]).path;
  const id = seed(log, personal, "Начало");
  log.append(id, "assistant", { message: assistantMessage([text("Ответ")]) });
  for (const n of ["2", "3", "4"]) {
    log.append(id, "user", { message: userMessage(n) });
    log.append(id, "assistant", { message: assistantMessage([text(n)]) });
  }
  const other = seed(log, personal, "Другой чат");
  const list = required(routes.chats("owner", 1, 10)).chats;
  const key = required(list.find((c) => c.id === id)).key;
  expect(routes.history("owner", 1, 3)).toBeUndefined();
  expect(routes.choose("owner", key)?.scope).toMatchObject({
    project: null,
    noFiles: true,
    access: "read",
  });
  const recent = required(routes.history("owner", 1, 3));
  expect(recent.pairs.map((pair) => pair.body)).toEqual(["2", "3", "4"]);
  expect(recent.more).toBe(true);
  expect(routes.history("owner", 2, 3, recent.key)?.pairs).toEqual([
    { body: "Начало", result: "Ответ" },
  ]);
  routes.choose("owner", required(list.find((c) => c.id === other)).key);
  expect(routes.history("owner", 2, 3, recent.key)).toBeUndefined();
  routes.choose("owner", key);
  const removed = routes.configure("owner", [], "selected");
  expect(removed.some((g) => g.path === personal && g.sharedOnly)).toBe(true);
  expect(routes.history("owner", 1, 3)).toBeUndefined();
  expect(routes.chats("owner", 1, 10)?.chats).toEqual([]);
  routes.configure("owner", [], "all");
  expect(routes.choose("owner", key)).toBeUndefined();
  const newKey = required(routes.chats("owner", 1, 10)?.chats.find((c) => c.id === id)).key;
  expect(routes.choose("owner", newKey)?.info.id).toBe(id);
  expect(routes.history("owner", 2, 3, recent.key)).toBeUndefined();
});

test("moving personal workspace rotates previous grants and immediately hides desktop chats in selected", () => {
  const { routes, log, env, folder } = setup();
  const path = folder("future-personal");
  for (const binding of ["owner", "limited"]) {
    routes.init(binding);
    if (binding === "limited") routes.configure(binding, [{ path, access: "edit", chats: true }]);
    expect(routes.select(binding, "future-personal")).toBe("future-personal");
  }
  const id = seed(log, path, "Личная переписка");
  const old = required(routes.chats("limited", 1, 5)?.chats[0]).key;
  env.LUNA_PERSONAL_DIR = path;
  expect(routes.choose("limited", old)).toBeUndefined();
  expect(routes.chats("limited", 1, 5)?.chats).toEqual([]);
  expect(routes.list("limited").map((p) => p.name)).toEqual(["Личное"]);
  const current = required(routes.chats("owner", 1, 5)?.chats[0]);
  expect(current.id).toBe(id);
  expect(routes.choose("owner", current.key)?.scope).toMatchObject({
    project: null,
    noFiles: true,
  });
  expect(routes.list("owner").filter((item) => item.p.path === path)).toHaveLength(1);
});

test("an unavailable granted folder does not prevent restriction of another folder", () => {
  const { routes, folder } = setup();
  const path = folder("orders");
  const other = folder("disk");
  routes.init("owner", "selected");
  const keep = { path: other, access: "read" as const, chats: true };
  routes.configure("owner", [keep, { path, access: "edit", chats: true }]);
  renameSync(other, `${other}-offline`);
  routes.configure("owner", [keep, { path, access: "edit", chats: false }]);
  expect(routes.grants("owner").find((p) => p.path === path)?.chatVersion).toBeUndefined();
  expect(() => routes.configure("owner", [{ ...keep, access: "edit" }])).toThrow();
  expect(routes.list("owner").some((p) => p.p.path === other)).toBe(false);
});

test("changing access levels keeps the owner's Telegram conversation with new rights", () => {
  const { routes, log, folder } = setup();
  const path = folder("orders");
  routes.init("owner", "selected");
  routes.configure("owner", [{ path, access: "read" }]);
  routes.select("owner", "orders");
  const id = required(routes.current("owner"));
  log.append(id, "user", { message: userMessage("Привет") });
  const oldKey = required(routes.chats("owner", 1, 5)?.chats[0]).key;
  const oldGrant = required(routes.selected("owner")?.grant);
  const store = log.channels();
  for (const event of ["archived", "cached"]) {
    store.enqueue("owner", event, id, Date.now(), "", oldGrant.version);
    store.mark("owner", event, "sent");
    if (event === "archived")
      for (let i = 0; i < 257; i++) {
        store.enqueue("owner", String(i), "", Date.now(), "");
        store.mark("owner", String(i), "command");
      }
  }
  store.enqueue("owner", "dependent", id, Date.now(), "", "desktop");
  store.mark("owner", "dependent", "sent");
  store.enqueue("owner", "legacy-sent", id, Date.now(), "");
  store.mark("owner", "legacy-sent", "sent");
  store.enqueue("owner", "legacy-pending", id, Date.now(), "Запрос до смены прав");
  store.enqueue("owner", "pending", id, Date.now(), "Ожидает", oldGrant.version);
  routes.configure("owner", [], "all");
  expect(store.queue("owner")).toEqual([]);
  expect(store.standalone("owner", id, "legacy-sent")).toBe(true);
  store.invalidate("owner", oldGrant.version);
  expect(store.standalone("owner", id, "archived")).toBe(true);
  expect(store.standalone("owner", id, "cached")).toBe(true);
  expect(store.standalone("owner", id, "dependent")).toBe(false);
  expect(routes.choose("owner", oldKey)).toBeUndefined();
  expect(routes.current("owner")).toBe(id);
  const fresh = required(routes.chats("owner", 1, 5)?.chats[0]);
  expect(fresh.id).toBe(id);
  expect(routes.choose("owner", fresh.key)?.scope.access).toBe("edit");
  expect(routes.selected("owner")?.grant.version).not.toBe(oldGrant?.version);
  routes.configure("owner", [], "selected");
  routes.configure("owner", [], "all");
  routes.select("owner", "orders");
  expect(routes.chats("owner", 1, 5)?.chats).toEqual([]);
});
