import { expect, test } from "bun:test";
import { LunaClient, ServerError } from "@luna/client";

const sessionId = "s/1";
const automationId = "a?1";
const draftId = "d#1";
const root = "/sessions/s%2F1/automations";
const review = { automationId, baseVersion: 0, expectedRevision: 1, expectedDraftRevision: 1 };
const publish = { ...review, requestId: "publish-once", confirmed: true } as const;
const content = {
  schemaVersion: 1 as const,
  settings: {},
  permissions: [],
  dependencies: [],
  graph: { nodes: [], edges: [] },
};
const draft = {
  automationId,
  sessionId,
  draftId,
  baseVersion: 0,
  revision: 1,
  definitionRevision: 1,
  title: "Сводка",
  content,
  updatedAt: 2,
};
const definition = {
  automationId,
  sessionId,
  title: draft.title,
  state: "draft" as const,
  currentVersion: 0,
  revision: 1,
  draftId,
  createdAt: 1,
  updatedAt: 2,
};
const version = {
  automationId,
  sessionId,
  version: 1,
  revision: 2,
  title: draft.title,
  grantId: "g",
  createdAt: 3,
};
const snapshot = { items: [definition], seq: 4 };
const validation = {
  valid: false,
  issues: [{ code: "missing", nodeId: "a", field: "x" }],
  steps: [],
  requirements: [],
};

function setup(...replies: unknown[]) {
  const requests: {
    path: string;
    method: string | undefined;
    body: unknown;
    auth: string | null;
  }[] = [];
  const client = new LunaClient({
    baseUrl: "http://luna.test/",
    token: "mock",
    async fetch(url, init) {
      requests.push({
        path: url.slice("http://luna.test".length),
        method: init.method,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
        auth: new Headers(init.headers).get("authorization"),
      });
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply instanceof Response ? reply : Response.json(reply);
    },
  });
  return { client, api: client.automations(sessionId), requests };
}

const input = { title: draft.title, message: "Добавь шаг", content };
const answer = { reply: "Схема", proposal: { title: draft.title, changes: ["Шаг"], content } };
const confirmed = { "X-Luna-Draft-Access": "full" };
const revision = "a".repeat(64);
const proposed = { ...answer, draftAccessRevision: revision };

test("после проверенного предложения с full сверяется только доступ той же области", async () => {
  const { api, requests } = setup(Response.json(proposed, { headers: confirmed }), {
    sessionId,
    revision,
  });
  expect(await api.assist(input)).toEqual({ ...answer, autoApply: true });
  expect(requests).toEqual([
    { path: `${root}/assist?draftAccess=1`, method: "POST", body: input, auth: "Bearer mock" },
    { path: `${root}/assist/access`, method: "GET", body: undefined, auth: "Bearer mock" },
  ]);
});

test("без точного full, версии прав и валидного предложения повторного запроса нет", async () => {
  const { api, requests } = setup(
    Response.json(answer, { headers: confirmed }),
    Response.json({ ...answer, draftAccessRevision: "" }, { headers: confirmed }),
    proposed,
    Response.json(proposed, { headers: { "X-Luna-Draft-Access": "auto" } }),
    Response.json(proposed, { headers: { "X-Luna-Draft-Access": "full, full" } }),
    Response.json(proposed, { headers: confirmed, status: 202 }),
    Response.json({ reply: "Совет", draftAccessRevision: revision }, { headers: confirmed }),
    Response.json({ ...proposed, autoApply: true }, { headers: confirmed }),
  );
  for (let n = 0; n < 6; n++) expect(await api.assist(input)).toEqual(answer);
  expect(await api.assist(input)).toEqual({ reply: "Совет" });
  await expect(api.assist(input)).rejects.toThrow(ServerError);
  expect(requests.map((r) => r.method)).toEqual(Array(8).fill("POST"));
});

test("отзыв, смена версии, другая область или сбой проверки оставляют предпросмотр", async () => {
  for (const check of [
    { sessionId, revision: null },
    { sessionId, revision: "b".repeat(64) },
    { sessionId: "other", revision },
    { sessionId, revision, error: "unavailable" },
    Response.json({ sessionId, revision }, { status: 202 }),
    new Response("not JSON"),
    new Response(null, { status: 404 }),
    Error("offline"),
  ]) {
    const { api, requests } = setup(Response.json(proposed, { headers: confirmed }), check);
    expect(await api.assist(input)).toEqual(answer);
    expect(requests).toHaveLength(2);
  }
});

