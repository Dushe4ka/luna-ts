/**
 * Проводка автопрофилей: запуски попадают в журнал, триггеры срабатывают, уведомления
 * доставляются, конец сервера останавливает анализы (порт `PY/tests/test_autoprofiles_wiring.py`).
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AbsPath,
  AssemblyLog,
  DISTILL_PROMPT,
  EventLog,
  FakeProvider,
  type ModelRequest,
  ProjectIndex,
  RateGate,
  Session,
  SlotGate,
  toAbsPath,
  userConfigDir,
} from "@luna/core";
import { type AgentBundle, buildAgent } from "../src/agent.ts";
import { type CliDeps, main } from "../src/cli.ts";
import { defaultConfig, loadConfig } from "../src/config/config.ts";
import {
  AutoProfiles,
  backgroundCount,
  DistillReport,
  deliverNotices,
  EVERY,
  localTransport,
  makeOnRecorded,
  openJournal,
  startBackground,
  stopBackground,
  weeklyDistill,
} from "../src/extensions/autoprofiles.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import {
  cleanup,
  type Env,
  makeApp,
  makeEnv,
  type Served,
  send,
  serve,
  settle,
  stripIndex,
  until,
} from "./support/server.ts";

let tmp: string;
let env: Env;
let wd: string;
let served: Served | null = null;
const bundles: AgentBundle[] = [];

beforeEach(() => {
  ({ tmp, env } = makeEnv("автопрофили-проводка-"));
  wd = join(tmp, "проект с пробелом");
  mkdirSync(wd);
  wd = realpathSync.native(wd);
});
afterEach(async () => {
  await served?.close();
  served = null;
  for (const b of bundles.splice(0)) await b.close().catch(() => {});
  await stopBackground();
  cleanup(tmp);
});

const record = (journal: AssemblyLog, over: Partial<Parameters<AssemblyLog["record"]>[0]> = {}) =>
  journal.record({
    workdir: "/w",
    parentSession: "p",
    childSession: "c",
    baseProfile: "gp",
    dynamic: true,
    spec: {},
    task: "t",
    ok: true,
    cancelled: false,
    hitMaxSteps: false,
    steps: 1,
    cost: 0,
    ...over,
  });

const isDistill = (r: ModelRequest) => r.system === DISTILL_PROMPT;

async function runTurn(bundle: AgentBundle): Promise<void> {
  const log = new EventLog(join(tmp, "log.db"));
  try {
    const session = Session.create(log, toAbsPath(wd));
    for await (const _ of bundle.agent.run(session, { text: "go" })) {
      // события не нужны
    }
  } finally {
    log.close();
  }
}

test("buildAgent journals subagent runs in the process journal", async () => {
  const provider = new FakeProvider([
    FakeProvider.call("task", { subagent_type: "researcher", description: "look", prompt: "x" }),
    FakeProvider.text("child done"),
    FakeProvider.text("parent done"),
  ]);
  const config = loadConfig({ cli: { workdir: wd }, env, cwd: wd });
  const bundle = await buildAgent(config, { provider, env });
  bundles.push(bundle);
  await runTurn(bundle);
  const runs = openJournal(env).pending();
  expect(runs.map((r) => r.baseProfile)).toEqual(["researcher"]);
  expect(runs[0]?.workdir).toBe(wd);
});

test("journal: null records nothing", async () => {
  const provider = new FakeProvider([
    FakeProvider.call("task", { subagent_type: "researcher", description: "look", prompt: "x" }),
    FakeProvider.text("child done"),
    FakeProvider.text("parent done"),
  ]);
  const config = loadConfig({ cli: { workdir: wd }, env, cwd: wd });
  const bundle = await buildAgent(config, { provider, env, journal: null });
  bundles.push(bundle);
  await runTurn(bundle);
  expect(openJournal(env).pending()).toEqual([]);
});

test("the EVERY-th run starts one background analysis on the fast role, through the gate", async () => {
  const journal = openJournal(env);
  for (let i = 0; i < EVERY - 1; i++) record(journal, { workdir: wd, childSession: `c${i}` });
  // ответ анализа и ответ родителя — оба текст: порядок их запросов не важен
  const provider = new FakeProvider([
    FakeProvider.call("task", { subagent_type: "researcher", description: "look", prompt: "x" }),
    FakeProvider.text("child done"),
    FakeProvider.text('{"profiles": []}'),
    FakeProvider.text('{"profiles": []}'),
    FakeProvider.call("task", { subagent_type: "researcher", description: "again", prompt: "y" }),
    FakeProvider.text("child done"),
    FakeProvider.text("parent done"),
  ]);
  const gate = new RateGate(null);
  const acquire = spyOn(gate, "acquire");
  const config = loadConfig({ cli: { workdir: wd }, env, cwd: wd });
  const slots = new SlotGate(1);
  const requests = spyOn(slots, "acquire");
  const bundle = await buildAgent(config, {
    provider,
    env,
    gate,
    slots: { gate: slots, onWait: () => {} },
  });
  bundles.push(bundle);
  await runTurn(bundle);
  // анализ идёт в фоне: дождаться его конца, не отменяя
  await until(() => backgroundCount() === 0);
  expect(provider.requests.filter(isDistill)).toHaveLength(1);
  expect(acquire.mock.calls.length).toBe(provider.requests.length); // всё — через gate процесса
  expect(requests.mock.calls).toHaveLength(provider.requests.length);
  // Только анализ не относится к сессии, его ожидание не меняет статус чата.
  expect(requests.mock.calls.filter(([, onWait, scope]) => !onWait && !scope)).toHaveLength(1);
  expect([slots.active, slots.waiting]).toEqual([0, 0]);
  expect(openJournal(env).getMeta("distill_last_ts")).not.toBeNull();
  // второй ход: снова запуск, но окно в час занято — нового запроса нет (R2)
  await runTurn(bundle);
  expect(provider.requests.filter(isDistill)).toHaveLength(1);
  expect(backgroundCount()).toBe(0);
});

test("the counter-triggered analysis takes the fast role from the user config only", async () => {
  const userDir = join(env.XDG_CONFIG_HOME as string, "luna");
  mkdirSync(userDir, { recursive: true });
  writeFileSync(join(userDir, "config.toml"), '[model]\nfast = "user-fast"\n');
  // доверенный проект пытается направить анализ журнала всех проектов на свою модель
  writeFileSync(join(wd, ".luna.toml"), '[model]\nfast = "project-fast"\n');
  const journal = openJournal(env);
  for (let i = 0; i < EVERY - 1; i++) record(journal, { workdir: wd, childSession: `c${i}` });
  const provider = new FakeProvider([
    FakeProvider.call("task", { subagent_type: "researcher", description: "look", prompt: "x" }),
    FakeProvider.text("child done"),
    FakeProvider.text('{"profiles": []}'),
    FakeProvider.text('{"profiles": []}'),
  ]);
  const config = loadConfig({ cli: { workdir: wd }, env, cwd: wd });
  expect(config.roles.fast).toBe("project-fast");
  const bundle = await buildAgent(config, { provider, env, gate: new RateGate(null) });
  bundles.push(bundle);
  await runTurn(bundle);
  await until(() => backgroundCount() === 0);
  const distill = provider.requests.filter(isDistill);
  expect(distill.map((r) => r.model)).toEqual(["user-fast"]);
});

// Фоновый анализ получает журнал всех проектов, включая записи вне текущей папки.
const marker = "other-project-marker";

function offlineProfile(settings: string) {
  const dir = userConfigDir(env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), `[network]\noffline = true\n${settings}`);
  return loadConfig({ env, cwd: dir });
}

/** Настоящие адаптеры, но вместо сети сохраняем только адреса запросов с маркером. */
function fakeTransport() {
  const original = globalThis.fetch;
  const destinations: string[] = [];
  const models: string[] = [];
  let first = true;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const analysis = String(init.body).includes(marker);
    if (analysis) {
      destinations.push(url);
      models.push(JSON.parse(String(init.body)).model);
    }
    if (analysis && !url.endsWith("/chat/completions")) return new Response(null, { status: 400 });
    const task = {
      index: 0,
      id: "call",
      type: "function",
      function: {
        name: "task",
        arguments: JSON.stringify({
          subagent_type: "researcher",
          description: "look",
          prompt: "x",
        }),
      },
    };
    const choice =
      first && !analysis
        ? { delta: { tool_calls: [task] }, finish_reason: "tool_calls" }
        : { delta: { content: '{"profiles":[]}' }, finish_reason: "stop" };
    first = false;
    return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as typeof fetch;
  return {
    destinations,
    models,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("внутренний транспорт сохраняет путь адаптера и проверяет origin", async () => {
  const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([
    { family: 4, address: "10.1.2.3", ttl: 0 },
  ]);
  const transport = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  try {
    const origin = "https://model.corp.example:8443";
    const send = await localTransport(`${origin}/v1`);
    if (!send) throw new Error("expected local transport");
    await send(`${origin}/v1/responses?stream=true`, { method: "POST" });
    const [url, init] = transport.mock.calls[0] ?? [];
    expect(url).toBe("https://10.1.2.3:8443/v1/responses?stream=true");
    expect(new Headers(init?.headers).get("host")).toBe("model.corp.example:8443");
    expect(init).toMatchObject({ proxy: false, tls: { serverName: "model.corp.example" } });
    await expect(send("https://another.test/v1/responses", {})).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
  } finally {
    transport.mockRestore();
    dns.mockRestore();
  }
});

for (const trigger of ["weeklyDistill", "onRecorded"] as const) {
  test.each([
    ["пресет по умолчанию", ""],
    ["облачная fast", '[model]\nprovider = "ollama"\nfast = "anthropic:cloud"'],
    ["внешний OLLAMA_HOST", '[model]\nprovider = "ollama"'],
    [
      "публичный IP",
      '[model]\nprovider = "lab"\n[provider.custom.lab]\nbase_url = "https://203.0.113.9/v1"',
    ],
  ])(`офлайн ${trigger}: %s — журнал остаётся на месте`, async (scenario, settings) => {
    env.ANTHROPIC_API_KEY = "fake";
    if (scenario === "внешний OLLAMA_HOST") env.OLLAMA_HOST = "https://external.test";
    const cfg = offlineProfile(settings);
    const journal = openJournal(env);
    record(journal, { task: marker });
    const transport = fakeTransport();
    try {
      if (trigger === "weeklyDistill") {
        await weeklyDistill(cfg, env, new RateGate(null));
      } else {
        writeFileSync(
          join(wd, ".luna.toml"),
          `[model]
provider = "project"
fast = "project-small"
[provider.custom.project]
base_url = "http://127.0.0.1:1234/v1"`,
        );
        for (let i = 1; i < EVERY - 1; i++) record(journal, { childSession: `c${i}` });
        const bundle = await buildAgent(loadConfig({ cli: { workdir: wd }, env, cwd: wd }), {
          env,
        });
        bundles.push(bundle);
        await runTurn(bundle);
        await until(() => backgroundCount() === 0);
        expect(journal.countAfter(0)).toBe(EVERY);
      }
      expect(transport.destinations).toEqual([]);
      expect(journal.getMeta("distill_last_ts")).toBeNull();
      expect(journal.getMeta("distill_last_id")).toBeNull();
    } finally {
      transport.restore();
    }
  });
}

test.each([
  ["пресет", ""],
  ["fast", '[model]\nprovider = "ollama"\nfast = "anthropic:cloud"'],
  [
    "смешанный DNS .local",
    '[model]\nprovider = "lab"\n[provider.custom.lab]\nbase_url = "https://llm.local/v1"\nenv_var = "ANTHROPIC_API_KEY"',
  ],
  [
    "смешанный DNS",
    '[model]\nprovider = "lab"\n[provider.custom.lab]\nbase_url = "https://llm.corp.example/v1"\nenv_var = "ANTHROPIC_API_KEY"',
  ],
])("офлайн: запрещённый адресат (%s) не читает ключ и не занимает слот", async (_, settings) => {
  const cfg = offlineProfile(settings);
  const journal = openJournal(env);
  record(journal, { task: marker });
  let reads = 0;
  Object.defineProperty(env, "ANTHROPIC_API_KEY", {
    get() {
      reads++;
      return "fake";
    },
  });
  const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([
    { address: "10.1.2.3", family: 4, ttl: 0 },
    { address: "203.0.113.2", family: 4, ttl: 0 },
  ]);
  const slots = new SlotGate(1);
  const acquire = spyOn(slots, "acquire");
  const transport = fakeTransport();
  try {
    await weeklyDistill(cfg, env, new RateGate(null), { slots });
    expect(reads).toBe(0);
    expect(acquire).not.toHaveBeenCalled();
    expect(transport.destinations).toEqual([]);
    expect(journal.getMeta("distill_last_ts")).toBeNull();
  } finally {
    transport.restore();
    dns.mockRestore();
  }
});

test.each([
  ["lab:small", "https://10.1.2.3:8443/v1/chat/completions", "small"],
  ["ollama:qwen:7b", "http://192.168.1.8:11434/team-a/v1/chat/completions", "qwen:7b"],
])(
  "офлайн: только выбранная внутренняя fast %s без ключей основной и других ролей",
  async (fast, url, model) => {
    env.OLLAMA_HOST = "http://192.168.1.8:11434/team-a/";
    const cfg = offlineProfile(`[model]
fast = "${fast}"
vision = "openai:vision"
[provider.custom.lab]
base_url = "https://llm.corp.example:8443/v1"`);
    record(openJournal(env), { task: marker });
    const dns = spyOn(Bun.dns, "lookup").mockResolvedValue([
      { address: "10.1.2.3", family: 4, ttl: 0 },
    ]);
    const transport = fakeTransport();
    const slots = new SlotGate(1);
    const acquire = spyOn(slots, "acquire");
    try {
      await weeklyDistill(cfg, env, new RateGate(null), { slots });
      expect(transport.destinations).toEqual([url]);
      expect(transport.models).toEqual([model]);
      expect(acquire).toHaveBeenCalledTimes(1);
      expect([slots.active, slots.waiting]).toEqual([0, 0]);
    } finally {
      transport.restore();
      dns.mockRestore();
    }
  },
);

test("офлайн onRecorded: адаптер чата не подменяет пользовательский адрес анализа", async () => {
  const cfg = offlineProfile(`[model]
provider = "lab"
fast = "qwen:7b"
[provider.custom.lab]
base_url = "http://10.1.2.3:8000/v1"`);
  const journal = openJournal(env);
  for (let i = 0; i < EVERY - 1; i++) record(journal, { childSession: `c${i}`, task: marker });
  const provider = new FakeProvider([
    FakeProvider.call("task", { subagent_type: "researcher", description: "look", prompt: "x" }),
    FakeProvider.text("child done"),
    FakeProvider.text("parent done"),
    FakeProvider.text("extra"),
  ]);
  const bundle = await buildAgent({ ...cfg, workdir: wd, provider: "ollama" }, { env, provider });
  bundles.push(bundle);
  const transport = fakeTransport();
  try {
    await runTurn(bundle);
    await until(() => backgroundCount() === 0);
    expect(provider.requests.filter(isDistill)).toHaveLength(0);
    expect(transport.destinations).toEqual(["http://10.1.2.3:8000/v1/chat/completions"]);
    expect(transport.models).toEqual(["qwen:7b"]);
  } finally {
    transport.restore();
  }
});

test("onRecorded starts one background analysis at a time", async () => {
  const journal = new AssemblyLog(join(tmp, "s.db"));
  try {
    const auto = new AutoProfiles(journal, { env });
    const calls: Array<[string, boolean]> = [];
    const release = Promise.withResolvers<void>();
    auto.distill = async (_provider, model, opts) => {
      calls.push([model, opts.allowWrite]);
      await release.promise;
      return new DistillReport();
    };
    const hook = makeOnRecorded(auto, {
      fast: { provider: new FakeProvider([]), model: "fast-model" },
      allowWrite: false,
    });
    const session = {} as Session;
    for (let i = 0; i < EVERY - 2; i++) record(journal, { childSession: `c${i}` });
    for (let i = 0; i < 3; i++) hook(record(journal, { childSession: `h${i}` }), session);
    expect(calls).toEqual([["fast-model", false]]); // один живой анализ за раз
    expect(backgroundCount()).toBe(1);
    release.resolve();
    await stopBackground();
    expect(backgroundCount()).toBe(0);
  } finally {
    journal.close();
  }
});

test("onRecorded checks auto-disable only for profiles Luna saved", () => {
  const journal = new AssemblyLog(join(tmp, "s.db"));
  try {
    const auto = new AutoProfiles(journal, { env });
    const seen: string[] = [];
    auto.checkDisable = (name) => {
      seen.push(name);
      return null;
    };
    journal.addVersion({
      name: "mw",
      path: join(tmp, "x.toml"),
      action: "save",
      version: 1,
      spec: {},
      prev: null,
    });
    const hook = makeOnRecorded(auto, {
      fast: { provider: new FakeProvider([]), model: "m" },
      allowWrite: false,
    });
    const session = {} as Session;
    hook(record(journal, { baseProfile: "mw", dynamic: false, ok: false }), session);
    hook(record(journal, { baseProfile: "researcher", dynamic: false, ok: false }), session);
    expect(seen).toEqual(["mw"]);
  } finally {
    journal.close();
  }
});

test("a streamed turn shows queued notices before turn_done", async () => {
  const journal = openJournal(env);
  const text = "Luna отключила профиль `x`: из последних 10 запусков успешны 2";
  journal.pushNotice("warn", text);
  const app = makeApp(env);
  served = serve(app);
  const { events } = await send(served, "s1", wd, "hi");
  await settle(app);
  const kinds = events.map((e) => e.event);
  const notice = { event: "notice", level: "warn", text };
  expect(stripIndex(events)[kinds.indexOf("turn_done") - 1]).toEqual(notice);
  expect(openJournal(env).drainNotices()).toEqual([]); // выдано ровно один раз
  // в журнале сессии: история покажет его снова
  const resp = await served.fetch(`/sessions/s1/messages?workdir=${encodeURIComponent(wd)}`);
  const history = (await resp.json()) as { messages: unknown[] };
  expect(history.messages.at(-1)).toEqual({ role: "notice", level: "warn", text });
});

test("a background run leaves notices for a watched turn", async () => {
  openJournal(env).pushNotice("info", "Luna сохранила профиль `x` (5/5 успешно)");
  const app = makeApp(env);
  served = serve(app);
  const resp = await served.fetch("/sessions/b1/background", {
    method: "POST",
    json: { workdir: wd, content: "go" },
  });
  await resp.arrayBuffer();
  await app.state.manager.wait("b1");
  await settle(app);
  expect(openJournal(env).drainNotices()).toEqual([
    ["info", "Luna сохранила профиль `x` (5/5 успешно)"],
  ]);
});

test("deliverNotices requeues what emit did not take", () => {
  const journal = new AssemblyLog(join(tmp, "s.db"));
  try {
    for (const text of ["one", "two", "three"]) journal.pushNotice("info", text);
    const shown: string[] = [];
    expect(() =>
      deliverNotices(journal, (_level, text) => {
        if (text === "two") throw new Error("disk full");
        shown.push(text);
      }),
    ).toThrow("disk full");
    expect(shown).toEqual(["one"]);
    expect(journal.drainNotices()).toEqual([
      ["info", "two"],
      ["info", "three"],
    ]);
  } finally {
    journal.close();
  }
});

test("недельный анализ ждёт общего места и запрашивает модель один раз", async () => {
  record(openJournal(env), { workdir: wd });
  const slots = new SlotGate(1);
  const release = await slots.acquire();
  const config = { ...defaultConfig(wd), provider: "ollama", roles: { fast: "ollama:local" } };
  const transport = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      'data: {"choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } },
    ),
  );
  const pending = weeklyDistill(config, env, new RateGate(null), { slots });
  try {
    expect([slots.active, slots.waiting]).toEqual([1, 1]);
    expect(transport).not.toHaveBeenCalled();
    release();
    await pending;
    expect(transport).toHaveBeenCalledTimes(1);
    expect([slots.active, slots.waiting]).toEqual([0, 0]);
  } finally {
    release();
    await pending;
    transport.mockRestore();
  }
});

