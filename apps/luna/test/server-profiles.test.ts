import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FakeProvider, toAbsPath, userConfigDir } from "@luna/core";
import { type ProfileCard, ProfileCatalog, ProfileRecord } from "@luna/protocol";
import { cleanup, makeApp, makeEnv, type Served, seed, serve } from "./support/server.ts";

const providers = new Map<string, FakeProvider>();
let tmp: string,
  wd: string,
  app: ReturnType<typeof makeApp>,
  s: Served,
  id: string,
  path: string,
  trusted: boolean,
  built: string[];
beforeEach(() => {
  const x = makeEnv();
  tmp = x.tmp;
  wd = join(tmp, "проект");
  mkdirSync(wd);
  trusted = true;
  built = [];
  providers.clear();
  app = makeApp(x.env, { built, providers, trustCheck: () => trusted });
  s = serve(app);
  id = app.state.log.create(toAbsPath(wd));
  path = `/sessions/${id}/profiles`;
});
afterEach(async () => {
  await s.close();
  cleanup(tmp);
});
const post = (route: string, json: unknown) => s.fetch(route, { method: "POST", json });
const catalog = async (route = path) => ProfileCatalog.parse(await (await s.fetch(route)).json());
function required<T>(value: T | undefined): T {
  if (!value) throw new Error("Не найден тестовый профиль");
  return value;
}
const choose = (card: ProfileCard) => ({
  ref: card.record.ref,
  revision: card.record.revision,
  reviewId: card.reviewId,
});
test("профили: без запуска модели, проект проверяется до чтения", async () => {
  expect((await catalog()).cards.map((c) => c.record.ref.id)).toEqual([
    "main",
    "analyst",
    "developer",
    "reviewer",
  ]);
  expect(built).toEqual([]);
  trusted = false;
  expect((await s.fetch(path)).status).toBe(403);
  expect((await s.fetch("/sessions/missing/profiles")).status).toBe(404);
  const personal = "/settings/profiles";
  const spec = (await catalog(personal)).cards[1]?.record.spec;
  expect((await post(`${personal}/save`, { spec, scope: "project" })).status).toBe(400);
  const saved = ProfileRecord.parse(
    await (
      await post(`${personal}/save`, { scope: "user", spec: { ...spec, name: "Свой" } })
    ).json(),
  );
  expect(app.state.log.list().length).toBe(1);
  expect((await post(`${personal}/remove`, { ref: saved.ref, revision: saved.revision })).ok).toBe(
    true,
  );
  expect((await catalog(personal)).cards).toHaveLength(4);
});
test("снимок переживает fork и выгрузку, второе окно не подменяет выбор", async () => {
  const card = required((await catalog()).cards[3]);
  const request = { choice: choose(card), expected: null };
  const result = await post(`${path}/apply`, request);
  expect(await result.json()).toMatchObject({ reviewId: card.reviewId });
  expect((await post(`${path}/apply`, request)).status).toBe(409);
  const runtime = await app.state.runtimes.get(id, wd);
  const child = await runtime.fork();
  const log = app.state.log;
  expect(log.info(child.id)?.meta.leadProfile).toEqual(log.info(id)?.meta.leadProfile);
  expect(log.info(child.id)?.meta.kind).toBe("fork");
  await app.state.runtimes.drop(id);
  const state = await s.fetch(`/sessions/${id}/state?workdir=${encodeURIComponent(wd)}`);
  expect(await state.json()).toMatchObject({
    lead_profile: { name: "Ревьюер", status: "ready", recipients: card.recipients },
  });
  expect(
    (
      await post(`/sessions/${id}/messages`, {
        content: "bad",
        workdir: wd,
        expected_profile: null,
      })
    ).status,
  ).toBe(409);
  expect(built).toHaveLength(0);
  const fresh = await app.state.runtimes.get(id, wd);
  expect((await fresh.bundle()).agent.toolMap.has("execute")).toBe(false);
});
test("простаивающий профиль освобождает бандл после изменения подключений", async () => {
  const choice = choose(required((await catalog()).cards[1]));
  expect((await post(`${path}/apply`, { choice, expected: null })).ok).toBe(true);
  const rt = await app.state.runtimes.get(id, wd);
  const first = await rt.bundle();
  rt.invalidateExtensions();
  expect(await rt.bundle()).not.toBe(first);
  expect(rt.extensionsPending).toBe(false);
});
test("занятый чат не переключается, у нового чата только выбранный профиль", async () => {
  const choice = choose(required((await catalog()).cards[1]));
  const runtime = await app.state.runtimes.get(id, wd);
  await runtime.lock.run(async () => {
    expect((await post(`${path}/apply`, { choice, expected: null })).status).toBe(409);
  });
  expect(
    (await post("/sessions", { workdir: wd, profile: { ...choice, reviewId: "old" } })).status,
  ).toBe(409);
  const created = await post("/sessions", { workdir: wd, profile: choice });
  const body = (await created.json()) as { id: string };
  expect(app.state.log.info(body.id)?.meta.leadProfile).toMatchObject({
    reviewId: choice.reviewId,
  });
  expect(app.state.log.hasEvents(body.id)).toBe(false);
});
async function message(content: string, expected: string | null = null) {
  const sent = await post(`/sessions/${id}/messages`, {
    content,
    workdir: wd,
    expected_profile: expected,
  });
  expect(sent.ok).toBe(true);
  await sent.text();
}