test("отмена проверки доступа прерывает assist даже при запоздалом подтверждении", async () => {
  const controller = new AbortController();
  let aborted = false;
  const client = new LunaClient({
    baseUrl: "http://luna.test/",
    token: "mock",
    async fetch(_url, init) {
      if (init.method === "POST") return Response.json(proposed, { headers: confirmed });
      controller.abort();
      aborted = !!init.signal?.aborted;
      return Response.json({ sessionId, revision });
    },
  });
  await expect(client.automations(sessionId).assist(input, controller.signal)).rejects.toThrow();
  expect(aborted).toBe(true);
});

test("потеря ответа публикации, повтор события и старый сервер", async () => {
  const frame =
    'event: automation\r\ndata: {"automationId":"a?1","kind":"published","seq":5}\r\n\r\n';
  const { api, requests } = setup(
    new Error("private"),
    version,
    new Response(`: ready\n\nevent: future\ndata: text\n\n${frame}${frame}`),
    new Response("Not Found", { status: 404 }),
  );
  await expect(api.publish(draftId, publish)).rejects.toThrow(ServerError);
  expect(requests).toHaveLength(1);
  expect(await api.publish(draftId, publish)).toEqual(version);
  const events = await Array.fromAsync(api.events(4));
  const oldServerEnabled = await api.available();
  const writes = requests.filter((r) => r.method === "POST");
  const requestsWithNewKey = writes.filter(
    (r) => (r.body as typeof publish).requestId !== publish.requestId,
  ).length;
  const appliedTwice = events.length > 1;
  expect([requestsWithNewKey, appliedTwice, oldServerEnabled]).toEqual([0, false, false]);
  expect(events).toEqual([{ automationId, kind: "published", seq: 5 }]);
  expect(writes.map((r) => r.body)).toEqual([publish, publish]);
  expect(requests.map((r) => r.path)).toEqual([
    `${root}/drafts/d%231/publish`,
    `${root}/drafts/d%231/publish`,
    `${root}/events?after=4`,
    root,
  ]);
  expect(requests.every((r) => r.auth === "Bearer mock")).toBe(true);
});

test("снимок, каталог, детали, версии и история проверяют контекст и кодируют сегменты", async () => {
  const card = {
    type: "manual",
    version: 1,
    title: "Вручную",
    category: "start",
    parameters: { type: "object", properties: { text: { type: "string" } } },
    trigger: true,
    ports: ["out"],
    requires: [],
  };
  const run = {
    runId: "r",
    automationId,
    version: 1,
    status: "running",
    startedAt: 4,
    finishedAt: null,
  };
  const details = { definition, draft, published: null };
  const { api, requests } = setup(
    snapshot,
    { items: [card] },
    details,
    { versions: [version] },
    { runs: [run] },
    snapshot,
  );
  expect(await api.snapshot()).toEqual(snapshot);
  expect(await api.catalog()).toEqual([card]);
  expect(await api.details(automationId)).toEqual(details);
  expect(await api.versions(automationId)).toEqual([version]);
  expect(await api.runs(automationId)).toEqual([run]);
  await api.snapshot({ search: "a b", offset: 50 });
  expect(requests.map((r) => [r.method, r.path])).toEqual(
    ["", "/catalog", "/a%3F1", "/a%3F1/versions", "/a%3F1/runs", "?search=a+b&offset=50"].map(
      (p) => ["GET", root + p],
    ),
  );
});

