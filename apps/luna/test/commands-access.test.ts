// apps/luna/test/commands-access.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider } from "@luna/core";
import { assistantMessage } from "@luna/protocol";
import { configPath, loadConfig, setConfigValues } from "../src/config/config.ts";
import type { LunaApp } from "../src/server/app.ts";
import { cleanup, type Env, makeApp, makeEnv, type Served, serve, turn } from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
let s: Served;
let app: LunaApp;
let id: string;
/** Файл вне проекта, который пишет сценарий модели по абсолютному пути. */
let outside: string;
beforeEach(async () => {
  ({ tmp, env } = makeEnv("доступ-команда-"));
  wd = join(tmp, "проект");
  mkdirSync(wd);
  outside = join(tmp, "вне", "out.txt");
  mkdirSync(join(tmp, "вне"));
  app = makeApp(env, {
    default: [
      assistantMessage([
        {
          type: "tool_call",
          id: "c1",
          name: "write_file",
          args: { file_path: outside, content: "1" },
          extra: {},
        },
      ]),
      FakeProvider.text("done"),
    ],
  });
  s = serve(app);
  const resp = await s.fetch("/sessions", {
    method: "POST",
    body: JSON.stringify({ workdir: wd }),
  });
  ({ id } = (await resp.json()) as { id: string });
});
afterEach(async () => {
  await s.close();
  cleanup(tmp);
});

// biome-ignore lint/suspicious/noExplicitAny: ответ команды разбирается в тестах как есть
const run = (sid: string, line: string): Promise<any> =>
  s
    .fetch(`/sessions/${sid}/command`, {
      method: "POST",
      body: JSON.stringify({ workdir: wd, line }),
    })
    .then((r) => r.json());
const state = async (sid: string) =>
  (await (
    await s.fetch(`/sessions/${sid}/state?workdir=${encodeURIComponent(wd)}`)
  ).json()) as Record<string, unknown>;
const userConfig = () => (existsSync(configPath(env)) ? readFileSync(configPath(env), "utf8") : "");

test("/access без аргумента — выбор из четырёх уровней", async () => {
  const r = await run(id, "/access");
  expect(r.choice.options.map((o: [string, string]) => o[1])).toEqual([
    "ask",
    "edits",
    "auto",
    "full",
  ]);
  expect(r.choice.options.map((o: [string, string]) => o[0])).toEqual([
    "ask",
    "edits",
    "auto",
    "full",
  ]);
  expect(r.choice.resubmit).toBe("/access {value}");
});

test("/access full — сначала подтверждение, потом уровень", async () => {
  const r = await run(id, "/access full");
  expect(r.confirm.resubmit).toBe("/access full --confirmed");
  expect(r.confirm.question).toBe(
    "Luna сможет менять любые файлы на компьютере и выполнять любые команды без вопросов. " +
      "Откат работает только для файлов внутри проекта.",
  );
  expect((await state(id)).access).toBe("ask");
  const ok = await run(id, "/access full --confirmed");
  expect(ok.effects).toEqual({ access: "full" });
  expect((await state(id)).access).toBe("full");
});

test("/access full --project тоже спрашивает и переносит флаг области в resubmit", async () => {
  const r = await run(id, "/access full --project");
  expect(r.confirm.resubmit).toBe("/access full --project --confirmed");
  expect(userConfig()).not.toContain("full");
  await run(id, "/access full --project --confirmed");
  expect(userConfig()).toContain('= "full"');
  // уровень папки — для новых сессий этой папки
  expect(loadConfig({ env, cwd: wd }).access).toBe("full");
  expect((await state(id)).access).toBe("full");
});

test("/access edits — уровень сессии без записи в конфиг", async () => {
  const ok = await run(id, "/access edits");
  expect(ok.effects).toEqual({ access: "edits" });
  expect((await state(id)).access).toBe("edits");
  expect(userConfig()).toBe("");
});

test("/access auto --project снимает full папки и не пишет auto; auto --always пишет agent.access", async () => {
  await run(id, "/access full --project --confirmed");
  const r = await run(id, "/access auto --project");
  expect(r.effects).toEqual({ access: "auto" });
  expect(r.notices.map((n: { text: string }) => n.text).join("\n")).toContain(".luna.toml");
  expect(userConfig()).not.toContain('= "full"');
  expect(userConfig()).not.toContain('access = "auto"');
  await run(id, "/access auto --always");
  expect(readFileSync(configPath(env), "utf8")).toContain('access = "auto"');
});

test("/access ерунда — ошибка с перечнем уровней", async () => {
  const r = await run(id, "/access всё");
  expect(r.notices[0].level).toBe("error");
  expect(r.notices[0].text).toContain("ask, edits, auto, full");
  const both = await run(id, "/access auto --project --always");
  expect(both.notices[0].level).toBe("error");
});

test("/access действует на уже собранного агента: full пишет вне проекта", async () => {
  // агент собран до смены уровня: уровень читается на каждом вызове, без пересборки
  await (await app.state.runtimes.get(id, wd)).bundle();
  await run(id, "/access full --confirmed");
  await turn(app, id, wd, "go");
  expect(readFileSync(outside, "utf8")).toBe("1");
});

test("в auto запись вне проекта отклоняется", async () => {
  await run(id, "/access auto");
  const events = await turn(app, id, wd, "go");
  expect(existsSync(outside)).toBe(false);
  const done = events.find((e) => e.event === "tool_finished") as { detail?: string } | undefined;
  expect(done?.detail).toContain("outside the project");
});

test("/access ниже full при full папки: уведомление, что папка всё ещё full, и как снять", async () => {
  await run(id, "/access full --project --confirmed");
  const always = await run(id, "/access edits --always");
  const texts = always.notices.map((n: { text: string }) => n.text).join("\n");
  expect(texts).toContain("still has full access");
  expect(texts).toContain("/access edits --project");
  const session = await run(id, "/access ask");
  expect(session.notices.map((n: { text: string }) => n.text).join("\n")).toContain(
    "/access ask --project",
  );
  // --project снимает full папки — напоминание не нужно
  const cleared = await run(id, "/access auto --project");
  expect(cleared.notices.map((n: { text: string }) => n.text).join("\n")).not.toContain(
    "still has full access",
  );
});

test("/access ниже full при глобальном [agent] access = full: источник — глобальная настройка", async () => {
  setConfigValues({ "agent.access": "full" }, env);
  const r = await run(id, "/access ask");
  const texts = r.notices.map((n: { text: string }) => n.text).join("\n");
  expect(texts).toContain("globally in [agent] access");
  expect(texts).toContain("/access ask --always");
  expect(texts).not.toContain("--project");
  expect(texts).not.toContain("[access.projects]");
});
