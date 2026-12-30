import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { LunaClient } from "@luna/client";
import {
  EventLog,
  estimateTokens,
  FakeProvider,
  fitToolResults,
  type ModelRequest,
  ProviderError,
  type ScriptItem,
  Session,
} from "@luna/core";
import { resultText, type TurnEvent, toolResultsMessage, userMessage } from "@luna/protocol";
import {
  prepareSourceModel,
  smokeSources,
  watchOutbound,
} from "../../../scripts/desktop/smoke-sources.ts";
import { type AgentBundle, buildAgent } from "../src/agent.ts";
import { defaultConfig } from "../src/config/config.ts";
import { attachmentBudget } from "../src/materials/passages.ts";
import { createApp, shutdown } from "../src/server/app.ts";
import { makeSessionBuild } from "../src/server/runtime.ts";
import { makeTrustCheck } from "../src/server/trust.ts";
import { makeApp } from "./support/server.ts";

const measure = process.env.LUNA_D8_BENCH === "1";
let tmp: string;
let root: string;
let log: EventLog;
let bundle: AgentBundle | undefined;

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-source-budget-")));
  root = join(tmp, "project");
  mkdirSync(root);
  log = new EventLog(join(tmp, "events.db"));
});

afterEach(async () => {
  await bundle?.close();
  bundle = undefined;
  log.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

async function chat(
  script: ScriptItem[] | FakeProvider,
  window = 128_000,
  maxTokens: number | null = 1024,
) {
  const provider = Array.isArray(script) ? new FakeProvider(script) : script;
  const config = {
    ...defaultConfig(root),
    offline: true,
    model: "fixture",
    maxTokens,
    pricing: { fixture: { window } },
  };
  bundle = await buildAgent(config, {
    env: {
      HOME: tmp,
      XDG_CONFIG_HOME: tmp,
      XDG_STATE_HOME: tmp,
      APPDATA: tmp,
      LOCALAPPDATA: tmp,
      LUNA_DB: join(tmp, "events.db"),
    },
    provider,
    journal: null,
    materials: { store: log.materialStore(), personalRoot: () => null },
  });
  const agent = bundle.agent;
  const session = Session.create(log, agent.workspace.root);
  async function turn(text = "Проверь отчёт") {
    const events: TurnEvent[] = [];
    for await (const event of agent.run(session, { text })) events.push(event);
    const last = events.at(-1);
    if (last?.event !== "turn_done") throw Error(JSON.stringify(last));
    return last.sources?.at(-1);
  }
  return { agent, session, turn, requests: provider.requests };
}

function requestAt(requests: ModelRequest[], index = -1) {
  const request = requests.at(index);
  if (!request) throw Error(`Нет запроса модели с индексом ${index}`);
  return request;
}

function results(request: ModelRequest) {
  return request.messages.flatMap((m) =>
    m.content.flatMap((block) => (block.type === "tool_result" ? [resultText(block)] : [])),
  );
}

const search = (path: string, id: string) =>
  FakeProvider.call("search_documents", { query: "D8-needle", path }, id);

function searchProject() {
  for (let i = 0; i < 50; i++)
    writeFileSync(join(root, `${i}.txt`), i === 0 ? "D8-needle first" : "ничего");
  writeFileSync(join(root, "z.log"), `${"строка журнала\n".repeat(100000)}D8-needle last`);
}

test("idleHasNoReaders — запуск и приветствие не открывают документы и не обходят проект", async () => {
  searchProject();
  const opened = spyOn(fs, "open");
  const listed = spyOn(fs, "opendir");
  const reads = () => opened.mock.calls.filter(([file]) => String(file).startsWith(root + sep));
  const walks = () => listed.mock.calls.filter(([path]) => String(path) === root);
  try {
    const { turn, requests } = await chat([
      FakeProvider.text("Привет"),
      search(".", "search"),
      FakeProvider.text("Есть [S1]"),
    ]);
    expect(reads()).toHaveLength(0);
    expect(walks()).toHaveLength(0);
    const cpu = process.cpuUsage();
    const start = performance.now();
    const reply = await turn("Привет");
    const elapsed = process.cpuUsage(cpu);
    if (measure)
      console.log("D8", {
        phase: "ordinary",
        cpuMs: (elapsed.user + elapsed.system) / 1000,
        answerMs: performance.now() - start,
        estimatedInputTokens: estimateTokens(requestAt(requests)),
        rssBytes: process.memoryUsage().rss,
      });
    expect(reply).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0])).not.toContain("D8-needle");
    expect(reads()).toHaveLength(0);
    expect(walks()).toHaveLength(0);
    // Положительный контроль — наблюдатели действительно видят поиск.
    expect((await turn())?.citations).toHaveLength(1);
    expect(reads()).toHaveLength(20);
    expect(walks()).toHaveLength(1);
  } finally {
    opened.mockRestore();
    listed.mockRestore();
  }
});

