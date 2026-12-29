import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AutomationLease,
  AutomationRunner,
  PathLocks,
  Session,
  toAbsPath,
  Workspace,
} from "@luna/core";
import { AutomationNode, type AutomationVersion } from "@luna/protocol";
import { type ServerState, shutdown } from "../src/server/app.ts";
import { actionSources, sourceKey } from "../src/server/automation/catalog.ts";
import { AutomationDebug } from "../src/server/automation/debug.ts";
import { type Connection, resolveEnvironment } from "../src/server/automation/environment.ts";
import { runLocal } from "../src/server/automation/local.ts";
import {
  httpConnections,
  pendingHttpApprovals,
  ServiceDispatch,
  ServiceReadFailure,
  ServiceUncertain,
} from "../src/server/automation/service-dispatch.ts";
import { invokeService } from "../src/server/automation/services.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

const service: Connection = {
  id: "office",
  revision: "r1",
  network: "internal",
  purpose: "result",
  url: "https://office.test/reports",
};
const ref = { id: service.id, revision: service.revision };
test("no public transport, only the registered intranet service and a local operation", async () => {
  const { tmp, env } = makeEnv("connections-");
  try {
    const path = join(tmp, "policy.json");
    env.LUNA_PLUGIN_POLICY_FILE = path;
    writeFileSync(path, JSON.stringify({ mode: "intranet", targets: { result: [service.url] } }));
    const environment = resolveEnvironment({ env });
    const calls: string[] = [];
    const ctx = {
      environment,
      current: () => service,
      authorized: () => true,
      signal: new AbortController().signal,
      transport: async (url: string) => {
        calls.push(url);
        return Response.json({ ok: true });
      },
    };
    const job = { kind: "request" as const, ref };
    expect(await invokeService(job, ctx)).toMatchObject({
      status: "succeeded",
      value: { ok: true },
    });
    const other = { ...service, network: "public" as const, url: "https://public.test/" };
    expect(await invokeService(job, { ...ctx, current: () => other })).toMatchObject({
      status: "denied",
    });
    expect(
      await invokeService(job, {
        ...ctx,
        environment: resolveEnvironment({ env, localOnly: true }),
      }),
    ).toMatchObject({ status: "denied" });
    expect(await invokeService({ ...job, ref: { ...ref, revision: "r2" } }, ctx)).toMatchObject({
      status: "denied",
    });
    expect(await invokeService({ ...job, kind: "calendar" }, ctx)).toMatchObject({
      status: "unavailable",
    });
    expect(calls).toEqual([service.url]);
    const timeout = async () => {
      throw Error("timeout");
    };
    expect(await invokeService(job, { ...ctx, transport: timeout })).toMatchObject({
      status: "read_error",
      code: "transient",
    });
    expect(await invokeService({ ...job, kind: "email" }, { ...ctx, method: timeout })).toEqual({
      status: "unavailable",
    });
    for (const response of [new Response("bad json"), new Response(null, { status: 403 })])
      expect(await invokeService(job, { ...ctx, transport: async () => response })).toEqual({
        status: "unavailable",
      });
    const redirect: string[] = [];
    expect(
      await invokeService(job, {
        ...ctx,
        transport: async (url: string) => {
          redirect.push(url);
          return Response.redirect(other.url);
        },
      }),
    ).toMatchObject({ status: "denied" });
    expect(redirect).toEqual([service.url]);
    const local = {
      ...service,
      network: "local" as const,
      url: "http://localhost:2379/api",
      purpose: "model" as const,
    };
    expect(resolveEnvironment({ env, localOnly: true }).allows(local)).toBe(true);
  } finally {
    cleanup(tmp);
  }
});

