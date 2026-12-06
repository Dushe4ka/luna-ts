/**
 * ACP-агент поверх машинерии сервера (перенос `PY/packages/luna-core/tests/test_acp.py` +
 * рулинги R2/R3/R11/R12 фазы 6c). Агент и клиент SDK соединяются в процессе, без stdio.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ClientConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import { agent, client, RequestError } from "@agentclientprotocol/sdk";
import {
  AgentManager,
  EventLog,
  FakeProvider,
  type ModelRequest,
  type Provider,
  type ScriptItem,
  Session,
  toAbsPath,
} from "@luna/core";
import { type ApprovalRequest, assistantMessage, messageText, userMessage } from "@luna/protocol";
import { type AcpAgentOptions, askPermission, createAcpApp } from "../src/acp/agent.ts";
import { makeSessionBuild, RuntimeRegistry } from "../src/server/runtime.ts";
import { defaultTurnDeps } from "../src/server/turns.ts";
import { NOT_TRUSTED_MESSAGE } from "../src/trust.ts";
import { cleanup, type Env, makeEnv, until } from "./support/server.ts";

let tmp: string;
let env: Env;
let project: string;
let log: EventLog;
let registry: RuntimeRegistry;
let providers: FakeProvider[];
let script: ScriptItem[];
/** Обёртка провайдера сессии (маршрутизация ребёнку в тесте фоновой задачи). */
let wrap: ((provider: FakeProvider) => Provider) | null;
const connections: ClientConnection[] = [];

beforeEach(() => {
  ({ tmp, env } = makeEnv("acp-"));
  project = join(tmp, "проект");
  mkdirSync(project);
  project = realpathSync.native(project);
  log = new EventLog(join(tmp, "log.db"));
  providers = [];
  script = [FakeProvider.text("ok")];
  wrap = null;
  registry = new RuntimeRegistry(
    makeSessionBuild({
      env,
      providerFactory: () => {
        const provider = new FakeProvider([...script]);
        providers.push(provider);
        return wrap === null ? provider : wrap(provider);
      },
    }),
    { log, manager: new AgentManager(), env },
  );
});

afterEach(async () => {
  for (const conn of connections.splice(0)) conn.close();
  await registry.aclose();
  log.close();
  cleanup(tmp);
});

type Answer = (
  params: RequestPermissionRequest,
  signal: AbortSignal,
) => RequestPermissionResponse | Promise<RequestPermissionResponse>;

interface Harness {
  conn: ClientConnection;
  updates: SessionUpdate[];
  permissions: RequestPermissionRequest[];
}

/** Клиент SDK, соединённый с ACP-агентом; ответ на подтверждения задаёт `answer`. */
async function connect(
  opts: {
    answer?: Answer;
    trusted?: (cwd: string) => boolean;
    turnDeps?: AcpAgentOptions["turnDeps"];
  } = {},
): Promise<Harness> {
  const updates: SessionUpdate[] = [];
  const permissions: RequestPermissionRequest[] = [];
  const answer: Answer =
    opts.answer ?? (() => ({ outcome: { outcome: "selected", optionId: "allow_once" } }));
  const clientApp = client()
    .onNotification("session/update", (ctx) => {
      updates.push(ctx.params.update);
    })
    .onRequest("session/request_permission", (ctx) => {
      permissions.push(ctx.params);
      return answer(ctx.params, ctx.signal);
    });
  const app = createAcpApp({
    log,
    registry,
    env,
    trusted: opts.trusted ?? (() => true),
    ...(opts.turnDeps ? { turnDeps: opts.turnDeps } : {}),
  });
  const conn = clientApp.connect(app);
  connections.push(conn);
  await conn.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  return { conn, updates, permissions };
}

const newSession = async (h: Harness, cwd = project): Promise<string> =>
  (await h.conn.agent.request("session/new", { cwd, mcpServers: [] })).sessionId;

const prompt = (h: Harness, sessionId: string, text: string) =>
  h.conn.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });

const writeCall = (path = "a.txt", callId = "w1") =>
  FakeProvider.call("write_file", { file_path: path, content: "x" }, callId);

