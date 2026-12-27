/**
 * `POST /sessions/{id}/command` и `GET /commands` (порт `PY/tests/test_server_commands.py`).
 * Маршруты проверяются тестовыми командами реестра с теми же видами (`read` / `mutate` /
 * `ui`); встроенные команды сессии — в конце файла.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, type ModelRequest, type Provider } from "@luna/core";
import {
  type CommandHandler,
  type CommandKind,
  commandResult,
  REGISTRY,
  register,
} from "../src/commands/index.ts";
import { loadConfig } from "../src/config/config.ts";
import { initPrompt } from "../src/extensions/initgen.ts";
import type { LunaApp } from "../src/server/app.ts";
import {
  cleanup,
  type Env,
  type MakeAppOptions,
  makeApp,
  makeEnv,
  type Served,
  send,
  serve,
} from "./support/server.ts";

let tmp: string;
let env: Env;
let project: string;
let served: Served | null = null;
const added: string[] = [];

beforeEach(() => {
  ({ tmp, env } = makeEnv("команды-"));
  project = join(tmp, "проект");
  mkdirSync(project);
});
afterEach(async () => {
  for (const name of added.splice(0)) REGISTRY.delete(name);
  try {
    await served?.close();
  } finally {
    served = null;
    cleanup(tmp);
  }
});

const start = (opts: MakeAppOptions = {}): { app: LunaApp; s: Served } => {
  const app = makeApp(env, opts);
  served = serve(app);
  return { app, s: served };
};

function testCommand(name: string, kind: CommandKind, run: CommandHandler, agent = false): void {
  added.push(name);
  register(name, `test ${name}`, kind, run, { agent });
}

const cmd = (s: Served, line: string, session = "t1") =>
  s.fetch(`/sessions/${session}/command`, { method: "POST", json: { workdir: project, line } });

/** Python `/plan` над `env` (сама команда — задача 2). */
function registerPlan(): void {
  testCommand("/t-plan", "mutate", (env) => {
    const on = !env.getPlan();
    env.setPlan(on);
    return commandResult({
      notices: [{ level: "info", text: `plan mode: ${on ? "on" : "off"}` }],
      effects: { plan: on },
    });
  });
}

/** Провайдер, чей поток ждёт `gate` (ход «идёт», пока его не отпустят). */
function gated(inner: FakeProvider, gate: Promise<void>, reached: () => void): Provider {
  return {
    name: "fake",
    async *stream(request: ModelRequest) {
      reached();
      await gate;
      yield* inner.stream(request);
    },
  };
}