test("boundedSearch — на 50 документах различаем неполный обход, пустой результат и совпадения", async () => {
  for (let i = 0; i < 50; i++) writeFileSync(join(root, `${i}.txt`), "ничего");
  writeFileSync(join(root, "z.log"), "ok\n".repeat(700000) + "D8-needle\n".repeat(30));
  const { turn, requests } = await chat([
    search(".", "partial"),
    FakeProvider.text("Пока нет [S1]"),
    search("0.txt", "empty"),
    FakeProvider.text("Нет [S1]"),
    search("z.log", "hits"),
    FakeProvider.text("Есть [S1] и [S9]"),
  ]);
  const opened = spyOn(fs, "open");
  try {
    const partial = await turn();
    expect(partial?.coverage).toMatchObject({ checked: 20, skipped: 0, partial: true });
    expect(partial?.coverage?.cursor).toBeTruthy();
    expect(partial?.citations).toBeUndefined();
    expect(opened.mock.calls.filter(([file]) => String(file).startsWith(root + sep))).toHaveLength(
      20,
    );
  } finally {
    opened.mockRestore();
  }
  const empty = await turn();
  expect(empty?.coverage).toMatchObject({ checked: 1, skipped: 0, partial: false });
  expect(empty?.coverage?.cursor).toBeUndefined();
  expect(empty?.citations).toBeUndefined();
  const hits = await turn();
  expect(hits?.citations).toHaveLength(1);
  expect(hits?.citations?.[0]?.locator).toEqual({ kind: "lines", start: 700001, end: 700001 });
  const outputs = results(requestAt(requests));
  expect(outputs).toHaveLength(3);
  for (const output of outputs) expect(output.length).toBeLessThanOrEqual(4000);
  expect(outputs.at(-1)?.match(/\[S\d+\]/g)).toHaveLength(8);
});

test("noRepeatPassage — два поиска за ход передают текст один раз, новый ход читает заново", async () => {
  writeFileSync(join(root, "a.txt"), "D8-needle 314159");
  const { turn, requests } = await chat([
    search("a.txt", "a"),
    search(".", "b"),
    FakeProvider.text("Есть [S1] и [S2]"),
    search("a.txt", "c"),
    FakeProvider.text("Снова [S1]"),
  ]);
  const first = await turn();
  expect(first?.citations).toHaveLength(1);
  const outputs = results(requestAt(requests, 2));
  expect(outputs).toHaveLength(2);
  expect(outputs[0]).toContain("314159");
  expect(outputs[1]).not.toContain("314159");
  const second = await turn();
  expect(results(requestAt(requests)).at(-1)).toContain("314159");
  expect(second?.citations).toHaveLength(1);
  expect(second?.citations?.[0]?.sourceId).not.toBe(first?.citations?.[0]?.sourceId);
});

test("offlineNoFetch — реальный поиск с FakeProvider работает без сетевого транспорта", async () => {
  writeFileSync(join(root, "a.txt"), "D8-needle");
  const network = spyOn(globalThis, "fetch").mockRejectedValue(Error("Сеть запрещена"));
  try {
    const { turn } = await chat([search(".", "local"), FakeProvider.text("Есть [S1]")]);
    expect((await turn())?.citations).toHaveLength(1);
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
  }
});

const overflow = () =>
  new ProviderError(
    "request (102010 tokens) exceeds the available context size (88832 tokens)",
    "context_length",
  );

test("переполнение без места для сокращения не выдаёт пустой поиск и не повторяет запрос", async () => {
  writeFileSync(join(root, "a.txt"), "D8-needle");
  const { agent, session, requests } = await chat([search("a.txt", "read"), [overflow()]]);
  const events = await Array.fromAsync(agent.run(session, { text: "Проверь" }));
  expect(events.at(-1)).toMatchObject({ event: "error", kind: "context_length" });
  expect(requests).toHaveLength(2);
  expect(results(requestAt(requests))[0]).toContain("[S1]");
  expect(events.some((e) => e.event === "turn_done")).toBe(false);
});