test("the weekly analysis skips without records", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const distill = spyOn(AutoProfiles.prototype, "distill");
  try {
    await weeklyDistill(defaultConfig(wd), env, new RateGate(null));
    expect(distill).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    distill.mockRestore();
    warn.mockRestore();
  }
});

test("the weekly analysis without a key warns and never throws", async () => {
  record(openJournal(env), { workdir: wd });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const config = { ...defaultConfig(wd), provider: "openai" };
    await weeklyDistill(config, env, new RateGate(null));
    expect(String(warn.mock.calls[0]?.[0])).toStartWith("weekly distill skipped: ");
    expect(openJournal(env).getMeta("distill_last_ts")).toBeNull(); // окно не занято
  } finally {
    warn.mockRestore();
  }
});

test("server shutdown stops the weekly and background analyses", async () => {
  const started = Promise.withResolvers<void>();
  const stopped: string[] = [];
  const forever = (name: string) => (signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      started.resolve();
      signal.addEventListener("abort", () => {
        stopped.push(name);
        resolve();
      });
    });
  const app = createApp({
    token: "t",
    env,
    trustCheck: null,
    build: makeSessionBuild({ env }),
    weekly: forever("weekly"),
  });
  await started.promise;
  startBackground("background distill", forever("distill"));
  expect(backgroundCount()).toBe(2);
  await shutdown(app);
  expect(stopped.sort()).toEqual(["distill", "weekly"]);
  expect(backgroundCount()).toBe(0);
});