test("создание, правка, проверка, проба и действия не теряют ревизии и ключи", async () => {
  const create = {
    title: draft.title,
    requestId: "c",
    baseVersion: 0,
    expectedRevision: 0,
    expectedDraftRevision: 0,
    content,
  };
  const edit = { ...create, ...review, requestId: "e" };
  const run = { action: "run", requestId: "r", expectedRevision: 2 } as const;
  const rollback = {
    action: "rollback",
    requestId: "b",
    expectedRevision: 2,
    fromVersion: 1,
  } as const;
  const { api, requests } = setup(
    draft,
    { ...draft, revision: 2 },
    validation,
    {
      ...validation,
      valid: true,
      issues: [],
      steps: ["start", "notify"],
      executedSteps: 2,
      simulatedSteps: 1,
    },
    { ok: true, runId: "r1" },
    draft,
    { ok: true },
  );
  expect(await api.createDraft(create)).toEqual(draft);
  expect((await api.updateDraft(draftId, edit)).revision).toBe(2);
  expect(await api.validate(draftId, review)).toEqual(validation);
  expect(await api.preview(draftId, review)).toMatchObject({ executedSteps: 2, simulatedSteps: 1 });
  expect(await api.action(automationId, run)).toEqual({ ok: true, runId: "r1" });
  expect(await api.action(automationId, rollback)).toEqual(draft);
  const pause = { ...run, action: "pause", requestId: "p" } as const;
  expect(await api.action(automationId, pause)).toEqual({ ok: true });
  expect(requests.map((r) => [r.method, r.path.slice(root.length), r.body])).toEqual([
    ["POST", "/drafts", create],
    ["PATCH", "/drafts/d%231", edit],
    ["POST", "/drafts/d%231/validate", review],
    ["POST", "/drafts/d%231/preview", review],
    ["POST", "/a%3F1/actions", run],
    ["POST", "/a%3F1/actions", rollback],
    ["POST", "/a%3F1/actions", pause],
  ]);
});

test("409 и 422 сохраняют машинные данные, но не текст сервера. Нет повтора устаревшей команды", async () => {
  const { api, requests } = setup(
    Response.json({ error: "changed", detail: "private" }, { status: 409 }),
    Response.json(
      { error: "invalid_graph", nodeId: "n", field: "port", detail: "private" },
      { status: 422 },
    ),
    new Response("private", { status: 502 }),
    new Response("{private"),
  );
  const errors = [];
  for (let i = 0; i < 4; i++) {
    const e = await api.publish(draftId, publish).catch((error) => error);
    expect(e).toBeInstanceOf(ServerError);
    expect(String(e) + JSON.stringify(e)).not.toContain("private");
    errors.push(e);
  }
  expect(errors[0]).toMatchObject({ status: 409, code: "changed" });
  expect(errors[1]).toMatchObject({
    status: 422,
    code: "invalid_graph",
    nodeId: "n",
    field: "port",
  });
  expect(requests).toHaveLength(4);
});

test("строгая граница перед fetch и при ответе, включая чужую сессию и откат", async () => {
  const { api, requests } = setup(
    { ...snapshot, items: [{ ...definition, sessionId: "other" }] },
    { definition, draft: { ...draft, automationId: "other" }, published: null },
    {
      runs: [
        {
          runId: "r",
          automationId: "other",
          version: 1,
          status: "done",
          startedAt: 1,
          finishedAt: 2,
        },
      ],
    },
    { ...version, sessionId: "other" },
    { ok: true },
    draft,
    { ok: true, runId: null },
    { items: [{}] },
  );
  await expect(api.details("..")).rejects.toThrow(ServerError);
  await expect(api.snapshot({ offset: -1 })).rejects.toThrow(ServerError);
  await expect(api.publish(draftId, { ...publish, requestId: "" })).rejects.toThrow(ServerError);
  await expect(api.validate(draftId, { ...review, expectedDraftRevision: -1 })).rejects.toThrow(
    ServerError,
  );
  await expect(
    api.publish(draftId, { ...publish, owner: "other" } as typeof publish),
  ).rejects.toThrow(ServerError);
  await expect(api.events(-1).next()).rejects.toThrow(ServerError);
  expect(requests).toHaveLength(0);
  const cmd = { expectedRevision: 2, requestId: "r" };
  await expect(api.snapshot()).rejects.toThrow(ServerError);
  await expect(api.details(automationId)).rejects.toThrow(ServerError);
  await expect(api.runs(automationId)).rejects.toThrow(ServerError);
  await expect(api.publish(draftId, publish)).rejects.toThrow(ServerError);
  await expect(
    api.action(automationId, { ...cmd, action: "rollback", fromVersion: 1 }),
  ).rejects.toThrow(ServerError);
  await expect(api.action(automationId, { ...cmd, action: "pause" })).rejects.toThrow(ServerError);
  await expect(api.action(automationId, { ...cmd, action: "run" })).rejects.toThrow(ServerError);
  await expect(api.catalog()).rejects.toThrow(ServerError);
});