test("прочитанный диапазон не дублируется в одном ходе", async () => {
  writeFileSync(join(root, "demo.txt"), "RANGE-UNIQUE");
  const { turn, requests } = await chat([
    FakeProvider.call("read_file", { file_path: "demo.txt" }, "a"),
    FakeProvider.call("read_file", { file_path: "demo.txt" }, "b"),
    FakeProvider.text("Итог [S1]"),
  ]);
  const answer = await turn();
  expect(
    results(requestAt(requests))
      .join(" ")
      .match(/RANGE-UNIQUE/g),
  ).toHaveLength(1);
  expect(answer?.citations?.[0]?.marker).toBe("S1");
});

test("при сокращении [Section] внутри файла не сохраняет метку обрезанной строки", async () => {
  writeFileSync(
    join(root, "wide.log"),
    "[Section]\n" +
      `${"a".repeat(62)}\n`.repeat(139) +
      "CHECK-ORIGINAL\n" +
      `${"b".repeat(62)}\n`.repeat(139),
  );
  const { turn, requests } = await chat([
    FakeProvider.call("read_file", { file_path: "wide.log", limit: 300 }, "read"),
    [overflow()],
    FakeProvider.text("Вывод [S1]"),
  ]);
  const answer = await turn();
  expect(results(requestAt(requests, 1)).join(" ")).toContain("CHECK-ORIGINAL");
  expect(results(requestAt(requests)).join(" ")).not.toContain("CHECK-ORIGINAL");
  expect(answer?.citations).toBeUndefined();
});

test("бюджет вложений учитывает ask_user с инструкцией и сохраняет резерв ответа", async () => {
  const { agent, session, turn, requests } = await chat([FakeProvider.text("ok")], 5144);
  const prompt = "Проверь";
  const limit = attachmentBudget(agent, session, userMessage(prompt));
  expect(limit).toBeGreaterThan(0);
  await turn(prompt + "я".repeat(limit));
  const request = requestAt(requests);
  expect(request.tools.map((tool) => tool.name)).toContain("ask_user");
  expect(request.system).toContain("ask_user");
  expect(request.maxTokens).toBe(1024);
  // После заполнения вложения остаётся место на вызов и первую порцию read_attachment.
  expect(estimateTokens(request) + 1024 + 256).toBeLessThanOrEqual(5144);
});

test("побочный вопрос не расходует контекст на недоступный ask_user", async () => {
  const { agent, session, requests } = await chat([FakeProvider.text("ok")], 4096);
  expect(agent.request(session).system).toContain("ask_user");
  await agent.sideQuestion(session, "Уточни");
  const request = requestAt(requests);
  expect(request.tools).toEqual([]);
  expect(request.system).not.toContain("ask_user");
});

async function answerQuestion(question: string, answer: string) {
  const { agent, session, requests } = await chat(
    [
      FakeProvider.call("ask_user", { question }, "q"),
      FakeProvider.text("ok"),
      FakeProvider.text("next"),
    ],
    4096,
  );
  const events: TurnEvent[] = [];
  for await (const event of agent.run(session, { text: "Проверь" })) {
    events.push(event);
    if (event.event === "approval_needed") {
      for (const request of event.value.action_requests)
        session.decide(request.call_id, { type: "edit", args: { answers: [answer] } });
    }
  }
  return { agent, events, requests, session };
}

test.each([
  ["Ответ?", `${"а".repeat(1998)}СТОП${"б".repeat(1998)}`],
  ["я".repeat(800), "да!"],
])("ask_user — переполнение после уточнения останавливает ход до модели %#", async (q, a) => {
  const { events, requests, session } = await answerQuestion(q, a);
  expect(requests).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({
    event: "error",
    kind: "context_length",
    message: expect.stringContaining("Ответ не помещается"),
  });
  expect(session.records().at(-1)?.type).toBe("turn_error");
  expect(session.pendingApprovals()).toEqual([]);
});