test("неявный Основной → Аналитик → Основной → Аналитик сохраняет историю без подтверждения", async () => {
  app.state.env.ANTHROPIC_API_KEY = "FAKE_ONLY";
  await message("ORIGINAL_HISTORY");
  const { cards } = await catalog();
  const main = required(cards.find((c) => c.record.ref.id === "main"));
  const analyst = required(cards.find((c) => c.record.ref.id === "analyst"));
  expect(main.record.spec.delegates).toContain("reviewer");
  expect(analyst.record.spec.delegates).toEqual([]);
  let expected: string | null = null;
  for (const card of [analyst, main, analyst]) {
    const before = app.state.log.records(id);
    const prior = providers.get(id);
    const count = built.length;
    const result = await post(`${path}/apply`, { choice: choose(card), expected });
    expect(await result.json()).toMatchObject({ reviewId: card.reviewId });
    expect(app.state.log.records(id)).toEqual(before);
    expect(built).toHaveLength(count);
    expect(prior?.requests).toHaveLength(1);
    expected = card.reviewId;
    await message(card.record.spec.name, expected);
    const req = providers.get(id)?.requests[0];
    expect(JSON.stringify(req?.messages)).toContain("ORIGINAL_HISTORY");
    expect(req?.system?.includes(analyst.record.spec.instructions)).toBe(card === analyst);
  }
  expect(app.state.log.list()).toHaveLength(1);
});

test("подмножество адресатов разрешено, возвращение дополнительной модели требует нового чата", async () => {
  const dir = userConfigDir(app.state.env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), '[subagents]\nmodels = ["extra-worker"]\n');
  const { cards } = await catalog();
  const main = required(cards[0]);
  const analyst = required(cards[1]);
  expect(main.recipients.some((r) => r.model === "extra-worker")).toBe(true);
  expect((await post(`${path}/apply`, { choice: choose(main), expected: null })).ok).toBe(true);
  await message("PRIVATE", main.reviewId);
  await app.state.runtimes.drop(id);
  const switched = await post(`${path}/apply`, {
    choice: choose(analyst),
    expected: main.reviewId,
  });
  expect(await switched.json()).toMatchObject({ reviewId: analyst.reviewId });
  const back = await post(`${path}/apply`, {
    choice: choose(main),
    expected: analyst.reviewId,
    confirmHistory: true,
  });
  expect(await back.json()).toEqual({ error: "profile_new_chat_required" });
});