/** Ошибка запроса как `RequestError` (код и данные). */
async function failure(promise: Promise<unknown>): Promise<RequestError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(RequestError);
    return err as RequestError;
  }
  throw new Error("the request did not fail");
}

const kinds = (updates: readonly SessionUpdate[]) => updates.map((u) => u.sessionUpdate);

test("initialize: agentInfo и loadSession", async () => {
  const clientApp = client();
  const conn = clientApp.connect(createAcpApp({ log, registry, env, trusted: () => true }));
  connections.push(conn);
  const res = await conn.agent.request("initialize", { protocolVersion: 1 });
  expect(res.protocolVersion).toBe(1);
  expect(res.agentInfo).toMatchObject({ name: "luna", title: "Luna" });
  expect(typeof res.agentInfo?.version).toBe("string");
  expect(res.agentCapabilities).toMatchObject({
    loadSession: true,
    promptCapabilities: { image: true, embeddedContext: true },
  });
});

describe("ход", () => {
  test("полный ход: подтверждение, обновления, файл, журнал undo (R2)", async () => {
    script = [writeCall(), FakeProvider.text("готово")];
    const h = await connect();
    const sid = await newSession(h);
    const res = await prompt(h, sid, "запиши файл");
    expect(res.stopReason).toBe("end_turn");
    const k = kinds(h.updates);
    expect(k).toContain("tool_call");
    expect(k).toContain("agent_message_chunk");
    expect(h.updates).toContainEqual(
      expect.objectContaining({ sessionUpdate: "tool_call_update", status: "completed" }),
    );
    expect(h.permissions).toHaveLength(1);
    expect(h.permissions[0]?.toolCall).toMatchObject({ toolCallId: "w1", kind: "edit" });
    expect(existsSync(join(project, "a.txt"))).toBe(true);
    const runtime = await registry.get(sid, project);
    expect(await runtime.session.undoDepth()).toBe(1);
    // заголовок сессии — из первой строки хода
    expect(log.info(sid)?.title).toBe("запиши файл");
  });

  test("allow_always сохраняет правило: второй такой же вызов не спрашивает", async () => {
    script = [writeCall("a.txt", "w1"), writeCall("a.txt", "w2"), FakeProvider.text("ok")];
    const h = await connect({
      answer: () => ({ outcome: { outcome: "selected", optionId: "allow_always" } }),
    });
    const sid = await newSession(h);
    const res = await prompt(h, sid, "пиши дважды");
    expect(res.stopReason).toBe("end_turn");
    expect(h.permissions.map((p) => p.toolCall.toolCallId)).toEqual(["w1"]);
    const done = h.updates.filter(
      (u) => u.sessionUpdate === "tool_call_update" && u.status === "completed",
    );
    expect(done).toHaveLength(2);
  });

  test("отказ клиента: tool_call_update failed, файла нет", async () => {
    script = [writeCall(), FakeProvider.text("понял")];
    const h = await connect({
      answer: () => ({ outcome: { outcome: "selected", optionId: "reject_once" } }),
    });
    const sid = await newSession(h);
    const res = await prompt(h, sid, "запиши");
    expect(res.stopReason).toBe("end_turn");
    expect(h.updates).toContainEqual(
      expect.objectContaining({ sessionUpdate: "tool_call_update", status: "failed" }),
    );
    expect(existsSync(join(project, "a.txt"))).toBe(false);
  });

  test("Review Focus 4: session/cancel во время подтверждения → cancelled", async () => {
    script = [writeCall(), FakeProvider.text("не должно")];
    const asked = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    let wasAborted = false;
    const h = await connect({
      // клиент не отвечает вовсе: только замечает отмену запроса
      answer: (_params, signal) => {
        asked.resolve();
        signal.addEventListener("abort", () => {
          wasAborted = true;
          aborted.resolve();
        });
        return new Promise<RequestPermissionResponse>(() => {});
      },
    });
    const sid = await newSession(h);
    const started = Date.now();
    const pending = prompt(h, sid, "запиши");
    await asked.promise;
    await h.conn.agent.notify("session/cancel", { sessionId: sid });
    const res = await pending;
    expect(res.stopReason).toBe("cancelled");
    expect(Date.now() - started).toBeLessThan(5000);
    await Promise.race([aborted.promise, Bun.sleep(3000)]);
    expect(wasAborted).toBe(true);
    expect(existsSync(join(project, "a.txt"))).toBe(false);
    const runtime = await registry.get(sid, project);
    expect(runtime.session.pendingApprovals()).toEqual([]);
  });

  test("ошибка обработчика request_permission у клиента → отказ cancelled in the editor", async () => {
    script = [writeCall(), FakeProvider.text("понял")];
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = await connect({
        answer: () => {
          throw new Error("boom");
        },
      });
      const sid = await newSession(h);
      const res = await prompt(h, sid, "запиши");
      expect(res.stopReason).toBe("end_turn");
      expect(existsSync(join(project, "a.txt"))).toBe(false);
      const [, second] = providers.at(-1)?.requests ?? [];
      expect(JSON.stringify(second?.messages.at(-1)?.content)).toContain("cancelled in the editor");
      const runtime = await registry.get(sid, project);
      expect(runtime.session.pendingApprovals()).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  test("второй prompt во время первого — session is busy (R12)", async () => {
    script = [writeCall(), FakeProvider.text("ok")];
    const asked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<RequestPermissionResponse>();
    const h = await connect({
      answer: () => {
        asked.resolve();
        return release.promise;
      },
    });
    const sid = await newSession(h);
    const first = prompt(h, sid, "запиши");
    await asked.promise;
    const err = await failure(prompt(h, sid, "ещё"));
    expect(err.code).toBe(-32600);
    expect(err.data).toEqual({ sessionId: sid, reason: "session is busy" });
    release.resolve({ outcome: { outcome: "selected", optionId: "allow_once" } });
    expect((await first).stopReason).toBe("end_turn");
  });

  test("@file: содержимое файла уходит в ход (prepareTurn)", async () => {
    writeFileSync(join(project, "a.txt"), "СОДЕРЖИМОЕ-ФАЙЛА\n");
    const h = await connect();
    const sid = await newSession(h);
    await prompt(h, sid, "посмотри @a.txt");
    const request = providers.at(-1)?.requests[0];
    expect(JSON.stringify(request?.messages.at(-1)?.content)).toContain("СОДЕРЖИМОЕ-ФАЙЛА");
  });

  test("картинка из промпта доходит до провайдера как ImageBlock", async () => {
    const h = await connect();
    const sid = await newSession(h);
    await h.conn.agent.request("session/prompt", {
      sessionId: sid,
      prompt: [
        { type: "text", text: "что тут?" },
        { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
      ],
    });
    const content = providers.at(-1)?.requests[0]?.messages.at(-1)?.content ?? [];
    expect(content).toContainEqual({ type: "image", media_type: "image/png", data: "aGVsbG8=" });
  });

  test("ошибка подготовки хода — одно сообщение и end_turn", async () => {
    writeFileSync(join(project, ".luna.toml"), "[agent\nbroken");
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = await connect();
      const sid = await newSession(h);
      const res = await prompt(h, sid, "привет");
      expect(res.stopReason).toBe("end_turn");
      expect(h.updates).toHaveLength(1);
      const [only] = h.updates;
      expect(only?.sessionUpdate).toBe("agent_message_chunk");
      expect(JSON.stringify(only)).toContain("Не удалось подготовить ход: ");
    } finally {
      errors.mockRestore();
    }
  });
});

describe("сессии", () => {
  const unknown = {
    sessionId: "nope",
    reason: "unknown session: create it with session/new or open it with session/load",
  };

  test("prompt и load неизвестной сессии — invalid_params", async () => {
    const h = await connect();
    const err = await failure(prompt(h, "nope", "hi"));
    expect(err.code).toBe(-32602);
    expect(err.data).toEqual(unknown);
    const load = await failure(
      h.conn.agent.request("session/load", { sessionId: "nope", cwd: project, mcpServers: [] }),
    );
    expect(load.code).toBe(-32602);
    expect(load.data).toEqual(unknown);
  });

  test("prompt сессии из журнала, не открытой этим соединением, — unknown", async () => {
    const sid = log.create(toAbsPath(project));
    const h = await connect();
    const err = await failure(prompt(h, sid, "hi"));
    expect(err.code).toBe(-32602);
    expect((err.data as { sessionId: string }).sessionId).toBe(sid);
  });

  test("load повторяет транскрипт и строит рантайм в папке сессии", async () => {
    const sid = log.create(toAbsPath(project));
    log.append(sid, "user", { message: userMessage("вопрос") });
    log.append(sid, "assistant", {
      message: assistantMessage([{ type: "text", text: "ответ" }]),
    });
    const other = join(tmp, "другая");
    mkdirSync(other);
    const h = await connect();
    const res = await h.conn.agent.request("session/load", {
      sessionId: sid,
      cwd: other,
      mcpServers: [],
    });
    expect(res).toEqual({});
    expect(h.updates).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "вопрос" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ответ" } },
    ]);
    expect(registry.peek(sid)?.workdir).toBe(project);
    // загруженная сессия известна соединению
    expect((await prompt(h, sid, "дальше")).stopReason).toBe("end_turn");
    const texts = (await registry.get(sid, project)).session.messages().map(messageText);
    expect(texts).toContain("дальше");
  });

  test("недоверенная папка — session/new и session/load отказывают (R3)", async () => {
    const sid = log.create(toAbsPath(project));
    const h = await connect({ trusted: () => false });
    const err = await failure(newSession(h));
    expect(err.code).toBe(-32602);
    expect(err.data).toEqual({ cwd: project, reason: NOT_TRUSTED_MESSAGE });
    const load = await failure(
      h.conn.agent.request("session/load", { sessionId: sid, cwd: project, mcpServers: [] }),
    );
    expect(load.code).toBe(-32602);
    expect(load.data).toEqual({ cwd: project, reason: NOT_TRUSTED_MESSAGE });
    expect(registry.peek(sid)).toBeNull();
  });
});