describe("ported from test_server_commands.py", () => {
  test("test_plan_command_changes_only_that_session", async () => {
    registerPlan();
    const { s } = start();
    const resp = await cmd(s, "/t-plan");
    const state = async (sid: string) =>
      (await (
        await s.fetch(`/sessions/${sid}/state?workdir=${encodeURIComponent(project)}`)
      ).json()) as Record<string, unknown>;
    expect(((await resp.json()) as Record<string, unknown>).notices).toEqual([
      { level: "info", text: "plan mode: on" },
    ]);
    expect((await state("t1")).plan).toBe(true);
    expect((await state("t2")).plan).toBe(false);
  });

  test("test_ui_commands_are_refused_by_the_server", async () => {
    const { s } = start();
    const resp = await cmd(s, "/help");
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: "client_command" });
  });

  test("активный субагент не получает повышенный уровень доступа задним числом", async () => {
    const { app, s } = start();
    const runtime = await app.state.runtimes.get("t1", project);
    runtime.setAccess("auto");
    const gate = Promise.withResolvers<void>();
    const handle = runtime.background.start("slow", () => gate.promise.then(() => "done"), {
      session: runtime.session,
    });
    try {
      expect((await cmd(s, "/access full --confirmed")).status).toBe(409);
      expect((await cmd(s, "/access ask")).status).toBe(200);
      expect(runtime.access()).toBe("ask");
    } finally {
      gate.resolve();
      await runtime.background.wait(handle);
    }
  });

  test("/access во время хода: понизить можно, повысить — 409", async () => {
    const { app, s } = start();
    const runtime = await app.state.runtimes.get("t1", project);
    runtime.setAccess("auto");
    const gate = Promise.withResolvers<void>();
    const held = runtime.lock.run(() => gate.promise);
    try {
      const up = await cmd(s, "/access full --confirmed");
      expect(up.status).toBe(409);
      const same = await cmd(s, "/access auto");
      expect(same.status).toBe(409);
      const down = await cmd(s, "/access edits");
      expect(down.status).toBe(200);
      expect(runtime.turnAccess()).toBe("edits");
      expect((await cmd(s, "/access auto")).status).toBe(409);
      expect((await cmd(s, "/access")).status).toBe(409);
    } finally {
      gate.resolve();
      await held;
    }
    expect(runtime.state.access).toBe("edits");
  });

  test("test_mutate_is_409_while_the_lock_is_held_but_read_is_not", async () => {
    registerPlan();
    testCommand("/t-read", "read", () => commandResult({ text: "read" }));
    const { app, s } = start();
    const runtime = await app.state.runtimes.get("t1", project);
    const gate = Promise.withResolvers<void>();
    const held = runtime.lock.run(() => gate.promise);
    try {
      const busy = await cmd(s, "/t-plan");
      const read = await cmd(s, "/t-read");
      expect(busy.status).toBe(409);
      expect(await busy.json()).toEqual({ error: "session_busy" });
      expect(read.status).toBe(200);
      expect(((await read.json()) as Record<string, unknown>).text).toBe("read");
    } finally {
      gate.resolve();
      await held;
    }
  });

  test("test_read_command_answers_while_a_turn_runs_and_mutate_is_409", async () => {
    registerPlan();
    testCommand("/t-read", "read", () => commandResult({ text: "read" }));
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const { app, s } = start({
      default: [FakeProvider.text("done")],
      wrap: (provider) => gated(provider, gate.promise, () => reached.resolve()),
    });
    const bg = await s.fetch("/sessions/t1/background", {
      method: "POST",
      json: { workdir: project, content: "wait" },
    });
    expect(bg.status).toBe(200);
    await reached.promise;
    try {
      const read = await cmd(s, "/t-read");
      const mutate = await cmd(s, "/t-plan");
      const unknown = await cmd(s, "/nope");
      expect(read.status).toBe(200);
      expect(mutate.status).toBe(409);
      // неизвестная команда считается мутирующей
      expect(unknown.status).toBe(409);
    } finally {
      gate.resolve();
      await app.state.manager.wait("t1");
    }
  });

  test("test_commands_list_includes_user_commands", async () => {
    const d = join(project, ".luna", "commands");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "ship.md"), "---\ndescription: ship it\n---\nship $ARGUMENTS\n");
    const { s } = start();
    const resp = await s.fetch(`/commands?workdir=${encodeURIComponent(project)}`);
    const { commands } = (await resp.json()) as { commands: Array<Record<string, unknown>> };
    expect(commands).toContainEqual({ name: "/ship", help: "ship it", kind: "prompt" });
    expect(commands).toContainEqual({ name: "/help", help: "show this help", kind: "ui" });
  });

  test("test_mutate_command_holds_the_session_lock", async () => {
    // долгая мутирующая команда не даёт начать ход той же сессии (нет параллельных записей)
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    testCommand("/t-slow", "mutate", async () => {
      entered.resolve();
      await gate.promise;
      return commandResult({ text: "slow" });
    });
    const { s } = start();
    const pending = cmd(s, "/t-slow");
    await entered.promise;
    const turn = await s.fetch("/sessions/t1/messages", {
      method: "POST",
      json: { workdir: project, content: "hi" },
    });
    gate.resolve();
    expect(turn.status).toBe(409);
    expect(await turn.json()).toEqual({ error: "session_busy" });
    expect(((await (await pending).json()) as Record<string, unknown>).text).toBe("slow");
  });

  test("test_read_command_does_not_save_state", async () => {
    testCommand("/t-read", "read", () => commandResult({ text: "read" }));
    testCommand("/t-mut", "mutate", () => commandResult());
    const { app, s } = start();
    const runtime = await app.state.runtimes.get("t1", project);
    let saves = 0;
    const save = runtime.save.bind(runtime);
    runtime.save = () => {
      saves += 1;
      save();
    };
    await cmd(s, "/t-read");
    expect(saves).toBe(0);
    await cmd(s, "/t-mut");
    expect(saves).toBe(1);
  });

  test("test_reload_and_model_switch_rebuild_through_the_runtime", async () => {
    testCommand("/t-reload", "mutate", async (env) => {
      await env.rebuild();
      return commandResult({ effects: { agent_rebuilt: true } });
    });
    const built: string[] = [];
    const { s } = start({ built });
    const reload = (await (await cmd(s, "/t-reload")).json()) as Record<string, unknown>;
    const switched = (await (await cmd(s, "/model other-model")).json()) as Record<string, unknown>;
    const state = (await (
      await s.fetch(`/sessions/t1/state?workdir=${encodeURIComponent(project)}`)
    ).json()) as Record<string, unknown>;
    expect(reload.effects).toEqual({ agent_rebuilt: true });
    expect(switched.notices).toEqual([{ level: "info", text: "model → other-model" }]);
    expect(switched.effects).toEqual({ model: "other-model" });
    expect(state.model).toBe("other-model");
    expect(built).toEqual(["t1", "t1"]);
    // выбор запомнен для следующего запуска (`luna run` возьмёт ту же модель)
    const next = loadConfig({ env, cwd: project });
    expect([next.provider, next.model]).toEqual(["anthropic", "other-model"]);
  });

  test("test_commands_that_need_no_agent_work_with_a_broken_config", async () => {
    writeFileSync(join(project, ".luna.toml"), "[agent\n"); // не разбирается
    registerPlan();
    testCommand("/t-agent", "read", (env) => commandResult({ text: String(env.agent()) }), true);
    const { s } = start();
    const plan = await cmd(s, "/t-plan");
    expect(plan.status).toBe(200);
    // команде, которой нужен агент, сборка не удалась — уведомление, а не 500
    const agent = (await (await cmd(s, "/t-agent")).json()) as Record<string, unknown>;
    expect(agent.notices).toEqual([
      {
        level: "error",
        text: "/t-agent failed: the agent could not be built; fix the config and /reload",
      },
    ]);
  });

  test("test_undo_redo_rewind_are_409_while_background_tasks_run", async () => {
    registerPlan();
    const { app, s } = start();
    const runtime = await app.state.runtimes.get("t1", project);
    const gate = Promise.withResolvers<void>();
    const handle = runtime.background.start("slow", () => gate.promise.then(() => "done"), {
      session: runtime.session,
    });
    try {
      const codes: number[] = [];
      for (const line of ["/undo --yes", "/redo", "/rewind 1 --yes"]) {
        codes.push((await cmd(s, line)).status);
      }
      expect(codes).toEqual([409, 409, 409]);
      expect((await cmd(s, "/t-plan")).status).toBe(200);
    } finally {
      gate.resolve();
      await runtime.background.wait(handle);
    }
  });
});