test("смена провайдера требует чистой сессии", async () => {
  await message("OLD_HISTORY_CANARY");
  const builds = built.length;
  const url = path;
  const card = required((await catalog(url)).cards[1]);
  const req = { choice: choose(card), expected: null };
  expect((await post(`${url}/apply`, req)).ok).toBe(true);
  const edit = {
    scope: "user",
    spec: {
      ...card.record.spec,
      name: "Local",
      target: required((await catalog(url)).providers.find((p) => p.provider === "ollama")),
    },
  };
  expect((await post(`${url}/save`, edit)).ok).toBe(true);
  const other = required((await catalog(url)).cards.find((c) => c.record.spec.name === "Local"));
  const switched = await post(`${url}/apply`, {
    choice: choose(other),
    expected: card.reviewId,
    confirmHistory: true,
  });
  expect(await switched.json()).toMatchObject({ error: "profile_new_chat_required" });
  expect(built).toHaveLength(builds);
});
test("история без проверяемого адресата, очередь, файлы и диагностика не переходят по одному подтверждению", async () => {
  const choice = choose(required((await catalog()).cards[1]));
  const previous = seed(app.state.log, wd, "HISTORY");
  for (const kind of ["legacy", "queue", "pinned", "diagnostics"]) {
    const sid = kind === "legacy" ? previous : app.state.log.create(toAbsPath(wd));
    const runtime = await app.state.runtimes.get(sid, wd);
    if (kind === "queue") runtime.session.queue("private");
    if (kind === "pinned") runtime.state.pinned.add("private.md");
    if (kind === "diagnostics") runtime.state.pendingDiagnostics = "private";
    const response = await post(`/sessions/${sid}/profiles/apply`, {
      choice,
      expected: null,
      confirmHistory: true,
    });
    expect(await response.json()).toMatchObject({ error: "profile_new_chat_required" });
  }
});
test("подмена локального адреса после выбора не отправляет сводку и не создаёт запись в ленте", async () => {
  const list = await catalog();
  const target = required(list.providers.find((p) => p.provider === "ollama"));
  const spec = { ...required(list.cards[1]).record.spec, target, name: "На месте" };
  expect((await post(`${path}/save`, { scope: "user", spec })).ok).toBe(true);
  const card = required((await catalog()).cards.find((p) => p.record.spec.name === spec.name));
  expect((await post(`${path}/apply`, { choice: choose(card), expected: null })).ok).toBe(true);
  app.state.env.OLLAMA_HOST = "http://127.0.0.1:58999";
  const response = await post(`/sessions/${id}/messages`, {
    workdir: wd,
    content: "SUMMARY_CANARY",
    client_message_id: crypto.randomUUID(),
    literal_summary: true,
    expected_profile: card.reviewId,
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: "profile_blocked" });
  const plain = await post(`/sessions/${id}/messages`, {
    workdir: wd,
    content: "PLAIN_CANARY",
    expected_profile: card.reviewId,
  });
  expect(plain.status).toBe(409);
  expect(await plain.json()).toMatchObject({ error: "profile_blocked" });
  expect(built).toHaveLength(0);
  expect(app.state.log.hasEvents(id)).toBe(false);
});
test("сводка не читает @файлы, не выполняет команды, второй раз не принимается", async () => {
  writeFileSync(join(wd, "private.md"), "FILE_CANARY");
  const body = {
    workdir: wd,
    content: "/reload и @private.md — это текст",
    literal_summary: true,
    client_message_id: crypto.randomUUID(),
  };
  const send = () => post(`/sessions/${id}/messages`, body);
  const response = await send();
  expect(response.ok).toBe(true);
  await response.text();
  const logs = JSON.stringify(app.state.log.records(id));
  expect(logs).toContain(body.content);
  expect(logs).not.toContain("FILE_CANARY");
  body.client_message_id = crypto.randomUUID();
  expect((await send()).status).toBe(409);
});