test("a failed background analysis logs the traceback", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    startBackground("background distill", async () => {
      throw new TypeError("bad reply");
    });
    await Bun.sleep(0);
    await stopBackground();
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toStartWith("background distill failed: bad reply\n");
    expect(text).toContain("TypeError");
  } finally {
    warn.mockRestore();
  }
});

test("luna run --no-server prints queued notices after the turn", async () => {
  const db = env.LUNA_DB as string;
  const index = new ProjectIndex(db);
  index.trust(wd as AbsPath);
  index.close();
  openJournal(env).pushNotice("info", "Luna сохранила профиль `x` (5/5 успешно)");
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    isTty: false,
    env: { ...env, XDG_STATE_HOME: join(tmp, "state"), DEEPSEEK_API_KEY: "test-key" },
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    cwd: wd,
    makeProvider: () => new FakeProvider([FakeProvider.text("ok")]),
  };
  writeFileSync(join(wd, "README.md"), "# x\n");
  const code = await main(["run", "--json", "--provider", "deepseek", "--no-server", "hi"], deps);
  expect(err.join("")).toBe("");
  expect(code).toBe(0);
  const events = out
    .join("")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const done = events.findIndex((e) => e.event === "turn_done");
  expect(events[done + 1]).toEqual({
    event: "notice",
    level: "info",
    text: "Luna сохранила профиль `x` (5/5 успешно)",
  });
  expect(openJournal(env).drainNotices()).toEqual([]);
});
