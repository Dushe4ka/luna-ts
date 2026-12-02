/**
 * `POST /sessions/{id}/command` и `GET /commands` (порт `PY/tests/test_server_commands.py`).
 * Встроенных команд сессии ещё нет (задачи 2 и 3), поэтому маршруты проверяются тестовыми
 * командами реестра с теми же видами (`read` / `mutate` / `ui`); тесты, которым нужны сами
 * встроенные команды, переносятся в задачи 2 и 3.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, type ModelRequest, type Provider } from "@luna/core";
import {
  type CommandHandler,
  type CommandKind,
  commandResult,
  REGISTRY,
  register,
} from "../src/commands/index.ts";
import type { LunaApp } from "../src/server/app.ts";
import {
  cleanup,
  type Env,
  type MakeAppOptions,
  makeApp,
  makeEnv,
  type Served,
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
    testCommand("/t-model", "mutate", async (env, arg) => {
      await env.switchModel(arg);
      return commandResult({
        notices: [{ level: "info", text: `model → ${env.config().model}` }],
      });
    });
    const built: string[] = [];
    const { s } = start({ built });
    const reload = (await (await cmd(s, "/t-reload")).json()) as Record<string, unknown>;
    const switched = (await (await cmd(s, "/t-model other-model")).json()) as Record<
      string,
      unknown
    >;
    const state = (await (
      await s.fetch(`/sessions/t1/state?workdir=${encodeURIComponent(project)}`)
    ).json()) as Record<string, unknown>;
    expect(reload.effects).toEqual({ agent_rebuilt: true });
    // `config()` после переключения — уже новая модель (кэш конфига сброшен)
    expect(switched.notices).toEqual([{ level: "info", text: "model → other-model" }]);
    expect(state.model).toBe("other-model");
    expect(built).toEqual(["t1", "t1"]);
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