test("ask_user — резерв можно уменьшить, сохранив весь ответ валидным JSON", async () => {
  const answer = `${"а".repeat(990)}СТОП${"б".repeat(990)}`;
  const { agent, session, requests, events } = await answerQuestion("Ответ?", answer);
  expect(events.at(-1)?.event).toBe("turn_done");
  const request = requestAt(requests, 1);
  expect(results(request)).toEqual([JSON.stringify({ answers: [answer] })]);
  expect(request.maxTokens).toBeGreaterThanOrEqual(256);
  expect(estimateTokens(request) + (request.maxTokens ?? 0)).toBeLessThanOrEqual(4096);
  const next = await Array.fromAsync(agent.run(session, { text: "Продолжай" }));
  expect(next.at(-1)?.event).toBe("turn_done");
  const continued = requestAt(requests, 2);
  expect(results(continued)).toEqual(results(request));
  expect(estimateTokens(continued) + (continued.maxTokens ?? 0)).toBeLessThanOrEqual(4096);
});

test("бюджет вложения без ввода исключает схему и инструкцию ask_user", async () => {
  const { agent, session, requests } = await chat([FakeProvider.text("ok")], 4096);
  const text = "Проверь";
  const input = { interactive: false };
  const limit = attachmentBudget(agent, session, userMessage(text), input);
  await Array.fromAsync(agent.run(session, { text, ...input }));
  const request = requestAt(requests);
  expect(request.tools.some((tool) => tool.name === "ask_user")).toBe(false);
  expect(request.system).not.toContain("ask_user");
  expect(limit).toBeGreaterThan(0);
  expect(limit).toBe((4096 - 1024 - 256 - estimateTokens(request)) * 4);
});

test.each([undefined, "0"])(
  "без ввода сервер передаёт маленькое вложение в освобождённом месте ask_user %#",
  async (flag) => {
    const provider = new FakeProvider([FakeProvider.text("ok"), FakeProvider.text("ok")]);
    const app = makeApp(
      {
        LUNA_AUTOMATIONS_V1: flag,
        HOME: tmp,
        XDG_CONFIG_HOME: tmp,
        XDG_STATE_HOME: tmp,
        LUNA_DB: join(tmp, "server.db"),
      },
      { wrap: () => provider },
    );
    const client = new LunaClient({
      baseUrl: "http://local.test",
      token: "t",
      fetch: async (url, init) => {
        const headers = new Headers(init.headers);
        headers.set("X-Luna-Interactive", "false");
        return app.request(url, { ...init, headers });
      },
    });
    try {
      const id = await client.createSession(root);
      const runtime = await app.state.runtimes.get(id, root);
      const { agent } = await runtime.bundle();
      const text = "Проверь";
      // Измеряем запрос без файла в отдельном чате с теми же серверными инструментами.
      const reference = await client.createSession(root);
      await Array.fromAsync(client.send(reference, text, { workdir: root }));
      const base = requestAt(provider.requests);
      expect(base.tools.some((t) => t.name === "ask_user")).toBe(false);
      expect(base.tools.some((t) => t.name === "inspect_automation")).toBe(flag !== "0");
      // 320 символов хватает на имя, идентификатор и фрагмент, но не на схему вопроса.
      const window = estimateTokens(base) + (base.maxTokens ?? 0) + 256 + 80;
      runtime.session.state.set(
        `context_window:${JSON.stringify([agent.provider.name, agent.model])}`,
        window,
      );
      const store = app.state.materials;
      const file = await store.upload(
        id,
        { requestId: crypto.randomUUID(), displayName: "a.txt", mediaType: "text/plain" },
        (async function* () {
          yield Buffer.from("demo-unique");
        })(),
      );
      store.finishExtraction(id, file.id, [{ locator: "text", text: "demo-unique" }]);
      const events = await Array.fromAsync(
        client.send(id, text, {
          workdir: root,
          clientMessageId: crypto.randomUUID(),
          materialIds: [file.id],
        }),
      );
      expect(events.at(-1)?.event).toBe("turn_done");
      const request = requestAt(provider.requests);
      expect(JSON.stringify(request.messages)).toContain("demo-unique");
      expect(estimateTokens(request) + (request.maxTokens ?? 0) + 256).toBeLessThanOrEqual(window);
    } finally {
      await client.close();
      await shutdown(app);
    }
  },
);

test("окно 5144 — крупное вложение и первая порция инструмента", async () => {
  writeFileSync(join(root, "wide.log"), "y".repeat(6000));
  const { turn, requests } = await chat(
    [FakeProvider.call("read_file", { file_path: "wide.log" }, "read"), FakeProvider.text("ok")],
    5144,
  );
  await turn("x".repeat(4620));
  for (const req of requests)
    expect(estimateTokens(req) + (req.maxTokens ?? 0)).toBeLessThanOrEqual(5144);
});

