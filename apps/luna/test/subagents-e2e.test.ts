/**
 * Сквозной сценарий фазы 6b: настоящий сервер в процессе + `LunaClient` (`FakeProvider`,
 * временные HOME / XDG, доверенная git-папка, без сети). Провайдер сессии раздаёт сценарии по
 * тексту задачи (как `Routing` задачи 5): родителю — его сценарий, ребёнку — свой.
 *
 * 1. `task` с `general-purpose` → ребёнок пишет файл → подтверждение `<child>:<call>` с
 *    описанием `general-purpose › …` в потоке родителя → approve → изменения — patch-файл в
 *    `.luna/worktrees/`, основное дерево не тронуто, дочерняя сессия не видна в списке.
 * 2. `task(background: true)` с `execute` → подтверждение вне хода; клиент, подключившийся
 *    после события, видит его в `/events` → approve → `background_done`; `task_status` — `done`.
 * 3. Новый профиль в `.luna/subagents.toml` вызывается в том же ходе без `/reload`.
 * 4. `/agents` показывает профиль и фоновую задачу.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LunaClient } from "@luna/client";
import { FakeProvider, type ModelRequest, type Provider, type ScriptItem } from "@luna/core";
import { type Message, messageText, type TurnEvent } from "@luna/protocol";
import { bypassProxyForLocal } from "../src/noproxy.ts";
import {
  cleanup,
  type Env,
  makeApp,
  makeEnv,
  type Served,
  serve,
  until,
} from "./support/server.ts";

// `fetch` Bun отправил бы запросы на 127.0.0.1 через `HTTP_PROXY` (вместе с токеном).
const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
beforeAll(() => bypassProxyForLocal(process.env));
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const HAS_GIT = Bun.which("git") !== null;

let tmp: string;
let env: Env;
let project: string;
let served: Served | null = null;
let client: LunaClient | null = null;

/** git самого теста над его временным каталогом (код Luna над `.git` пользователя git не запускает). */
function git(...args: string[]): void {
  const r = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "gc.auto=0",
      "-c",
      "maintenance.auto=false",
      ...args,
    ],
    { cwd: project, env: { ...process.env } },
  );
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