describe("command routes", () => {
  test("an agent command gets the session's agent; others do not build it", async () => {
    testCommand("/t-agent", "read", (env) => commandResult({ text: typeof env.agent() }), true);
    testCommand("/t-read", "read", () => commandResult({ text: "read" }));
    const built: string[] = [];
    const { s } = start({ built });
    await cmd(s, "/t-read");
    expect(built).toEqual([]);
    const agent = (await (await cmd(s, "/t-agent")).json()) as Record<string, unknown>;
    expect(agent.text).toBe("object");
    expect(built).toEqual(["t1"]);
  });

  test("a user command becomes a prompt; it is a prompt-kind command (409 mid-lock)", async () => {
    const d = join(project, ".luna", "commands");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "greet.md"), "hi $ARGUMENTS");
    const { app, s } = start();
    const result = (await (await cmd(s, "/greet `touch x`")).json()) as Record<string, unknown>;
    expect(result).toEqual({
      text: "",
      notices: [],
      choice: null,
      confirm: null,
      prompt: "hi `touch x`",
      effects: {},
    });
    const runtime = await app.state.runtimes.get("t1", project);
    const gate = Promise.withResolvers<void>();
    const held = runtime.lock.run(() => gate.promise);
    try {
      expect((await cmd(s, "/greet")).status).toBe(409);
    } finally {
      gate.resolve();
      await held;
    }
  });

  test("an unknown command answers the Python error notice", async () => {
    const { s } = start();
    expect(await (await cmd(s, "/nope arg")).json()).toEqual({
      text: "",
      notices: [{ level: "error", text: "неизвестная команда /nope — /help" }],
      choice: null,
      confirm: null,
      prompt: null,
      effects: {},
    });
  });

  test("a session id used with another folder is workdir_mismatch, not run", async () => {
    let ran = 0;
    testCommand("/t-count", "read", () => {
      ran += 1;
      return commandResult();
    });
    const { s } = start();
    expect((await cmd(s, "/t-count")).status).toBe(200);
    const other = join(tmp, "другой");
    mkdirSync(other);
    const resp = await s.fetch("/sessions/t1/command", {
      method: "POST",
      json: { workdir: other, line: "/t-count" },
    });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: "workdir_mismatch" });
    expect(ran).toBe(1);
  });

  test("a body without a line is a 400", async () => {
    const { s } = start();
    const resp = await s.fetch("/sessions/t1/command", {
      method: "POST",
      json: { workdir: project },
    });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ error: "bad_request" });
  });
});