function fullPages() {
  return Array.from({ length: 12 }, (_, i) => {
    const file = `report-${i}.txt`;
    writeFileSync(
      join(root, file),
      Array.from({ length: 8 }, (_, j) => `D8-needle ${i}-${j} ${"я".repeat(222)} конец`).join(
        "\n",
      ),
    );
    return search(file, `r${i}`);
  });
}

test.each([4096, 8192])(
  "окно %i — выдача учитывает остаток с резервом ответа ещё до ошибки модели",
  async (size) => {
    const { turn, requests } = await chat([...fullPages(), FakeProvider.text("Итог")], size);
    await turn();
    expect(requests).toHaveLength(13);
    expect(results(requestAt(requests)).at(-1)).toContain("D8-needle");
    for (const request of requests)
      expect(estimateTokens(request) + (request.maxTokens ?? 0)).toBeLessThanOrEqual(size);
  },
);

test("D6.1 — после отказа на 88 832 токенах повтор меньше, ссылки только на дошедшие строки", async () => {
  const markers = Array.from({ length: 96 }, (_, i) => `[S${i + 1}]`).join(" и ");
  const { turn, requests } = await chat([...fullPages(), [overflow()], FakeProvider.text(markers)]);
  const answer = await turn();
  expect(requests).toHaveLength(14);
  const rejected = requestAt(requests, 12);
  const retry = requestAt(requests, 13);
  expect(estimateTokens(retry)).toBeLessThan(estimateTokens(rejected));
  const original = results(rejected).join("\n");
  const shortened = results(retry).join("\n");
  const lines = original.split("\n").filter((line) => line.startsWith("[S"));
  expect(lines).toHaveLength(96);
  const kept = lines
    .filter((line) => shortened.includes(line))
    .map((line) => line.slice(1, line.indexOf("]")));
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.length).toBeLessThan(96);
  expect(answer?.citations?.map((c) => c.marker)).toEqual(kept);
});

test("smokeSources — через сервер и локальную модель, затем история без модели", async () => {
  const env = {
    APPDATA: tmp,
    LOCALAPPDATA: tmp,
    USERPROFILE: tmp,
    LUNA_PERSONAL_DIR: join(tmp, "personal"),
    HOME: tmp,
    XDG_CONFIG_HOME: tmp,
    XDG_STATE_HOME: tmp,
    LUNA_DB: join(tmp, "smoke.db"),
  };
  const fake = await prepareSourceModel(join(tmp, "luna"));
  try {
    const app = createApp({
      env,
      token: "t",
      build: makeSessionBuild({ env }),
      trustCheck: makeTrustCheck(env),
    });
    const client = new LunaClient({
      baseUrl: "http://local.test",
      token: "t",
      fetch: async (url, init) => app.request(url, init),
    });
    try {
      await smokeSources(client, tmp, fake);
      expect(fake.calls()).toBe(2);
    } finally {
      await client.close();
      await shutdown(app);
    }
  } finally {
    await fake.close();
  }
}, 15000);

test("offlineNoFetch — ловушка фиксирует даже соединение без отправки HTTP", async () => {
  const env: Record<string, string> = {};
  const guard = await watchOutbound(env);
  try {
    expect(guard.attempts()).toBe(0);
    const proxy = new URL(env.HTTPS_PROXY ?? "");
    expect(proxy.hostname).toBe("127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(proxy.port), "127.0.0.1");
      socket.once("error", reject);
      socket.once("close", () => resolve());
    });
    expect(guard.attempts()).toBe(1);
  } finally {
    await guard.close();
  }
});

// Локальная модель запрашивает следующую порцию по полученному курсору.
class PagedProvider extends FakeProvider {
  firstHit?: number;
  override async *stream(request: ModelRequest) {
    this.requests.push(request);
    const last = request.messages.at(-1);
    const block = last?.content[0];
    const page = block?.type === "tool_result" ? resultText(block) : "";
    if (page.includes("D8-needle")) this.firstHit ??= performance.now();
    const cursor = page ? JSON.parse(page.split("\n", 1)[0] ?? "{}").cursor : undefined;
    const reply =
      !page || cursor
        ? FakeProvider.call(
            "search_documents",
            { query: "D8-needle", ...(cursor ? { cursor } : {}) },
            `p${this.requests.length}`,
          )
        : FakeProvider.text("Первый документ [S1] и журнал [S2]");
    yield* new FakeProvider([reply]).stream(request);
  }
}