test("подтверждение субагента <child>:<call> доходит до ребёнка", async () => {
  const parent = Session.create(log, toAbsPath(project));
  const child = Session.create(log, toAbsPath(project));
  parent.adopt(child);
  const decided = child.expectDecision("c1");
  const request: ApprovalRequest = {
    call_id: `${child.id}:c1`,
    name: "execute",
    args: { command: "ls" },
    description: "ls",
    suggested_rule: "",
  };
  const clientApp = client().onRequest("session/request_permission", () => ({
    outcome: { outcome: "selected", optionId: "allow_once" },
  }));
  await agent().connectWith(clientApp, (ctx) =>
    askPermission(ctx, parent.id, parent, request, new AbortController().signal),
  );
  expect(await decided).toEqual({ type: "approve" });
  expect(parent.pendingApprovals()).toEqual([]);
});

describe("review follow-ups", () => {
  test("закрытие соединения отменяет идущий ход", async () => {
    script = [writeCall(), FakeProvider.text("не должно")];
    const asked = Promise.withResolvers<void>();
    const h = await connect({
      answer: () => {
        asked.resolve();
        return new Promise<RequestPermissionResponse>(() => {});
      },
    });
    const sid = await newSession(h);
    const pending = prompt(h, sid, "запиши").catch(() => null);
    await asked.promise;
    const runtime = await registry.get(sid, project);
    expect(runtime.session.busy).toBe(true);
    h.conn.close();
    await until(() => !runtime.session.busy, 5000);
    await pending;
    expect(existsSync(join(project, "a.txt"))).toBe(false);
    expect(runtime.session.pendingApprovals()).toEqual([]);
  });

  test("второй prompt во время подготовки — session is busy (R12)", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const base = defaultTurnDeps(env);
    const h = await connect({
      turnDeps: {
        prepareTurn: base.prepareTurn,
        deliverNotices: base.deliverNotices,
        beforeTurn: async (state) => {
          entered.resolve();
          await release.promise;
          await base.beforeTurn(state);
        },
      },
    });
    const sid = await newSession(h);
    const first = prompt(h, sid, "привет");
    await entered.promise;
    const err = await failure(prompt(h, sid, "ещё"));
    expect(err.code).toBe(-32600);
    expect(err.data).toEqual({ sessionId: sid, reason: "session is busy" });
    release.resolve();
    expect((await first).stopReason).toBe("end_turn");
  });

  test("session/cancel во время подготовки не теряется", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const base = defaultTurnDeps(env);
    const h = await connect({
      turnDeps: {
        prepareTurn: base.prepareTurn,
        deliverNotices: base.deliverNotices,
        beforeTurn: async (state) => {
          entered.resolve();
          await release.promise;
          await base.beforeTurn(state);
        },
      },
    });
    const sid = await newSession(h);
    const first = prompt(h, sid, "привет");
    await entered.promise;
    await h.conn.agent.notify("session/cancel", { sessionId: sid });
    await Bun.sleep(50);
    release.resolve();
    expect((await first).stopReason).toBe("cancelled");
    expect(providers.at(-1)?.requests ?? []).toEqual([]);
  });

  test("no such directory: session/new и session/load", async () => {
    const h = await connect();
    const missing = join(tmp, "нет-такой");
    const err = await failure(newSession(h, missing));
    expect(err.code).toBe(-32602);
    expect(err.data).toEqual({ cwd: missing, reason: "no such directory" });
    const sid = log.create(toAbsPath(missing));
    const load = await failure(
      h.conn.agent.request("session/load", { sessionId: sid, cwd: project, mcpServers: [] }),
    );
    expect(load.code).toBe(-32602);
    expect(load.data).toEqual({ cwd: log.info(sid)?.workdir, reason: "no such directory" });
  });
});