beforeEach(() => {
  ({ tmp, env } = makeEnv("субагенты-e2e-"));
  tmp = realpathSync.native(tmp);
  project = join(tmp, "проект с пробелом");
  mkdirSync(project);
  if (!HAS_GIT) return;
  git("init", "-q");
  writeFileSync(join(project, "README.md"), "# проект\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
});
afterEach(async () => {
  try {
    await client?.close();
    await served?.close();
  } finally {
    client = null;
    served = null;
    cleanup(tmp);
  }
});

const PARENT_TEXT = (request: ModelRequest): string =>
  JSON.stringify(request.messages.at(-1) ?? null);

/**
 * Провайдер сессии: ребёнку (первое сообщение содержит метку маршрута) — его сценарий, иначе —
 * родителю. Шаг родителя после запуска фоновой задачи можно придержать (`hold`), чтобы ход был
 * жив, пока фоновый ребёнок спрашивает и заканчивает.
 */
class Router implements Provider {
  readonly name = "fake";
  readonly routes: Record<string, FakeProvider>;
  readonly parentRequests: ModelRequest[] = [];
  hold: Promise<void> | null = null;

  constructor(
    private readonly parent: FakeProvider,
    routes: Record<string, ScriptItem[]>,
  ) {
    this.routes = Object.fromEntries(
      Object.entries(routes).map(([k, v]) => [k, new FakeProvider(v)]),
    );
  }

  async *stream(request: ModelRequest) {
    const first = messageText(request.messages[0] as Message);
    const key = Object.keys(this.routes).find((k) => first.includes(k));
    if (key !== undefined) {
      yield* (this.routes[key] as FakeProvider).stream(request);
      return;
    }
    this.parentRequests.push(request);
    const hold = this.hold;
    if (hold !== null && PARENT_TEXT(request).includes("started background task")) {
      this.hold = null;
      await hold;
    }
    yield* this.parent.stream(request);
  }
}

const approve = { type: "approve" } as const;

type Request = { call_id: string; name: string; description?: string };
const requestsOf = (event: TurnEvent): Request[] =>
  event.event === "approval_needed" ? (event.value.action_requests as unknown as Request[]) : [];

/** Ход через `LunaClient.send`; `decide` — каждое подтверждение в потоке получает approve. */
async function turn(c: LunaClient, sid: string, text: string, decide = true): Promise<TurnEvent[]> {
  const events: TurnEvent[] = [];
  for await (const event of c.send(sid, text, { workdir: project })) {
    events.push(event);
    if (decide) for (const r of requestsOf(event)) await c.decide(sid, r.call_id, approve);
  }
  return events;
}

const finished = (events: TurnEvent[]) =>
  events.flatMap((e) => (e.event === "tool_finished" ? [{ name: e.name, ok: e.ok }] : []));

test.skipIf(!HAS_GIT)(
  "subagents end to end: worktree patch, background approvals, live subagents.toml, /agents",
  async () => {
    const profile =
      '[subagent.auditor]\ndescription = "Audit the code for risks."\n' +
      'prompt = "You audit the code and report risks."\n';
    let router: Router | undefined;
    const app = makeApp(env, {
      default: [
        // ход 1: пишущий ребёнок в worktree
        FakeProvider.call(
          "task",
          { description: "ROUTE-WRITE: create new.txt", subagent_type: "general-purpose" },
          "t1",
        ),
        FakeProvider.text("ход 1 готов"),
        // ход 2: фоновый ребёнок с execute
        FakeProvider.call(
          "task",
          {
            description: "ROUTE-EXEC: run echo",
            subagent_type: "general-purpose",
            background: true,
          },
          "t2",
        ),
        FakeProvider.text("ход 2 готов"),
        // ход 3: статус фоновой задачи
        FakeProvider.call("task_status", {}, "t3"),
        FakeProvider.text("ход 3 готов"),
        // ход 4: новый профиль и его вызов в том же ходе
        FakeProvider.call(
          "write_file",
          { file_path: ".luna/subagents.toml", content: profile },
          "p1",
        ),
        FakeProvider.call(
          "task",
          { description: "ROUTE-AUDIT: audit README", subagent_type: "auditor" },
          "p2",
        ),
        FakeProvider.text("ход 4 готов"),
      ],
      wrap: (provider) => {
        router = new Router(provider, {
          "ROUTE-WRITE": [
            FakeProvider.call("write_file", { file_path: "new.txt", content: "из worktree" }, "w1"),
            FakeProvider.text("wrote new.txt"),
          ],
          "ROUTE-EXEC": [
            FakeProvider.call("execute", { command: "echo hi" }, "x1"),
            FakeProvider.text("echo finished"),
          ],
          "ROUTE-AUDIT": [FakeProvider.text("no risks found")],
        });
        return router;
      },
    });
    served = serve(app);
    client = new LunaClient({ baseUrl: served.base, token: "t" });
    const c = client;
    const sid = await c.createSession(project);

    // --- 1. пишущий ребёнок: подтверждение в потоке родителя, patch-файл, дерево не тронуто
    const first = await turn(c, sid, "go");
    expect(first.at(-1)?.event).toBe("turn_done");
    const asked = first.flatMap(requestsOf);
    expect(asked).toHaveLength(1);
    const [childId, call] = (asked[0]?.call_id ?? "").split(":");
    expect(call).toBe("w1");
    expect(childId).toBeTruthy();
    expect(asked[0]?.name).toBe("write_file");
    expect(asked[0]?.description?.startsWith("general-purpose › ")).toBe(true);
    expect(finished(first)).toContainEqual({ name: "task", ok: true });
    const patch = `.luna/worktrees/${childId}.patch`;
    const result = PARENT_TEXT(router?.parentRequests[1] as ModelRequest);
    expect(result).toContain(`git apply --binary ${patch}`);
    expect(existsSync(join(project, "new.txt"))).toBe(false);
    expect(existsSync(join(project, ".luna", "worktrees", `${childId}.patch`))).toBe(true);
    expect(existsSync(join(project, ".luna", "worktrees", ".gitignore"))).toBe(true);
    expect((await c.listSessions(project)).map((s) => s.id)).toEqual([sid]);

    // --- 2. фоновый ребёнок спрашивает вне хода; поздний клиент видит запрос и решает
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    (router as Router).hold = held;
    // этот клиент подтверждения вне хода не решает: их решает поздний клиент
    const second = turn(c, sid, "background", false);
    const runtime = app.state.runtimes.peek(sid);
    await until(() => (runtime?.pendingOutOfTurn().length ?? 0) > 0, 20_000);
    const late = new LunaClient({ baseUrl: served.base, token: "t" });
    const seen: TurnEvent[] = [];
    try {
      for await (const event of late.attach(sid)) {
        seen.push(event);
        for (const r of requestsOf(event)) await late.decide(sid, r.call_id, approve);
        if (event.event === "background_done") release();
      }
    } finally {
      release();
      await late.close();
    }
    const outOfTurn = seen.flatMap(requestsOf);
    expect(outOfTurn).toHaveLength(1);
    expect(outOfTurn[0]?.name).toBe("execute");
    expect(outOfTurn[0]?.call_id).toMatch(/^[^:]+:x1$/);
    expect(outOfTurn[0]?.description?.startsWith("general-purpose › ")).toBe(true);
    const done = seen.find((e) => e.event === "background_done");
    expect(done).toMatchObject({ ok: true });
    expect(seen.at(-1)?.event).toBe("turn_done");
    expect((await second).at(-1)?.event).toBe("turn_done");
    expect(runtime?.pendingOutOfTurn()).toEqual([]);

    // следующий ход: task_status показывает done
    const third = await turn(c, sid, "status");
    expect(finished(third)).toEqual([{ name: "task_status", ok: true }]);
    const handle = done?.event === "background_done" ? done.handle : "";
    const status = PARENT_TEXT(router?.parentRequests.at(-1) as ModelRequest);
    expect(status).toContain(`${handle} · general-purpose: ROUTE-EXEC: run echo · done`);

    // --- 3. новый профиль из subagents.toml — в том же ходе, без /reload
    const fourth = await turn(c, sid, "profile");
    expect(fourth.at(-1)?.event).toBe("turn_done");
    expect(
      first
        .concat(fourth)
        .flatMap(requestsOf)
        .map((r) => r.name),
    ).toEqual(["write_file", "write_file"]);
    expect(finished(fourth)).toEqual([
      { name: "write_file", ok: true },
      { name: "task", ok: true },
    ]);
    expect(JSON.stringify(router?.parentRequests.at(-1))).toContain("no risks found");
    expect(fourth.some((e) => e.event === "reload_requested")).toBe(false);
    expect(JSON.stringify(fourth)).not.toContain("auto-reloaded");

    // --- 4. /agents: профиль из шага 3 и фоновая задача из шага 2
    const agents = await c.runCommand(sid, "/agents", project);
    expect(agents.text).toContain("- **auditor** — Audit the code for risks.");
    expect(agents.text).toContain(`- ${handle} · general-purpose: ROUTE-EXEC: run echo · done`);
    expect(JSON.stringify(agents.notices)).not.toContain("auto-reloaded");
  },
  90_000,
);