test("boundedSearch — первый и повторный обход по курсору, один раз на файл", async () => {
  searchProject();
  const provider = new PagedProvider([]);
  const { turn, requests } = await chat(provider);
  const opened = spyOn(fs, "open");
  try {
    for (const phase of ["first", "repeat"]) {
      opened.mockClear();
      delete provider.firstHit;
      const cpu = process.cpuUsage();
      const start = performance.now();
      const answer = await turn();
      const total = performance.now() - start;
      const elapsed = process.cpuUsage(cpu);
      const files = opened.mock.calls
        .map(([file]) => String(file))
        .filter((file) => file.startsWith(root + sep));
      expect(files).toHaveLength(51);
      expect(new Set(files).size).toBe(51);
      expect(answer?.coverage).toMatchObject({ checked: 51, partial: false, skipped: 0 });
      expect(answer?.citations?.map((c) => c.displayName)).toEqual(["0.txt", "z.log"]);
      expect(provider.firstHit).toBeDefined();
      const output = results(requestAt(requests)).slice(-3);
      expect(output).toHaveLength(3);
      for (const part of output) expect(part.length).toBeLessThanOrEqual(4000);
      if (measure)
        console.log("D8", {
          phase,
          firstHitMs: Number(provider.firstHit) - start,
          answerMs: total,
          opens: files.length,
          toolChars: output.map((s) => [...s].length),
          estimatedInputTokens: estimateTokens(requestAt(requests)),
          cpuMs: (elapsed.user + elapsed.system) / 1000,
          rssBytes: process.memoryUsage().rss,
        });
    }
  } finally {
    opened.mockRestore();
  }
}, 15000);

test("отмена во время чтения десять раз освобождает очередь для новой сессии", async () => {
  const file = join(root, "active.log");
  writeFileSync(file, `${"ok\n".repeat(700000)}D8-needle`);
  const script = Array.from({ length: 11 }, (_, i) => search("active.log", `stop-${i}`));
  const { agent, turn, requests } = await chat([...script, FakeProvider.text("Готово [S1]")]);
  const open = fs.open;
  const samples: number[] = [];
  for (let i = 0; i < 10; i++) {
    const abort = new AbortController();
    const opened = spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === file) abort.abort();
      return handle;
    });
    try {
      const session = Session.create(log, agent.workspace.root);
      const events = await Array.fromAsync(agent.run(session, { text: "Ищи" }, abort.signal));
      expect(abort.signal.aborted).toBe(true);
      expect(events.at(-1)?.event).toBe("cancelled");
      samples.push(process.memoryUsage().rss);
    } finally {
      opened.mockRestore();
    }
  }
  if (measure) console.log("D8 cancel rssBytes", samples);
  expect((await turn())?.citations).toHaveLength(1);
  expect(requests).toHaveLength(12);
}, 15000);

test.each([null, 256])(
  "окно 4096 — read_attachment после заполнения первого окна, maxTokens=%s",
  async (maxTokens) => {
    const { agent, session } = await chat([], 4096, maxTokens);
    const pending = userMessage("Проверь");
    const limit = Math.min(8000, attachmentBudget(agent, session, pending));
    expect(limit).toBeGreaterThan(0);
    const base = agent.request(session);
    const id = crypto.randomUUID();
    const request = {
      ...base,
      messages: [
        userMessage(`Проверь${"я".repeat(limit)}`),
        FakeProvider.call("read_attachment", { id, offset: limit }, "next"),
        toolResultsMessage([
          {
            type: "tool_result",
            name: "read_attachment",
            call_id: "next",
            is_error: false,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  text: `[S2] ${"z".repeat(7995)}`,
                  nextOffset: limit + 7995,
                }),
              },
            ],
          },
        ]),
      ],
    };
    const fit = fitToolResults(request, 4096 - (maxTokens ?? 0));
    expect(estimateTokens(fit) + (fit.maxTokens ?? 0)).toBeLessThanOrEqual(4096);
    expect(results(fit)[0]).toContain("nextOffset");
    expect(results(fit)[0]).not.toContain("[S2]");
    expect(results(fit)[0]).toContain("z".repeat(256));
  },
);