const HAS_GIT = Bun.which("git") !== null;

/** git самого теста над временным проектом. */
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
      ...args,
    ],
    { cwd: project, env: { ...process.env } },
  );
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

/** Провайдер: ребёнку с меткой `ROUTE-WRITE` в задаче — его сценарий, иначе — родителю. */
class Router implements Provider {
  readonly name = "fake";
  private readonly child = new FakeProvider([
    FakeProvider.call("write_file", { file_path: "bg.txt", content: "фон" }, "w1"),
    FakeProvider.text("wrote bg.txt"),
  ]);

  constructor(private readonly parent: FakeProvider) {}

  async *stream(request: ModelRequest) {
    const first = request.messages[0];
    const routed = first !== undefined && messageText(first).includes("ROUTE-WRITE");
    yield* (routed ? this.child : this.parent).stream(request);
  }
}

test.skipIf(!HAS_GIT)(
  "фоновый task: подтверждение вне хода доходит до редактора, background_done — обновлением",
  async () => {
    git("init", "-q");
    writeFileSync(join(project, "README.md"), "# проект\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    script = [
      FakeProvider.call(
        "task",
        {
          description: "ROUTE-WRITE: create bg.txt",
          subagent_type: "general-purpose",
          background: true,
        },
        "t1",
      ),
      FakeProvider.text("запустил"),
    ];
    wrap = (provider) => new Router(provider);
    const h = await connect();
    const sid = await newSession(h);
    expect((await prompt(h, sid, "в фоне")).stopReason).toBe("end_turn");
    const done = () =>
      h.updates.find(
        (u) =>
          u.sessionUpdate === "agent_message_chunk" &&
          u.content.type === "text" &&
          u.content.text.includes("background task"),
      );
    await until(() => done() !== undefined, 30_000);
    expect(h.permissions).toHaveLength(1);
    const callId = h.permissions[0]?.toolCall.toolCallId ?? "";
    expect(callId).toMatch(/^[^:]+:w1$/);
    const [childId] = callId.split(":");
    expect(JSON.stringify(done())).toContain("finished");
    // пишущий ребёнок работает в worktree: его изменения — patch-файл проекта
    expect(existsSync(join(project, ".luna", "worktrees", `${childId}.patch`))).toBe(true);
    const runtime = await registry.get(sid, project);
    expect(runtime.pendingOutOfTurn()).toEqual([]);
  },
  60_000,
);