for (const scope of ["user", "project"] as const)
  test(`preview проверяет ревизию ${scope}, копия не наследует разрешения`, async () => {
    const { seed, notes } = await import("./support/plugin-runtime.ts");
    const spec = { ...required((await catalog()).cards[1]).record.spec, plugins: ["pkg:package0"] };
    const saved = ProfileRecord.parse(await (await post(`${path}/save`, { scope, spec })).json());
    await seed({ env: app.state.env, root: wd, sessionId: id }, [saved.ref], [notes]);
    const card = required((await catalog()).cards.find((c) => c.record.ref.id === saved.ref.id));
    const previous = { ...saved.ref, revision: saved.revision };
    const url = `${path}/preview`;
    expect(await (await post(url, { spec, previous })).json()).toMatchObject({
      reviewId: card.reviewId,
      blocked: [],
      missing: [],
    });
    expect((await post(url, { spec, previous: { ...previous, revision: "stale" } })).status).toBe(
      409,
    );
    const copy = (await (await post(url, { spec })).json()) as ProfileCard;
    expect(copy.blocked.length).toBeGreaterThan(0);
  });

test("повторный выбор Основного не передаёт прежнюю историю новому MCP", async () => {
  const { seed: install, direct, mainRef } = await import("./support/plugin-runtime.ts");
  const rt = await app.state.runtimes.get(id, wd);
  await message("history");
  await install({ ...rt.profileContext(), sessionId: id }, [mainRef], [direct]);
  const choice = choose(required((await catalog()).cards[0]));
  const result = await post(`${path}/apply`, { choice, expected: null, confirmHistory: true });
  expect(await result.json()).toMatchObject({ error: "profile_new_chat_required" });
  expect(rt.binding()).toBeNull();
});

for (const explicit of [false, true]) {
  test(`смена учётки блокирует переход с историей, явный Основной = ${explicit}`, async () => {
    app.state.env.ANTHROPIC_API_KEY = "OLD_FAKE_CANARY";
    const main = required((await catalog()).cards[0]);
    if (explicit)
      expect((await post(`${path}/apply`, { choice: choose(main), expected: null })).ok).toBe(true);
    const expected = explicit ? main.reviewId : null;
    await message("PRIVATE", expected);
    app.state.env.ANTHROPIC_API_KEY = "NEW_FAKE_CANARY";
    const list = await catalog();
    const choice = choose(required(list.cards[1]));
    const result = await post(`${path}/apply`, { choice, expected, confirmHistory: true });
    expect(await result.json()).toEqual({ error: "profile_new_chat_required" });
    expect(JSON.stringify([list, app.state.log.info(id)?.meta])).not.toContain("FAKE_CANARY");
    expect(providers.get(id)?.requests).toHaveLength(1);
  });
}

test("неявный Основной не подтверждает задним числом подключение из mcp.json", async () => {
  await message("PRIVATE");
  const dir = userConfigDir(app.state.env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "mcp.json"),
    JSON.stringify({ mcpServers: { late: { command: "never-run" } } }),
  );
  const { cards } = await catalog();
  const main = required(cards[0]);
  expect(main.available.some((c) => c.name === "late")).toBe(true);
  const result = await post(`${path}/apply`, {
    choice: choose(main),
    expected: null,
    confirmHistory: true,
  });
  expect(await result.json()).toEqual({ error: "profile_new_chat_required" });
  const safe = await post(`${path}/apply`, { choice: choose(required(cards[1])), expected: null });
  expect(safe.ok).toBe(true);
});

test("после отзыва доверия apply не меняет чат и не запускает ход", async () => {
  await message("PRIVATE");
  const choice = choose(required((await catalog()).cards[1]));
  trusted = false;
  const result = await post(`${path}/apply`, { choice, expected: null });
  expect(result.status).toBe(403);
  expect(app.state.log.info(id)?.meta.leadProfile).toBeUndefined();
  expect(providers.get(id)?.requests).toHaveLength(1);
});