const json = async (resp: Promise<Response> | Response) =>
  (await (await resp).json()) as Record<string, unknown>;
const yolo = () => writeFileSync(join(project, ".luna.toml"), "[agent]\nyolo = true\n");
const writeA = () => FakeProvider.call("write_file", { file_path: "a.txt", content: "x" });

describe("built-in session commands over HTTP (test_server_commands.py, task 2)", () => {
  test("test_plan_command_changes_only_that_session (the real /plan)", async () => {
    const { s } = start();
    expect((await json(cmd(s, "/plan"))).notices).toEqual([
      { level: "info", text: "plan mode: on" },
    ]);
    expect((await json(cmd(s, "/plan on"))).effects).toEqual({ plan: true });
    const state = async (sid: string) =>
      json(s.fetch(`/sessions/${sid}/state?workdir=${encodeURIComponent(project)}`));
    expect((await state("t1")).plan).toBe(true);
    expect((await state("t2")).plan).toBe(false);
  });

  test("test_confirm_round_trip_for_undo", async () => {
    yolo();
    const { s } = start({ default: [writeA(), FakeProvider.text("done")] });
    const nothing = await json(cmd(s, "/undo"));
    await send(s, "t1", project, "write");
    expect(existsSync(join(project, "a.txt"))).toBe(true);
    const asked = await json(cmd(s, "/undo"));
    const confirm = asked.confirm as Record<string, string>;
    const second = await json(cmd(s, confirm.resubmit as string));
    const history = await json(
      s.fetch(`/sessions/t1/messages?workdir=${encodeURIComponent(project)}`),
    );
    expect(nothing.notices).toEqual([{ level: "dim", text: "nothing to undo" }]);
    expect(confirm.question).toBe("undo the last turn «write» (files + conversation)?");
    expect((second.notices as Array<Record<string, unknown>>)[0]?.level).toBe("info");
    expect(second.effects).toEqual({ undo_depth: 0 });
    expect(existsSync(join(project, "a.txt"))).toBe(false);
    expect(history.messages).toEqual([]);
    // /redo возвращает и файл, и разговор
    const redo = await json(cmd(s, "/redo"));
    expect((redo.notices as Array<Record<string, unknown>>)[0]?.level).toBe("info");
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("x");
  });

  test("test_init_command_does_not_arm_a_reload_by_itself", async () => {
    const { app, s } = start();
    const result = await json(cmd(s, "/init"));
    const runtime = await app.state.runtimes.get("t1", project);
    expect(result.prompt).toBe(initPrompt(runtime.workdir));
    expect(result.effects).toEqual({ reload_after_turn: true });
    expect(runtime.reloadAfterTurn).toBe(false);
  });

  test("test_diff_and_compact_act_on_the_core_session", async () => {
    const { s } = start({ default: [FakeProvider.text("ok")] });
    const diff = await json(cmd(s, "/diff"));
    await send(s, "t1", project, "hi");
    const compact = await json(cmd(s, "/compact"));
    expect(diff.notices).toEqual([{ level: "dim", text: "no changes this session" }]);
    expect(["dim", "info"]).toContain(
      (compact.notices as Array<Record<string, unknown>>)[0]?.level as string,
    );
  });

  test("/diff shows the session's file changes as a diff block", async () => {
    yolo();
    const { s } = start({ default: [writeA(), FakeProvider.text("done")] });
    await send(s, "t1", project, "write");
    const diff = await json(cmd(s, "/diff"));
    expect(String(diff.text).startsWith("```diff\n")).toBe(true);
    expect(String(diff.text)).toContain("+x");
  });

  test("test_new_core_commands_over_http", async () => {
    const { s } = start({ default: [FakeProvider.text("ok"), FakeProvider.text("side answer")] });
    await send(s, "t1", project, "hello");
    const tools = await json(cmd(s, "/tools"));
    const btw = await json(cmd(s, "/btw and?"));
    const asked = await json(cmd(s, "/rewind"));
    const done = await json(cmd(s, "/rewind 1 --yes"));
    const history = await json(
      s.fetch(`/sessions/t1/messages?workdir=${encodeURIComponent(project)}`),
    );
    const fork = await json(cmd(s, "/fork"));
    expect(String(tools.text)).toContain("write_todos");
    expect(btw.text).toBe("side answer");
    expect((asked.confirm as Record<string, unknown>).resubmit).toBe("/rewind 1 --yes");
    expect(done.effects).toEqual({ undo_depth: 0 });
    expect(history.messages).toEqual([]);
    expect((fork.effects as Record<string, unknown>).session).not.toBe("t1");
  });

  test("test_read_command_does_not_save_state (/context)", async () => {
    const { app, s } = start();
    const runtime = await app.state.runtimes.get("t1", project);
    let saves = 0;
    const save = runtime.save.bind(runtime);
    runtime.save = () => {
      saves += 1;
      save();
    };
    await cmd(s, "/context");
    expect(saves).toBe(0);
    // /add пишет закреплённые файлы в состояние сессии сервера
    expect((await json(cmd(s, "/add a.py"))).effects).toEqual({ pinned: 1 });
    expect(saves).toBe(1);
    expect(runtime.state.pinned.paths).toEqual(["a.py"]);
    const state = await json(s.fetch(`/sessions/t1/state?workdir=${encodeURIComponent(project)}`));
    expect(state.pinned).toEqual(["a.py"]);
  });

  test("/plan works with a broken config; /verify reports the config error", async () => {
    writeFileSync(join(project, ".luna.toml"), "[agent\n");
    const { s } = start();
    expect((await cmd(s, "/plan")).status).toBe(200);
    const verify = await json(cmd(s, "/verify"));
    const text = String((verify.notices as Array<Record<string, unknown>>)[0]?.text);
    expect(text.startsWith("/verify failed: ")).toBe(true);
  });

  test("/steer mid-turn is queued for the next step (a read command)", async () => {
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const { app, s } = start({
      default: [FakeProvider.text("done"), FakeProvider.text("again")],
      wrap: (provider) => gated(provider, gate.promise, () => reached.resolve()),
    });
    const bg = await s.fetch("/sessions/t1/background", {
      method: "POST",
      json: { workdir: project, content: "wait" },
    });
    expect(bg.status).toBe(200);
    await reached.promise;
    try {
      const steer = await cmd(s, "/steer check tests");
      expect(steer.status).toBe(200);
      expect((await steer.json()) as Record<string, unknown>).toMatchObject({
        notices: [{ level: "dim", text: "queued — the agent reads it at the next step" }],
      });
    } finally {
      gate.resolve();
      await app.state.manager.wait("t1");
    }
  });

  test("/fork: the branch opened through the registry has its own undo journal", async () => {
    yolo();
    const { app, s } = start({ default: [writeA(), FakeProvider.text("done")] });
    await send(s, "t1", project, "write");
    const runtime = await app.state.runtimes.get("t1", project);
    expect(runtime.session.undoJournal).not.toBeNull();
    const child = await runtime.fork();
    expect(child.id).not.toBe("t1");
    expect(child.messages().length).toBe(runtime.session.messages().length);
    // свой журнал ветка получает, когда клиент её открывает: через реестр runtime'ов
    const branch = await app.state.runtimes.get(child.id, project);
    expect(branch.session.undoJournal).not.toBeNull();
    expect(branch.session.undoJournal?.sessionId).toBe(child.id);
    expect(branch.session.undoJournal?.dir).not.toBe(runtime.session.undoJournal?.dir);
    const fork = await json(cmd(s, "/fork"));
    expect(
      app.state.runtimes.log.info(String((fork.effects as Record<string, unknown>).session)),
    ).not.toBeNull();
  });

  test("/export over HTTP writes inside the project and refuses ../", async () => {
    const { s } = start({ default: [FakeProvider.text("ok")] });
    await send(s, "t1", project, "hello");
    const out = await json(cmd(s, "/export notes.md"));
    expect(out.effects).toEqual({ path: "notes.md" });
    expect(readFileSync(join(project, "notes.md"), "utf8")).toContain("## You");
    const outside = await json(cmd(s, "/export ../escape.md"));
    expect((outside.notices as Array<Record<string, unknown>>)[0]?.level).toBe("error");
    expect(existsSync(join(tmp, "escape.md"))).toBe(false);
  });
});