test.each([401, 403, 404])(
  "отказ %i сохраняется при обрыве тела ответа на GET и SSE",
  async (status) => {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError("Connection lost"));
          },
        }),
        { status },
      );
    const { api, client } = setup(broken(), broken());
    try {
      await expect(api.snapshot()).rejects.toMatchObject({ status });
      await expect(api.events().next()).rejects.toMatchObject({ status });
    } finally {
      await client.close();
    }
  },
);

test("подписка подтверждается без события, но только при успешном открытии потока", async () => {
  const { api, client } = setup(
    new Response(null, { status: 403 }),
    new Response(null, { status: 204 }),
    new Response(": ready\n\n"),
  );
  let opened = 0;
  const subscribe = (signal?: AbortSignal) =>
    Array.fromAsync(api.events(0, signal, () => opened++));
  await expect(subscribe()).rejects.toThrow(ServerError);
  await subscribe(AbortSignal.abort());
  await subscribe();
  expect(opened).toBe(0);
  expect(await subscribe()).toEqual([]);
  expect(opened).toBe(1);
  await client.close();
});

test("SSE допускает reset меньшего номера, отвергает оборванный кадр и поддерживает отмену", async () => {
  const { api, client, requests } = setup(
    new Response('event: automation\ndata: {"automationId":"all","kind":"reset","seq":0}\n\n'),
    new Response("event: automation\ndata: {private"),
  );
  expect(await Array.fromAsync(api.events(99))).toEqual([
    { automationId: "all", kind: "reset", seq: 0 },
  ]);
  await expect(api.events().next()).rejects.toThrow(ServerError);
  expect(await Array.fromAsync(api.events(0, AbortSignal.abort()))).toEqual([]);
  await expect(api.catalog(AbortSignal.abort())).rejects.toThrow(ServerError);
  await client.close();
  await expect(api.snapshot()).rejects.toThrow(ServerError);
  expect(requests).toHaveLength(2);
});

test("доступность определяется маршрутом автоматизаций, недоступный чат и выключенная функция дают 404", async () => {
  const client = new LunaClient({
    baseUrl: "http://luna.test",
    token: "test",
    fetch: async (url) => {
      const path = new URL(url).pathname;
      if (path === "/health") return Response.json({ ok: true, protocol: 1, version: "1.0" });
      if (path === root) return Response.json(snapshot);
      return new Response("Not Found", { status: 404 });
    },
  });
  expect(await client.automations(sessionId).available()).toBe(true);
  expect(await client.automations("unavailable").available()).toBe(false);
});

test("серверная история, статистика, управление и проба по ревизии", async () => {
  const base = {
    runId: "r#1",
    automationId,
    version: 1,
    status: "paused",
    startedAt: 1,
    finishedAt: null,
    total: 100,
    succeeded: 97,
    failed: 2,
    skipped: 1,
  };
  const step = {
    seq: 5,
    sessionId,
    automationId,
    version: 1,
    runId: base.runId,
    source: "start",
    nodeId: "end",
    stepId: "x",
    at: 2,
    status: "failed",
    attempt: 2,
    preview: false,
    error: "missing",
    cost: null,
    input: { x: 1 },
  };
  const { api, requests } = setup(
    { items: [{ ...base, source: "start", seq: 7 }], next: 7 },
    { ...base, active: [], items: [step] },
    { items: [step] },
    {
      runs: 1,
      partial: 1,
      ok: 0,
      objects: 100,
      cost: 0,
      unknown: 1,
      tokens: 5,
      previewCost: 0,
      averageMs: 0.5,
      errors: [["missing", 1]],
      slow: [{ nodeId: "end", ms: 1 }],
    },
    { id: "trial", status: "paused", steps: [], next: "end" },
    { runId: "r#1", version: 1, status: "running" },
  );
  expect((await api.runHistory(automationId, { before: 8, nodeId: "end" })).next).toBe(7);
  expect((await api.runDetails(automationId, base.runId)).items[0]?.attempt).toBe(2);
  expect((await api.history(automationId, { runId: base.runId })).items[0]?.input).toEqual({
    x: 1,
  });
  expect((await api.stats(automationId)).objects).toBe(100);
  const cmd = { version: 0, draftRevision: 3, action: "until", target: "end" } as const;
  expect((await api.debug(automationId, cmd)).next).toBe("end");
  await api.control(automationId, base.runId, { action: "step", version: 1 });
  const prefix = `${root}/a%3F1`;
  expect(requests.map((x) => x.path.split("?")[0])).toEqual(
    ["/history", "/runs/r%231", "/history", "/stats", "/debug", "/runs/r%231/control"].map(
      (x) => prefix + x,
    ),
  );
  expect(requests[0]?.path).toContain("view=runs");
  expect(requests[4]?.body).toEqual(cmd);
  expect(requests[5]?.body).toEqual({ action: "step", version: 1 });
});