function scenario(state: ServerState, session: Session, node: AutomationNode) {
  const api = state.automations;
  if (!api) throw Error();
  const version: AutomationVersion = {
    schemaVersion: 1,
    settings: {},
    dependencies: [],
    permissions: [],
    graph: {
      nodes: [{ nodeId: "start", type: "manual", version: 1, config: {}, inputs: {} }, node],
      edges: [{ from: { nodeId: "start", port: "out" }, to: { nodeId: node.nodeId, port: "in" } }],
    },
  };
  const draft = api.save(session.id, {
    title: "Сервис",
    requestId: "create",
    expectedRevision: 0,
    expectedDraftRevision: 0,
    baseVersion: 0,
    content: version,
  });
  const { automationId, draftId } = draft;
  const ref = api.publish(session.id, draftId, {
    automationId,
    expectedRevision: draft.definitionRevision,
    expectedDraftRevision: draft.revision,
    baseVersion: 0,
    requestId: "publish",
    confirmed: true,
  });
  const grant = state.log.automations().grant(session.id, automationId, ref.version);
  if (!grant) throw Error();
  const work: Pick<AutomationLease, "run" | "step"> = {
    run: {
      sessionId: session.id,
      automationId,
      runId: "run",
      version: 1,
      grantId: grant.id,
      grantRevision: grant.revision,
      trigger: { type: "manual", nodeId: "start" },
    },
    step: {
      stepId: "step",
      nodeId: node.nodeId,
      runId: "run",
      input: { id: "item", fields: {} },
      status: "running",
      worker: "worker",
      expiresAt: null,
      generation: 1,
      attempt: 1,
      result: null,
      continuation: null,
      effectKey: null,
    },
  };
  return { work, version, api, ref };
}
const signal = new AbortController().signal;
for (const [type, method] of [
  ["email", "echo_echo"],
  ["calendar", "echo_structured"],
  ["email", "echo_fail"],
  ["calendar", "echo_echo"],
] as const) {
  test(`${type}: ${method}, явное подключение, решение и одно исполнение`, async () => {
    const { tmp, env } = makeEnv();
    const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
    try {
      const { state } = app;
      const session = Session.create(state.log, toAbsPath(tmp));
      const dispatch = () => state.log.automationStore((db) => new ServiceDispatch(state, db));
      mkdirSync(join(tmp, ".luna"), { recursive: true });
      const path = join(tmp, ".luna", "mcp.json");
      const marker = join(tmp, "pid");
      writeFileSync(
        path,
        JSON.stringify({
          mcpServers: {
            echo: {
              command: process.execPath,
              args: [
                join(import.meta.dir, "../../../packages/core/test/fixtures/mcp-echo-server.ts"),
                `--pid-file=${marker}`,
              ],
            },
          },
        }),
      );
      const source = actionSources(state, session.id).find((s) => s.name === "echo");
      if (!source) throw Error();
      expect(existsSync(marker)).toBeFalse();
      const cards = await dispatch().refresh(session.id, sourceKey(source), signal);
      const card = cards.find((c) => c.binding?.name === method);
      const binding = card?.binding;
      if (!binding) throw Error();
      const node = AutomationNode.parse({
        nodeId: "action",
        type,
        version: 1,
        config: type === "calendar" ? { action: card?.type } : { binding },
        inputs: method === "echo_echo" ? { text: { kind: "literal", value: "Проверка" } } : {},
      });
      const { work, version, api, ref } = scenario(state, session, node);
      if (method === "echo_echo" && type === "calendar") {
        const commits = spyOn(api.execution.runner, "commitStep");
        const { runId } = api.execution.manual(session.id, ref.automationId, ref.version, version, {
          action: "run",
          requestId: "start",
          expectedRevision: ref.revision,
        });
        const { runs } = api.execution;
        const wait = async (status: "waiting" | "ok") => {
          for (let i = 0; i < 200; i++) {
            const current = runs.run(runId);
            if (current?.status === status || current?.finishedAt != null) break;
            await Bun.sleep(10);
          }
          expect(runs.run(runId)?.status).toBe(status);
        };
        await wait("waiting");
        const row = state.log.automationStore((db) =>
          db
            .query<{ stepId: string }, [string]>(
              "SELECT stepId FROM automation_steps WHERE runId=? AND status='waiting'",
            )
            .get(runId),
        );
        if (!row) throw Error();
        const data = runs.step(runId, row.stepId)?.continuation?.data;
        if (
          !data ||
          typeof data !== "object" ||
          !("reviewId" in data) ||
          typeof data.reviewId !== "string" ||
          typeof data.revision !== "number"
        )
          throw Error();
        await api.resolveAIApproval(
          session.id,
          runId,
          row.stepId,
          { reviewId: data.reviewId, revision: data.revision },
          "approve",
        );
        await wait("ok");
        const saved = commits.mock.calls.filter(
          ([lease, outcome]) => lease.stepId === row.stepId && outcome.status === "succeeded",
        );
        commits.mockRestore();
        expect(saved).toHaveLength(1);
        expect(saved[0]?.[1]).toMatchObject({ result: { value: "Проверка" } });
        // Завершённый запуск очищает тело шага. Квитанция сохраняется отдельно.
        expect(runs.step(runId, row.stepId)?.status).toBe("succeeded");
        expect(
          state.log.automationStore((db) =>
            db.query("SELECT state FROM automation_effects WHERE sessionId=?").all(session.id),
          ),
        ).toEqual([{ state: "confirmed" }]);
        return;
      }
      const args: Record<string, string> = method === "echo_echo" ? { text: "Проверка" } : {};
      const run = (inputs = args, approval?: Parameters<ServiceDispatch["run"]>[6]) =>
        dispatch().run(work, node, inputs, version, signal, () => true, approval);
      const { ticket } = await run();
      if (!ticket) throw Error();
      let woken = 0;
      const yes = { ticket, decision: "approve" as const, wake: () => !!++woken };
      await expect(run({ text: "замена" }, yes)).rejects.toThrow();
      expect(woken).toBe(0);
      await run(args, yes);
      expect(woken).toBe(1);
      await expect(run(args, yes)).rejects.toThrow();
      expect(woken).toBe(1);
      if (method === "echo_fail") {
        await expect(run()).rejects.toBeInstanceOf(ServiceUncertain);
        await expect(run()).rejects.toBeInstanceOf(ServiceUncertain);
      } else
        expect(await run()).toEqual({
          value: type === "email" ? "Проверка" : { answer: 42, word: "мир" },
        });
      await expect(run()).rejects.toThrow();
      writeFileSync(path, "{}");
      const info = state.log.info(session.id);
      if (!info) throw Error();
      expect(() => dispatch().permissions(info, node, version)).toThrow();
    } finally {
      await shutdown(app);
      cleanup(tmp);
    }
  });
}

