// apps/luna/test/server-access.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider } from "@luna/core";
import { setProjectAccess } from "../src/config/config.ts";
import {
  cleanup,
  type Env,
  makeApp,
  makeEnv,
  type Served,
  send,
  serve,
} from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
let s: Served;
beforeEach(() => {
  ({ tmp, env } = makeEnv("доступ-"));
  wd = join(tmp, "проект");
  mkdirSync(wd);
  s = serve(makeApp(env, {}));
});
afterEach(async () => {
  await s.close();
  cleanup(tmp);
});

const create = (body: Record<string, unknown>) =>
  s.fetch("/sessions", { method: "POST", body: JSON.stringify({ workdir: wd, ...body }) });
const state = async (id: string) =>
  (await (
    await s.fetch(`/sessions/${id}/state?workdir=${encodeURIComponent(wd)}`)
  ).json()) as Record<string, unknown>;

test("access сессии видно в /state; yolo — это auto", async () => {
  const { id } = (await (await create({ access: "edits" })).json()) as { id: string };
  expect((await state(id)).access).toBe("edits");
  const { id: y } = (await (await create({ yolo: true })).json()) as { id: string };
  expect((await state(y)).access).toBe("auto");
});

test("full без confirm_full — 400", async () => {
  const resp = await create({ access: "full" });
  expect(resp.status).toBe(400);
  expect(await resp.json()).toEqual({ error: "confirm_full_required" });
  expect((await create({ access: "full", confirm_full: true })).status).toBe(200);
});

test("неизвестный уровень или access не строкой — 400 bad_request", async () => {
  expect((await create({ access: "всё" })).status).toBe(400);
  expect((await create({ access: 3 })).status).toBe(400);
});

test("access главнее yolo в одном запросе", async () => {
  const { id } = (await (await create({ access: "edits", yolo: true })).json()) as { id: string };
  expect((await state(id)).access).toBe("edits");
});

test("уровень сессии переживает перезагрузку runtime", async () => {
  const { id } = (await (await create({ access: "auto" })).json()) as { id: string };
  await s.close();
  s = serve(makeApp(env, {}));
  expect((await state(id)).access).toBe("auto");
});

test("проектный .luna.toml с full не даёт full сессии", async () => {
  writeFileSync(join(wd, ".luna.toml"), '[agent]\naccess = "full"\n');
  const { id } = (await (await create({})).json()) as { id: string };
  expect((await state(id)).access).toBe("ask");
});

test("full папки из пользовательского конфига действует, хотя cwd процесса — другая папка", async () => {
  expect(process.cwd()).not.toBe(wd);
  setProjectAccess(wd, "full", env);
  const { id } = (await (await create({})).json()) as { id: string };
  expect((await state(id)).access).toBe("full");
});

test("без access сессия следует конфигу", async () => {
  const { id } = (await (await create({})).json()) as { id: string };
  expect((await state(id)).access).toBe("ask");
  writeFileSync(join(wd, ".luna.toml"), '[agent]\naccess = "edits"\n');
  expect((await state(id)).access).toBe("edits");
});

test("уровень из конфига фиксируется на ход: правка .luna.toml посреди хода — со следующего", async () => {
  await s.close();
  let edited = false;
  s = serve(
    makeApp(env, {
      default: [
        FakeProvider.call("write_file", { file_path: "a.txt", content: "x" }, "w1"),
        FakeProvider.text("отказано"),
        FakeProvider.call("write_file", { file_path: "b.txt", content: "x" }, "w2"),
        FakeProvider.text("готово"),
      ],
      turnDeps: {
        // ручная правка конфига уже после подготовки хода
        beforeTurn: async () => {
          if (edited) return;
          edited = true;
          writeFileSync(join(wd, ".luna.toml"), '[agent]\naccess = "edits"\n');
        },
      },
    }),
  );
  const { id } = (await (await create({})).json()) as { id: string };
  const first = await send(s, id, wd, "раз", { decide: { type: "reject" } });
  expect(first.events.some((e) => e.event === "approval_needed")).toBe(true);
  expect(existsSync(join(wd, "a.txt"))).toBe(false);
  const second = await send(s, id, wd, "два");
  expect(second.events.some((e) => e.event === "approval_needed")).toBe(false);
  expect(existsSync(join(wd, "b.txt"))).toBe(true);
});

test("/access сессии действует сразу, без нового хода", async () => {
  await s.close();
  const app = makeApp(env, {});
  s = serve(app);
  const { id } = (await (await create({})).json()) as { id: string };
  const runtime = await app.state.runtimes.get(id, wd);
  runtime.beginTurn();
  expect(runtime.turnAccess()).toBe("ask");
  runtime.setAccess("edits");
  expect(runtime.turnAccess()).toBe("edits");
});