test("старый чат с тем же провайдером и моделью позволяет подтвердить учётку без нового чата", async () => {
  app.state.env.ANTHROPIC_API_KEY = "LEGACY_FAKE";
  const rt = await app.state.runtimes.get(id, wd);
  const legacy = seed(app.state.log, wd, "HISTORY");
  app.state.log.setMeta(legacy, { initialRoute: rt.routeKey(rt.baseConfig()) });
  const url = `/sessions/${legacy}/profiles`;
  const choice = choose(required((await catalog(url)).cards[1]));
  const body = { choice, expected: null };
  const pending = await post(`${url}/apply`, body);
  expect(pending.status).toBe(409);
  expect(await pending.json()).toEqual({ error: "profile_confirm_history" });
  expect(app.state.log.info(legacy)?.meta.leadProfile).toBeUndefined();
  expect((await post(`${url}/apply`, { ...body, confirmHistory: true })).ok).toBe(true);
  expect(built).toHaveLength(0);
  const main = choose(required((await catalog(url)).cards[0]));
  expect((await post(`${url}/apply`, { choice: main, expected: choice.reviewId })).ok).toBe(true);
  expect(JSON.stringify(app.state.log.info(legacy))).not.toContain("LEGACY_FAKE");
});

test("прежний initialRoute подтверждает ту же локальную модель, но не новый путь прокси", async () => {
  const env = app.state.env;
  env.LUNA_PROVIDER = "ollama";
  env.LUNA_MODEL = "test";
  env.OLLAMA_HOST = "http://127.0.0.1:38080/Proxy";
  const rt = await app.state.runtimes.get(id, wd);
  const initialRoute = rt.routeKey(rt.baseConfig());
  const legacy = seed(app.state.log, wd, "HISTORY");
  app.state.log.setMeta(legacy, { initialRoute });
  const url = `/sessions/${legacy}/profiles`;
  const apply = async () => {
    const choice = choose(required((await catalog(url)).cards[1]));
    return post(`${url}/apply`, { choice, expected: null });
  };
  env.OLLAMA_HOST = "http://127.0.0.1:38080/proxy";
  expect(await (await apply()).json()).toEqual({ error: "profile_new_chat_required" });
  env.OLLAMA_HOST = "http://127.0.0.1:38080/Proxy";
  expect((await apply()).ok).toBe(true);
  expect(built).toHaveLength(0);
});

test("старый явный Основной без initialRoute допускает только проверяемое подмножество", async () => {
  const dir = userConfigDir(app.state.env);
  mkdirSync(dir, { recursive: true });
  const data = join(dir, "mcp.json");
  const save = (url: string) =>
    writeFileSync(data, JSON.stringify({ mcpServers: { data: { type: "http", url } } }));
  save("http://127.0.0.1:38080/First");
  const { record, reviewId } = required((await catalog()).cards[0]);
  const legacy = seed(app.state.log, wd, "HISTORY");
  app.state.log.setMeta(legacy, { leadProfile: { version: 1, record, reviewId } });
  const url = `/sessions/${legacy}/profiles`;
  const apply = (card: ProfileCard) =>
    post(`${url}/apply`, { choice: choose(card), expected: reviewId });
  save("http://127.0.0.1:38080/Second");
  const changed = required((await catalog(url)).cards[0]);
  expect(await (await apply(changed)).json()).toEqual({ error: "profile_new_chat_required" });
  save("http://127.0.0.1:38080/First");
  const analyst = required((await catalog(url)).cards[1]);
  expect((await apply(analyst)).ok).toBe(true);
  expect(built).toHaveLength(0);
});