test("request: разрешённый внутренний адрес, запрет перенаправления и отзыв", async () => {
  const { tmp, env } = makeEnv();
  const path = join(tmp, "policy.json");
  env.LUNA_PLUGIN_POLICY_FILE = path;
  writeFileSync(path, JSON.stringify({ mode: "intranet", targets: { result: [service.url] } }));
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  try {
    const { state } = app;
    const session = Session.create(state.log, toAbsPath(tmp));
    const calls: string[] = [];
    const dispatch = state.log.automationStore(
      (db) =>
        new ServiceDispatch(state, db, async (url, init) => {
          calls.push(url);
          expect(init.redirect).toBe("manual");
          return calls.length === 1
            ? Response.json({ count: 4 })
            : Response.redirect("https://other.test");
        }),
    );
    const [ref] = dispatch.connections();
    const node = AutomationNode.parse({
      nodeId: "get",
      type: "request",
      version: 1,
      config: { ref },
      inputs: {},
    });
    const { work, version } = scenario(state, session, node);
    const run = () => dispatch.run(work, node, {}, version, signal, () => true);
    expect(await run()).toEqual({ value: { count: 4 } });
    await expect(run()).rejects.toThrow();
    writeFileSync(path, JSON.stringify({ mode: "local" }));
    await expect(run()).rejects.toThrow();
    expect(calls).toEqual([service.url, service.url]);
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});

test("публичный API использует проверенный IP, при смене DNS сеть закрыта", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  const dns = spyOn(Bun.dns, "lookup")
    .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4, ttl: 0 }])
    .mockResolvedValue([{ address: "127.0.0.1", family: 4, ttl: 0 }]);
  const send = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ result: 42 }));
  try {
    const { state } = app;
    const session = Session.create(state.log, toAbsPath(tmp));
    const dispatch = state.log.automationStore((db) => new ServiceDispatch(state, db));
    const node = AutomationNode.parse({
      nodeId: "get",
      type: "request",
      version: 1,
      config: { url: "https://example.test/report" },
      inputs: {},
    });
    const { work, version } = scenario(state, session, node);
    const run = () => dispatch.run(work, node, {}, version, signal, () => true);
    expect(await run()).toEqual({ value: { result: 42 } });
    expect(send.mock.calls[0]?.[0]).toBe("https://93.184.216.34/report");
    await expect(run()).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    const info = state.log.info(session.id);
    if (!info) throw Error();
    expect(() =>
      dispatch.permissions(info, node, { ...version, settings: { profileId: "other" } }),
    ).toThrow();
  } finally {
    dns.mockRestore();
    send.mockRestore();
    await shutdown(app);
    cleanup(tmp);
  }
});
test("изолированный режим оставляет локальное чтение без попыток выхода в сеть", async () => {
  const { tmp, env } = makeEnv();
  try {
    const environment = resolveEnvironment({ env, localOnly: true });
    let publicCalls = 0,
      intranetCalls = 0,
      localRuns = 0;
    for (const c of [
      service,
      { ...service, network: "public" as const, url: "https://public.test/" },
    ]) {
      const out = await invokeService(
        { kind: "rss", ref },
        {
          environment,
          current: () => c,
          authorized: () => true,
          signal,
          transport: async () => {
            if (c.network === "public") publicCalls++;
            else intranetCalls++;
            throw Error();
          },
        },
      );
      expect(out.status).toBe("denied");
    }
    writeFileSync(join(tmp, "data.txt"), "локально");
    const workspace = new Workspace(toAbsPath(tmp));
    const local = await runLocal(
      {
        node: { nodeId: "read", type: "read", config: { path: "data.txt" } },
        input: { id: "item", fields: {} },
        inputs: {},
      },
      { workspace, locks: new PathLocks(), signal },
    );
    if (local.status === "succeeded") localRuns++;
    expect([publicCalls, intranetCalls, localRuns]).toEqual([0, 0, 1]);
  } finally {
    cleanup(tmp);
  }
});
test("отмена чтения не возвращает успех", async () => {
  const { tmp, env } = makeEnv();
  try {
    const controller = new AbortController();
    const response = await invokeService(
      { kind: "request", ref },
      {
        environment: resolveEnvironment({ env }),
        current: () => service,
        authorized: () => true,
        signal: controller.signal,
        transport: async () =>
          new Response(
            new ReadableStream({
              start(stream) {
                stream.enqueue(new TextEncoder().encode("true"));
              },
              pull(stream) {
                controller.abort();
                stream.close();
              },
            }),
          ),
      },
    );
    expect(response.status).not.toBe("succeeded");
  } finally {
    cleanup(tmp);
  }
});