test("чужие шаги, неправильный курсор и подмена версии управления отклонены", async () => {
  const { api, requests } = setup(
    {
      items: [
        {
          sessionId: "other",
          version: 1,
          automationId,
          runId: "r",
          stepId: "1",
          seq: 2,
          at: 3,
          nodeId: "n",
          attempt: 1,
          status: "failed",
          source: "start",
          preview: false,
        },
      ],
    },
    { runId: "r", status: "paused", version: 2 },
  );
  await expect(api.history(automationId)).rejects.toThrow();
  await expect(api.control(automationId, "r", { version: 1, action: "pause" })).rejects.toThrow();
  await expect(api.runHistory(automationId, { before: 0 })).rejects.toThrow();
  expect(requests.length).toBe(2);
});

const block = {
  name: "Сводка",
  description: "Подвести итог",
  category: "Текст",
  icon: "",
  scope: "project",
  favorite: false,
  inputs: [],
  outputs: [],
  dependencies: [],
  source: { kind: "description" },
} as const;
const ref = { blockId: "b", version: 1, digest: "a".repeat(64) };
test("библиотека проверяет ревизии, сравнение с ответом-массивом и создание копии", async () => {
  const next = { ...ref, version: 2, digest: "b".repeat(64) };
  const draft = { ...block, inputs: [], outputs: [], dependencies: [] };
  const { api, requests } = setup(
    { items: [{ ref, draft }] },
    next,
    ["description", "source"],
    { items: [automationId] },
    draft,
    { items: [] },
  );
  expect(await api.library()).toEqual([{ ref, draft }]);
  expect(await api.publishBlock({ confirmed: true, draft, previous: ref })).toEqual(next);
  expect(await api.compareBlocks(ref, next)).toEqual(["description", "source"]);
  expect(await api.blockUsages(ref)).toEqual([automationId]);
  expect(await api.rollbackBlock({ confirmed: true, ref })).toEqual(draft);
  expect(await api.refreshCatalog({ confirmed: true, type: "tool" })).toEqual([]);
  expect(requests.map((r) => [r.method, r.path.slice(root.length), r.body])).toEqual([
    ["GET", "/library", undefined],
    ["POST", "/library/publish", { confirmed: true, draft, previous: ref }],
    ["POST", "/library/compare", { from: ref, to: next }],
    ["POST", "/library/usages", { ref }],
    ["POST", "/library/rollback", { confirmed: true, ref }],
    ["POST", "/catalog/refresh", { confirmed: true, type: "tool" }],
  ]);
});
test("SDK отклоняет чужой блок, неизвестные поля сравнения и не выдаёт разрешение без решения", async () => {
  const { api, requests } = setup(
    { ...ref, version: 2, blockId: "other" },
    ["private"],
    { ok: true, runId: "wrong" },
    { ok: true, runId: "r?" },
  );
  const input = { stepId: "step", reviewId: "rev", revision: 2, decision: "reject" } as const;
  await expect(
    api.publishBlock({
      draft: { ...block, inputs: [], outputs: [], dependencies: [] },
      previous: ref,
      confirmed: true,
    }),
  ).rejects.toThrow(ServerError);
  await expect(api.compareBlocks(ref, ref)).rejects.toThrow(ServerError);
  await expect(api.resolveApproval("r?", { ...input, revision: -1 })).rejects.toThrow(ServerError);
  await expect(api.resolveApproval("r?", input)).rejects.toThrow(ServerError);
  expect(await api.resolveApproval("r?", input)).toEqual({ ok: true, runId: "r?" });
  expect(requests).toHaveLength(4);
  expect(requests.at(-1)).toMatchObject({
    method: "POST",
    path: `${root}/approvals/r%3F`,
    body: input,
  });
});
test("массовая пауза ограничена подтверждённым списком, проверяет все ревизии до записи", async () => {
  const items = [
    { automationId, requestId: "p1", expectedRevision: 1 },
    { automationId: "b", requestId: "p2", expectedRevision: 3 },
  ];
  const { api, requests } = setup({ ok: true }, { ok: true });
  await expect(api.pauseAll({ confirmed: true, items: [...items, ...items] })).rejects.toThrow(
    ServerError,
  );
  await expect(
    api.pauseAll({
      confirmed: true,
      items: [...items, { automationId: "c", requestId: "p", expectedRevision: -1 }],
    }),
  ).rejects.toThrow(ServerError);
  expect(requests).toHaveLength(0);
  expect(await api.pauseAll({ confirmed: true, items })).toEqual({ paused: [automationId, "b"] });
  expect(requests.map((r) => [r.path, r.body])).toEqual(
    [
      ["a%3F1", 1, "p1"],
      ["b", 3, "p2"],
    ].map(([id, expectedRevision, requestId]) => [
      `${root}/${id}/actions`,
      { action: "pause", expectedRevision, requestId },
    ]),
  );
});