test("снимок неявного Основного в fork переживает перестановку ролей, но не смену пути", async () => {
  const env = app.state.env;
  env.LUNA_PROVIDER = "ollama";
  env.LUNA_MODEL = "local";
  env.OLLAMA_HOST = "http://127.0.0.1:38080/First";
  const config = join(wd, ".luna.toml");
  writeFileSync(config, '[model]\nfast="a"\nplan="b"\n');
  await message("HISTORY");
  const child = await (await app.state.runtimes.get(id, wd)).fork();
  const url = `/sessions/${child.id}/profiles`;
  const apply = async () => {
    const choice = choose(required((await catalog(url)).cards[1]));
    return post(`${url}/apply`, { choice, expected: null });
  };
  env.OLLAMA_HOST = "http://127.0.0.1:38080/first";
  expect(await (await apply()).json()).toEqual({ error: "profile_new_chat_required" });
  env.OLLAMA_HOST = "http://127.0.0.1:38080/First";
  writeFileSync(config, '[model]\nfast="b"\nplan="a"\n');
  expect((await apply()).ok).toBe(true);
  expect(app.state.log.info(id)?.meta.leadProfile).toBeUndefined();
});

test("прежний Main подтверждает сохранённый MCP плагина только с прежним входом", async () => {
  const { seed: install, direct, mainRef } = await import("./support/plugin-runtime.ts");
  const rt = await app.state.runtimes.get(id, wd);
  await install({ ...rt.profileContext(), sessionId: id }, [mainRef], [direct]);
  rt.beginTurn();
  const meta = app.state.log.info(id)?.meta;
  const legacy = seed(app.state.log, wd, "HISTORY");
  const url = `/sessions/${legacy}/profiles`;
  const choice = choose(required((await catalog(url)).cards[0]));
  const apply = () => post(`${url}/apply`, { choice, expected: null });
  app.state.log.setMeta(legacy, { initialRoute: meta?.initialRoute, pluginRecipients: ["old"] });
  expect(await (await apply()).json()).toEqual({ error: "profile_new_chat_required" });
  app.state.log.setMeta(legacy, { pluginRecipients: meta?.pluginRecipients });
  expect((await apply()).ok).toBe(true);
  expect(built).toHaveLength(0);
});

test("смена ключа после apply блокирует следующий ход до передачи истории", async () => {
  app.state.env.ANTHROPIC_API_KEY = "FAKE_ONE";
  await message("HISTORY");
  const analyst = required((await catalog()).cards[1]);
  expect((await post(`${path}/apply`, { choice: choose(analyst), expected: null })).ok).toBe(true);
  app.state.env.ANTHROPIC_API_KEY = "FAKE_TWO";
  const response = await post(`/sessions/${id}/messages`, {
    workdir: wd,
    expected_profile: analyst.reviewId,
    content: "PRIVATE_DRAFT",
  });
  expect(await response.json()).toEqual({ error: "profile_blocked" });
  expect(JSON.stringify(app.state.log.records(id))).not.toContain("PRIVATE_DRAFT");
  expect(built).toHaveLength(1);
});

function projectModel(provider: "aaa" | "bbb") {
  writeFileSync(
    join(wd, ".luna.toml"),
    `[model]
provider = "${provider}"
name = "model-${provider}"
[provider.custom.aaa]
base_url = "http://127.0.0.1:38081/v1"
default_model = "model-aaa"
[provider.custom.bbb]
base_url = "http://127.0.0.1:38082/v1"
default_model = "model-bbb"
`,
  );
}

async function routeChoices() {
  projectModel("aaa");
  const list = await catalog();
  const spec = {
    ...required(list.cards[1]).record.spec,
    name: "Только A",
    target: required(list.providers.find((p) => p.provider === "aaa")),
  };
  expect((await post(`${path}/save`, { scope: "user", spec })).ok).toBe(true);
  const apply = async (name: string) => {
    const card = required((await catalog()).cards.find((c) => c.record.spec.name === name));
    return post(`${path}/apply`, { choice: choose(card), expected: null });
  };
  return { a: () => apply(spec.name), current: () => apply("Аналитик") };
}

async function switchToB() {
  const result = await post(`/sessions/${id}/command`, {
    workdir: wd,
    line: "/model bbb model-bbb",
  });
  expect(await result.json()).toMatchObject({ effects: { provider: "bbb", model: "model-bbb" } });
}