for (const mode of ["smart", "retry", "stop", "deadline"] as const) {
  test(`GET: ${mode} учитывает Retry-After, сброс соединения и предел попыток`, async () => {
    const { tmp, env } = makeEnv();
    const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
    const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4, ttl: 0 },
    ]);
    const send = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { "Retry-After": "30" } }))
      .mockRejectedValueOnce(Object.assign(Error("private"), { code: "ECONNRESET" }))
      .mockResolvedValue(new Response(null, { status: 429 }));
    try {
      const session = Session.create(app.state.log, toAbsPath(tmp));
      const node = AutomationNode.parse({
        nodeId: "get",
        type: "request",
        version: 1,
        inputs: {},
        config: {
          url: "https://example.test/report",
          ...(mode === "deadline"
            ? { timeoutMs: 10000 }
            : mode === "smart"
              ? {}
              : { onError: mode }),
        },
      });
      const { api, ref, version } = scenario(app.state, session, node);
      const execution = api.execution;
      const { runs } = execution;
      const { runId } = execution.manual(session.id, ref.automationId, ref.version, version, {
        action: "run",
        requestId: "start",
        expectedRevision: ref.revision,
      });
      const attempts = mode === "stop" || mode === "deadline" ? 1 : 3;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        for (let i = 0; i < 100; i++) {
          const run = runs.run(runId);
          if (run?.status === "waiting" || run?.finishedAt != null) break;
          await Bun.sleep(10);
        }
        expect(send).toHaveBeenCalledTimes(attempt);
        if (attempt === attempts) {
          expect(runs.run(runId)?.status).toBe("failed");
          break;
        }
        expect(runs.run(runId)?.status).toBe("waiting");
        const row = app.state.log.automationStore((db) =>
          db
            .query<{ stepId: string }, [string]>(
              "SELECT stepId FROM automation_steps WHERE runId=? AND status='waiting'",
            )
            .get(runId),
        );
        const wait = runs.wait(runId, row?.stepId ?? "");
        if (!wait?.wakeAt) throw Error("missing retry");
        expect(wait.reason).toBe("retry");
        expect(runs.step(runId, wait.stepId)?.continuation?.data).toMatchObject({
          code: "transient",
          attempt,
          strategy: "retry",
        });
        const now = wait.wakeAt;
        if (attempt === 1) expect(now - Date.now()).toBeGreaterThan(29000);
        const clock = new AutomationRunner(runs, {
          now: () => now,
          authorize: (run) => run.runId === runId,
        });
        expect(clock.wake(wait)).toBeTrue();
        execution.wakeReady();
      }
    } finally {
      await shutdown(app);
      dns.mockRestore();
      send.mockRestore();
      cleanup(tmp);
    }
  });
}