describe("/reload on the server (PY test_session_reload.py)", () => {
  test("test_reload_swaps_the_bundle_and_closes_the_old_one", async () => {
    const built: string[] = [];
    const { app, s } = start({ built });
    const runtime = await app.state.runtimes.get("t1", project);
    const closed: string[] = [];
    const track = async (tag: string) => {
      const bundle = await runtime.bundle();
      const close = bundle.close.bind(bundle);
      bundle.close = async () => {
        closed.push(tag);
        await close();
      };
    };
    await track("first");
    const reload = await json(cmd(s, "/reload"));
    await track("second");
    await json(cmd(s, "/reload"));
    await track("third");
    expect(reload.notices).toEqual([{ level: "info", text: "reloaded — capabilities refreshed" }]);
    expect(reload.effects).toEqual({ agent_rebuilt: true });
    expect(built).toEqual(["t1", "t1", "t1"]);
    expect(closed).toEqual(["first", "second"]);
  });

  test("test_reload_failure_keeps_the_old_bundle", async () => {
    const { app, s } = start();
    const runtime = await app.state.runtimes.get("t1", project);
    const before = await runtime.bundle();
    let closed = false;
    const close = before.close.bind(before);
    before.close = async () => {
      closed = true;
      await close();
    };
    writeFileSync(join(project, ".luna.toml"), "[agent\n");
    const res = await json(cmd(s, "/reload"));
    const text = String((res.notices as Array<Record<string, unknown>>)[0]?.text);
    expect(text.startsWith("/reload failed: ")).toBe(true);
    expect(await runtime.bundle()).toBe(before);
    expect(closed).toBe(false);
  });

  test("test_auto_reload_rereads_custom_commands (read per request)", async () => {
    const { s } = start();
    expect((await json(cmd(s, "/commands"))).notices).toEqual([
      { level: "dim", text: "(no custom commands)" },
    ]);
    const d = join(project, ".luna", "commands");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "fresh.md"), "fresh $ARGUMENTS\n");
    expect(String((await json(cmd(s, "/commands"))).text)).toContain("/fresh");
    expect((await json(cmd(s, "/fresh you"))).prompt).toBe("fresh you");
  });
});
