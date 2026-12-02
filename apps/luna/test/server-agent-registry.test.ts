/**
 * Один агент на сессию с корнем в проекте этой сессии.
 *
 * - Корень файловой системы агента фиксируется при сборке, поэтому сессии двух папок никогда
 *   не делят агента — иначе сервер, запущенный в проекте A, отвечал бы на запросы проекта B,
 *   читая и меняя файлы A.
 * - История переживает процесс сервера: она в том же `luna.db`, что и у CLI.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, Session } from "@luna/core";
import { messageText } from "@luna/protocol";
import type { LunaApp } from "../src/server/app.ts";
import { runtimeFor } from "../src/server/runtime.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve, turn } from "./support/server.ts";

let tmp: string;
let env: Env;
const servers: Served[] = [];

beforeEach(() => {
  ({ tmp, env } = makeEnv("агенты-"));
});
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  cleanup(tmp);
});

/** Проект, чей `.luna.toml` выключает подтверждения (заодно проверяет `cwd=`). */
function project(name: string): string {
  const path = join(tmp, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, ".luna.toml"), "[agent]\nyolo = true\n");
  writeFileSync(join(path, "marker.txt"), name);
  return path;
}

const writeThenDone = () => [
  FakeProvider.call("write_file", { file_path: "touched.txt", content: "written\n" }),
  FakeProvider.text("done"),
];

const start = (app: LunaApp) => {
  servers.push(serve(app));
  return app;
};

describe("one agent per session", () => {
  test("each workdir gets its own agent rooted at that workdir", async () => {
    const a = project("a");
    const b = project("b");
    const app = start(makeApp(env, { default: writeThenDone() }));
    await turn(app, "ta", a, "write it");
    expect(readFileSync(join(a, "touched.txt"), "utf8")).toBe("written\n");
    expect(existsSync(join(b, "touched.txt"))).toBe(false);
    await turn(app, "tb", b, "write it");
    expect(readFileSync(join(b, "touched.txt"), "utf8")).toBe("written\n");
    expect(readFileSync(join(a, "marker.txt"), "utf8")).toBe("a");
    expect(readFileSync(join(b, "marker.txt"), "utf8")).toBe("b");
  });

  test("two workdirs never share a filesystem root", async () => {
    const a = project("a");
    const b = project("b");
    const app = start(makeApp(env));
    const one = await app.state.runtimes.get("ra", a);
    const two = await app.state.runtimes.get("rb", b);
    const agentA = (await one.bundle()).agent;
    const agentB = (await two.bundle()).agent;
    expect((await one.bundle()).agent).toBe(agentA); // один раз на сессию
    expect(agentA).not.toBe(agentB);
    expect(agentA.workspace.root).toBe(realpathSync.native(a) as never);
    expect(agentB.workspace.root).toBe(realpathSync.native(b) as never);
  });

  test("history survives a server restart", async () => {
    // второй сервер над тем же luna.db видит ход (история по HTTP — задача 5)
    const dir = project("proj");
    const first = makeApp(env, { default: [FakeProvider.text("remembered")] });
    const s1 = serve(first);
    await turn(first, "persisted", dir, "hello there");
    await s1.close(); // журнал приложения закрывается

    const second = start(makeApp(env, { default: [FakeProvider.text("whatever")] }));
    const session = Session.open(second.state.log, "persisted");
    expect(session.messages().map((m) => [m.role, messageText(m)])).toEqual([
      ["user", "hello there"],
      ["assistant", "remembered"],
    ]);
  });

  test("a session id used with another workdir is refused", async () => {
    const a = project("a");
    const b = project("b");
    const app = start(makeApp(env));
    await turn(app, "t1", a, "hi");
    const resp = await runtimeFor(app.state.runtimes, "t1", b);
    expect(resp).toBeInstanceOf(Response);
    expect((resp as Response).status).toBe(400);
    expect(await (resp as Response).json()).toEqual({ error: "workdir_mismatch" });
  });
});