const apiUrl = "https://orders.test/v1/orders";
function requestNode(
  config: AutomationNode["config"],
  inputs: AutomationNode["inputs"] = {},
): AutomationNode {
  return { nodeId: "crm", type: "request", version: 1, config, inputs };
}

test("HTTP: настройки отклоняются до получения прав, DNS и вызова транспорта", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([]);
  const send = spyOn(globalThis, "fetch").mockRejectedValue(Error("network"));
  try {
    const { state } = app;
    const service = state.log.automationStore((db) => new ServiceDispatch(state, db));
    const configs: AutomationNode["config"][] = [
      { method: "HEAD" },
      { method: "post" },
      { method: "POST" },
      { body: {} },
      { method: "PUT", body: "{" },
      { method: "PATCH", body: 42 },
      { method: "POST", body: { kind: "file", ref: "local", version: 1 } },
      { method: "POST", body: { password: "DEMO" } },
      { method: "POST", body: '{"nested":{"cookie":"DEMO"}}' },
      { method: "POST", body: { data: "я".repeat(524288) } },
      { timeoutMs: -2 },
      { timeoutMs: 1.2 },
      { timeoutMs: "60" },
      { onError: "always" },
      { ref: { id: "a", revision: "b" } },
      { redirect: "follow" },
      { url: "http://orders.test" },
      { url: "https://127.0.0.1" },
      { url: "https://[::1]" },
      { url: "https://server.internal" },
      { url: "https://u:p@orders.test" },
      { url: `${apiUrl}?token=DEMO` },
      { url: `${apiUrl}#private` },
      { query: { token: "DEMO" } },
      { query: { a: "Bearer DEMO" } },
      { query: { a: { b: "c" } } },
      { query: { a: "\n" } },
      { url: `${apiUrl}?a=1`, query: { a: 2 } },
      { query: { _method: "PATCH" } },
      { headers: { Accept: "json", accept: "xml" } },
      { headers: { Accept: 1 } },
      { headers: { "X-Test": "first\r\nHost: other" } },
      { headers: { "X-Test": "Bearer DEMO" } },
      ...[
        "Host",
        "Authorization",
        "Content-Length",
        "Cookie",
        "Transfer-Encoding",
        "Proxy-Authorization",
        "X-Api-Key",
        "X-Key",
        "X-Http-Method-Override",
        "X-Forwarded-For",
        "X-Original-Url",
        "Content-Type",
      ].map((name) => ({ headers: { [name]: "DEMO" } })),
    ];
    for (const config of configs)
      expect(() => service.check(requestNode({ url: apiUrl, ...config }))).toThrow();
    const body = { kind: "auto" as const };
    for (const config of [{ url: apiUrl }, { url: apiUrl, method: "PATCH", body: { x: 1 } }])
      expect(() => service.check(requestNode(config, { body }))).toThrow();
    expect(() => service.check(requestNode({ url: apiUrl }, { url: body }))).toThrow();
    expect(() => service.check(requestNode({ ref, query: { token: "DEMO" } }))).toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(dns).not.toHaveBeenCalled();
  } finally {
    dns.mockRestore();
    send.mockRestore();
    await shutdown(app);
    cleanup(tmp);
  }
});