test("согласие и разрешённое чтение относятся только к опубликованной версии", async () => {
  const { api, requests } = setup();
  const model = { nodeId: "step", name: "model", fields: ["text"], consent: true } as const;
  const cmd = { action: "run" as const, version: 1, source: "start" };
  await expect(
    api.debug(automationId, { ...cmd, model: { ...model, fields: ["text"] }, draftRevision: 3 }),
  ).rejects.toThrow();
  await expect(
    api.debug(automationId, { ...cmd, read: { ref: "x", version: "1" }, draftRevision: 1 }),
  ).rejects.toThrow();
  await expect(
    api.debug(automationId, { ...cmd, model: { ...model, fields: ["text", "text"] } }),
  ).rejects.toThrow();
  await expect(
    api.debug(automationId, { ...cmd, read: { ref: "", version: "1" } }),
  ).rejects.toThrow();
  expect(requests).toHaveLength(0);
});

test("после конфликта массовой паузы оставшиеся команды не отправляются", async () => {
  const { api, requests } = setup(
    { ok: true },
    Response.json({ error: "changed" }, { status: 409 }),
    { ok: true },
  );
  const items = ["one", "two", "three"].map((id) => ({
    automationId: id,
    expectedRevision: 1,
    requestId: id,
  }));
  await expect(api.pauseAll({ confirmed: true, items })).rejects.toThrow(ServerError);
  expect(requests.map((r) => r.path)).toEqual([`${root}/one/actions`, `${root}/two/actions`]);
});

test("обновление блока привязано к подтверждённому черновику", async () => {
  const { api, requests } = setup({ items: [{ ...draft, revision: 2, draftId: "other" }] });
  const target = {
    automationId,
    expectedRevision: 1,
    expectedDraftRevision: 1,
    expectedDraftId: draftId,
  };
  const command = {
    ref: { blockId: "report", version: 2, digest: "a".repeat(64) },
    automationIds: [automationId],
    revisions: [target],
    requestId: "upgrade",
    confirmed: true as const,
  };
  for (const change of [{ expectedDraftId: null }, { expectedDraftRevision: 0 }]) {
    await expect(
      api.proposeUpgrade({ ...command, revisions: [{ ...target, ...change }] }),
    ).rejects.toThrow();
  }
  expect(requests).toHaveLength(0);
  await expect(api.proposeUpgrade(command)).rejects.toThrow();
  expect(requests[0]?.body).toEqual(command);
});