async function requiresNewChat(response: Response) {
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: "profile_new_chat_required" });
}

test("отклонённое поручение на A не открывает A историю первого хода на B", async () => {
  const { a, current } = await routeChoices();
  const rejected = await post(`/sessions/${id}/messages`, {
    workdir: wd,
    content: "@[Нет](luna-agent:none) test",
  });
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toEqual({ error: "profile_blocked" });
  expect(app.state.log.hasEvents(id)).toBe(false);
  expect(app.state.log.info(id)?.meta.initialRoute).toBeUndefined();
  expect(app.state.log.info(id)?.meta.profileRecipients).toBeUndefined();
  expect(providers.get(id)?.requests).toHaveLength(0);
  await switchToB();
  await message("ONLY_B");
  expect(providers.get(id)?.requests[0]?.model).toBe("model-bbb");
  await requiresNewChat(await a());
  expect((await current()).ok).toBe(true);
});

test("после /reload правка конфига на B не даёт B историю бандла A", async () => {
  const { a, current } = await routeChoices();
  expect((await post(`/sessions/${id}/command`, { workdir: wd, line: "/reload" })).ok).toBe(true);
  const cached = required(providers.get(id));
  projectModel("bbb");
  await message("ONLY_A");
  expect(cached.requests[0]?.model).toBe("model-aaa");
  await requiresNewChat(await current());
  const applied = await a();
  expect(applied.ok).toBe(true);
  await message("NEXT", ((await applied.json()) as ProfileCard).reviewId);
  const request = providers.get(id)?.requests[0];
  expect(request?.model).toBe("model-aaa");
  expect(JSON.stringify(request?.messages)).toContain("ONLY_A");
});

test("/model меняет получателя истории только после хода, прежняя модель не получает новые реплики", async () => {
  const { a, current } = await routeChoices();
  await message("FROM_A");
  await switchToB();
  await requiresNewChat(await current());
  await message("ONLY_B");
  const request = providers.get(id)?.requests[0];
  expect(request?.model).toBe("model-bbb");
  expect(JSON.stringify(request?.messages)).toContain("FROM_A");
  await app.state.runtimes.drop(id);
  await requiresNewChat(await a());
  expect((await current()).ok).toBe(true);
});

for (const stop of ["cancelled", "error"]) {
  test(`неявный ход после /model при ${stop} не открывает новую реплику прежней модели`, async () => {
    const { a, current } = await routeChoices();
    await message("FROM_A");
    await switchToB();
    const fake = required(providers.get(id));
    const stream = fake.stream.bind(fake);
    fake.stream = async function* (request) {
      for await (const event of stream(request)) {
        if (stop === "cancelled") app.state.manager.cancel(id);
        else throw new Error("fake failure");
        yield event;
      }
    };
    const response = await post(`/sessions/${id}/messages`, { workdir: wd, content: "ONLY_B" });
    expect(await response.text()).toContain(`"event":"${stop}"`);
    expect(JSON.stringify(app.state.log.records(id))).toContain("ONLY_B");
    await requiresNewChat(await a());
    await requiresNewChat(await current());
    const fork = await (await app.state.runtimes.get(id, wd)).fork();
    const url = `/sessions/${fork.id}/profiles`;
    const choice = choose(required((await catalog(url)).cards[1]));
    await requiresNewChat(await post(`${url}/apply`, { choice, expected: null }));

    await switchToB();
    const retry = await post(`/sessions/${id}/background`, { workdir: wd, content: "RETRY" });
    expect(retry.ok).toBe(true);
    await app.state.manager.wait(id);
    await Promise.all(app.state.finishing);
    expect(JSON.stringify(providers.get(id)?.requests[0]?.messages)).toContain("ONLY_B");
    await requiresNewChat(await a());
    expect((await current()).ok).toBe(true);
  });
}