for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
  test(`HTTP ${method}: параметры, проверенный IP, заголовки, однократное подтверждение`, async () => {
    const { tmp, env } = makeEnv();
    const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
    const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4, ttl: 0 },
    ]);
    const send = spyOn(globalThis, "fetch").mockResolvedValue(
      method === "DELETE"
        ? new Response(null, { status: 204 })
        : Response.json({ order: 5 }, { status: method === "POST" ? 201 : 200 }),
    );
    try {
      const { state } = app;
      const session = Session.create(state.log, toAbsPath(tmp));
      const hasBody = method !== "DELETE" && method !== "GET";
      const node = requestNode({
        url: `${apiUrl}?active=1`,
        method,
        query: { q: "a & b", page: 2, all: false },
        headers: { "X-Trace": "demo" },
        ...(hasBody ? { body: { amount: 15 } } : {}),
      });
      const { work, version } = scenario(state, session, node);
      const run = (n = node, approval?: Parameters<ServiceDispatch["run"]>[6]) =>
        state.log
          .automationStore((db) => new ServiceDispatch(state, db))
          .run(work, n, {}, version, signal, () => true, approval);
      if (method !== "GET") {
        const { ticket } = await run();
        if (!ticket) throw Error();
        const approval = { ticket, decision: "approve" as const, wake: () => true };
        await expect(
          run({ ...node, config: { ...node.config, headers: { "X-Trace": "changed" } } }, approval),
        ).rejects.toThrow();
        await run(node, approval);
        await expect(run(node, approval)).rejects.toThrow();
        expect(send).not.toHaveBeenCalled();
        expect(dns).not.toHaveBeenCalled();
      }
      expect(await run()).toEqual({ value: method === "DELETE" ? null : { order: 5 } });
      if (method !== "GET") await expect(run()).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(1);
      const call = send.mock.calls[0];
      expect(call?.[0]).toBe("https://93.184.216.34/v1/orders?active=1&q=a+%26+b&page=2&all=false");
      const init = call?.[1];
      expect(init).toMatchObject({
        method,
        credentials: "omit",
        redirect: "manual",
        keepalive: false,
        proxy: false,
        tls: { serverName: "orders.test" },
      });
      const headers = new Headers(init?.headers);
      expect(headers.get("Host")).toBe("orders.test");
      expect(headers.get("X-Trace")).toBe("demo");
      expect(headers.get("Content-Type")).toBe(hasBody ? "application/json" : null);
      expect(init?.body).toBe(hasBody ? '{"amount":15}' : undefined);
    } finally {
      dns.mockRestore();
      send.mockRestore();
      await shutdown(app);
      cleanup(tmp);
    }
  });
}

test("HTTP: частный адрес среди ответов DNS блокирует одобренный POST до фиксации отправки", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([
    { address: "93.184.216.34", family: 4, ttl: 0 },
    { address: "10.0.0.7", family: 4, ttl: 0 },
  ]);
  const send = spyOn(globalThis, "fetch").mockRejectedValue(Error("network"));
  try {
    const { state } = app;
    const session = Session.create(state.log, toAbsPath(tmp));
    const node = requestNode({ url: apiUrl, method: "POST", body: { amount: 15 } });
    const { work, version } = scenario(state, session, node);
    const dispatcher = state.log.automationStore((db) => new ServiceDispatch(state, db));
    const run = (approval?: Parameters<ServiceDispatch["run"]>[6]) =>
      dispatcher.run(work, node, {}, version, signal, () => true, approval);
    const { ticket } = await run();
    if (!ticket) throw Error("no ticket");
    await run({ ticket, decision: "approve", wake: () => true });
    expect(dns).not.toHaveBeenCalled();
    await expect(run()).rejects.toThrow();
    expect(dns).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(
      state.log.automationStore((db) => db.query("SELECT state FROM automation_effects").all()),
    ).toEqual([]);
  } finally {
    dns.mockRestore();
    send.mockRestore();
    await shutdown(app);
    cleanup(tmp);
  }
});

test("HTTP: таймаут DNS прерывает GET, поздний ответ не открывает соединение", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof Bun.dns.lookup>>>();
  const dns = spyOn(Bun.dns, "lookup").mockReturnValue(pending.promise);
  const send = spyOn(globalThis, "fetch").mockRejectedValue(Error("network"));
  try {
    const { state } = app;
    const session = Session.create(state.log, toAbsPath(tmp));
    const node = requestNode({ url: apiUrl, timeoutMs: 15 });
    const { work, version } = scenario(state, session, node);
    const dispatcher = state.log.automationStore((db) => new ServiceDispatch(state, db));
    await expect(
      dispatcher.run(work, node, {}, version, signal, () => true),
    ).rejects.toBeInstanceOf(ServiceReadFailure);
    pending.resolve([{ address: "93.184.216.34", family: 4, ttl: 0 }]);
    await Bun.sleep(1);
    expect(send).not.toHaveBeenCalled();
  } finally {
    dns.mockRestore();
    send.mockRestore();
    await shutdown(app);
    cleanup(tmp);
  }
});

for (const outcome of [
  "success",
  "disconnect",
  "timeout",
  "redirect",
  "retry-after",
  "secret",
  "reject",
  "revoked",
]) {
  test(`Закрытый контур: PATCH из поля заказа, ${outcome}, сверка без повтора`, async () => {
    const { tmp, env } = makeEnv();
    const path = join(tmp, "policy.json");
    env.LUNA_PLUGIN_POLICY_FILE = path;
    writeFileSync(path, JSON.stringify({ mode: "intranet", targets: { result: [service.url] } }));
    const app = makeApp({ ...env, LUNA_AUTOMATIONS_V1: "1" });
    const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([]);
    let submitted: unknown;
    const transport = async () => {
      submitted = app.state.log.automationStore((db) =>
        db
          .query(
            "SELECT e.state FROM automation_effects e JOIN automation_steps s ON s.effectKey=e.key WHERE s.status='running'",
          )
          .get(),
      );
      if (outcome === "disconnect")
        throw Object.assign(Error("DEMO_PRIVATE"), { code: "ECONNRESET" });
      if (outcome === "timeout") return new Promise<Response>(() => {});
      if (outcome === "redirect") return Response.redirect(apiUrl);
      if (outcome === "secret") return Response.json({ data: { cookie: "DEMO_PRIVATE" } });
      if (outcome === "retry-after")
        return new Response(null, { status: 503, headers: { "Retry-After": "1" } });
      return Response.json({ id: 1 });
    };
    const send = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(transport, { preconnect: () => {} }),
    );
    try {
      const { state } = app;
      const session = Session.create(state.log, toAbsPath(tmp));
      const dispatcher = state.log.automationStore((db) => new ServiceDispatch(state, db));
      const [route] = dispatcher.connections();
      if (!route) throw Error();
      expect(httpConnections(state)).toEqual([{ id: route.id, revision: route.revision }]);
      expect(JSON.stringify(httpConnections(state))).not.toContain("office.test");
      const node = requestNode(
        {
          ref: route,
          method: "PATCH",
          query: { id: 1 },
          onError: "retry",
          timeoutMs: outcome === "timeout" ? 50 : 2000,
        },
        { body: { kind: "field", nodeId: "start", field: "order" } },
      );
      const { work, version, api, ref } = scenario(state, session, node);
      const { runs, runner } = api.execution;
      const debug = new AutomationDebug({ log: state.log, runs, runner, changed: () => {} });
      const ctx = { ...work.run, content: version, active: () => true, now: Date.now };
      const order = { amount: 12345 };
      const item = { id: "o1", fields: { order } };
      const preview = await debug.preview(
        {
          action: "run",
          input: { ...item, fields: { order: { ...order, token: "DEMO_PRIVATE" } } },
        },
        ctx,
      );
      expect(preview.steps.at(-1)).toMatchObject({ nodeId: "crm", simulated: true });
      expect(JSON.stringify(preview)).not.toContain("DEMO_PRIVATE");
      expect(
        state.log.automationStore((db) =>
          db.query("SELECT * FROM automation_service_reviews").all(),
        ),
      ).toHaveLength(0);
      const start = () =>
        api.execution.manual(session.id, ref.automationId, ref.version, version, {
          action: "run",
          requestId: "start",
          expectedRevision: ref.revision,
          items: [item],
        });
      const { runId } = start();
      async function wait(status: "waiting" | "failed" | "uncertain" | "ok") {
        for (let i = 0; i < 200 && runs.run(runId)?.status !== status; i++) await Bun.sleep(5);
        expect(runs.run(runId)?.status).toBe(status);
      }
      await wait("waiting");
      const pending = () => pendingHttpApprovals(state, session.id, ref.automationId);
      const [data] = pending();
      if (!data) throw Error("no ticket");
      const { stepId, reviewId, revision } = data;
      expect(data).toEqual({
        stepId,
        reviewId,
        revision,
        runId,
        nodeId: "crm",
        method: "PATCH",
        host: "office.test · 1",
        expiresAt: expect.any(Number),
      });
      const ticket = { reviewId, revision };
      expect(dns).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      if (outcome === "revoked") {
        writeFileSync(path, JSON.stringify({ mode: "local" }));
        expect(httpConnections(state)).toEqual([]);
        await expect(
          api.resolveAIApproval(session.id, runId, stepId, ticket, "approve"),
        ).rejects.toThrow();
        expect(send).not.toHaveBeenCalled();
        return;
      }
      await api.resolveAIApproval(
        session.id,
        runId,
        stepId,
        ticket,
        outcome === "reject" ? "reject" : "approve",
      );
      expect(pending()).toEqual([]);
      if (outcome === "reject") {
        await wait("failed");
        expect(send).not.toHaveBeenCalled();
        return;
      }
      await wait(outcome === "success" ? "ok" : "uncertain");
      expect(submitted).toEqual({ state: "submitted" });
      expect(send.mock.calls[0]?.[0]).toBe(`${service.url}?id=1`);
      expect(send.mock.calls[0]?.[1]).toMatchObject({
        method: "PATCH",
        body: JSON.stringify(order),
        redirect: "manual",
      });
      expect(dns).not.toHaveBeenCalled();
      const saved = runs.step(runId, stepId);
      expect(saved?.attempt).toBe(1);
      expect(runs.wait(runId, stepId)).toBeNull();
      expect(start().runId).toBe(runId);
      await expect(
        api.resolveAIApproval(session.id, runId, stepId, ticket, "approve"),
      ).rejects.toThrow();
      if (outcome !== "success") {
        expect(saved?.effectKey).toBeTruthy();
        expect(saved?.status).toBe("uncertain");
        expect(() =>
          debug.control({ action: "retry", runId, version: 1, items: [item] }, ctx),
        ).toThrow();
        debug.control(
          { action: "resolve", runId, version: 1, stepId, attempt: 1, decision: "verified" },
          ctx,
        );
        await wait("ok");
      }
      const rows = state.log.automationStore((db) =>
        db.query("SELECT state,decision FROM automation_effects").all(),
      );
      expect(rows).toEqual(
        outcome === "success"
          ? [{ state: "confirmed", decision: null }]
          : [{ state: "unknown", decision: "verified" }],
      );
      expect(send).toHaveBeenCalledTimes(1);
      debug.stop();
    } finally {
      dns.mockRestore();
      send.mockRestore();
      await shutdown(app);
      cleanup(tmp);
    }
  });
}
