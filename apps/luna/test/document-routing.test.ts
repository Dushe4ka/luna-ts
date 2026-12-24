import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EventLog,
  FakeProvider,
  LocalSandbox,
  newToolState,
  Session,
  SourceLedger,
  toAbsPath,
} from "@luna/core";
import { type ProfileRecord, resultText } from "@luna/protocol";
import { type AgentBundle, buildAgent } from "../src/agent.ts";
import { defaultConfig } from "../src/config/config.ts";
import { builtins } from "../src/profiles/presets.ts";
import { cleanup, makeEnv } from "./support/server.ts";

let fixture: ReturnType<typeof makeEnv>;
let log: EventLog;
let root: string;
const bundles: AgentBundle[] = [];
beforeEach(() => {
  fixture = makeEnv("document-routing-");
  root = join(toAbsPath(fixture.tmp), "project");
  mkdirSync(root);
  log = new EventLog(join(fixture.tmp, "events.db"));
});
afterEach(async () => {
  for (const bundle of bundles.splice(0)) await bundle.close();
  log.close();
  cleanup(fixture.tmp);
});

async function setup(
  record?: ProfileRecord,
  materials = true,
  calls: Record<string, unknown>[] = [],
) {
  const config = { ...defaultConfig(root), offline: true };
  const provider = new FakeProvider([
    ...calls.map((args, i) => FakeProvider.call("search_documents", args, String(i))),
    FakeProvider.text("Готово"),
  ]);
  const bundle = await buildAgent(config, {
    provider,
    env: fixture.env,
    journal: null,
    accessLevel: () => "full",
    ...(materials ? { materials: { store: log.materialStore(), personalRoot: () => null } } : {}),
    ...(record
      ? {
          profile: {
            config,
            card: {
              record,
              available: [],
              missing: [],
              blocked: [],
              reviewId: "test",
              recipients: [],
            },
          },
        }
      : {}),
  });
  bundles.push(bundle);
  const agent = bundle.agent;
  const session = Session.create(log, agent.workspace.root);
  const request = agent.request(session);
  return { request, agent, session, provider };
}

test("full и ведущие с чтением получают встроенный путь для документов и отдельно для кода", async () => {
  for (const record of [undefined, ...builtins()]) {
    const { request } = await setup(record);
    const tool = request.tools.find((t) => t.name === "search_documents");
    expect(tool).toBeDefined();
    expect(request.tools.some((t) => t.name === "read_attachment")).toBe(true);
    expect(request.tools.some((t) => t.name === "execute")).toBe(
      record?.spec.capabilities.includes("shell") ?? true,
    );
    expect(tool?.description).toContain("PDF");
    expect(request.system).toContain("search_documents");
    expect(request.system).toContain("materialIds");
    expect(request.system).toContain("read_attachment");
    expect(request.system).toContain("read_file");
    expect(request.system).toContain("grep");
  }
});

test("full не добавляет чтение профилю без read, без хранилища нет обещаний поиска", async () => {
  const record = builtins().find((item) => item.ref.id === "developer");
  if (!record) throw Error();
  record.ref = { scope: "user", id: "shell-only" };
  record.spec.capabilities = ["shell"];
  for (const { request } of [await setup(record), await setup(undefined, false)]) {
    expect(request.tools.some((t) => t.name === "execute")).toBe(true);
    for (const name of ["search_documents", "read_attachment"]) {
      expect(request.tools.some((t) => t.name === name)).toBe(false);
      expect(request.system).not.toContain(name);
    }
  }
});

async function search(...calls: Record<string, unknown>[]) {
  const { agent, session, provider } = await setup(undefined, true, calls);
  const events = await Array.fromAsync(agent.run(session, { text: "Проверь документы" }));
  expect(events.at(-1)?.event).toBe("turn_done");
  const results = provider.requests
    .at(-1)
    ?.messages.flatMap((message) =>
      message.content.flatMap((block) => (block.type === "tool_result" ? [resultText(block)] : [])),
    );
  expect(results).toHaveLength(calls.length);
  return results ?? [];
}

test("по точному пути можно читать PDF без поисковой фразы и найти номер в LOG и CSV", async () => {
  const path = "Условия.pdf";
  writeFileSync(
    join(root, path),
    readFileSync(join(import.meta.dir, "fixtures/materials/known.pdf")),
  );
  writeFileSync(join(root, "Оплата.log"), "order=142 timeout");
  writeFileSync(join(root, "Продажи.csv"), "id,total\n142,990");
  const [pdf, matches] = await search({ path }, { query: "142" });
  expect(pdf).toContain("LUNA_D2_OFFLINE");
  expect(pdf).toContain('"page":1');
  expect(pdf).toContain("[S1]");
  expect(matches).toContain("Оплата.log");
  expect(matches).toContain("Продажи.csv");
});

test("чтение без фразы не обходит каталоги, не открывает код и не выходит за границы в full", async () => {
  mkdirSync(join(root, "folder.pdf"));
  for (const path of ["folder.pdf/inside.csv", "index.ts", "../outside.csv", ".hidden.csv"])
    writeFileSync(join(root, path), "secret-value");
  const results = await search(
    {},
    { path: "." },
    { path: "folder.pdf" },
    { path: "index.ts" },
    { path: "../outside.csv" },
    { path: ".hidden.csv" },
  );
  for (const text of results) expect(text).not.toContain("secret-value");
});

async function reader() {
  const { agent, session } = await setup();
  const tool = agent.tool("search_documents");
  if (!tool) throw Error();
  const ctx = {
    workspace: agent.workspace,
    sessionId: session.id,
    session,
    turnId: "turn",
    callId: "call",
    state: newToolState(),
    signal: new AbortController().signal,
    sandbox: new LocalSandbox(),
    emit: () => {},
    sources: new SourceLedger(),
  };
  const invoke = async (args: Record<string, unknown>) => {
    const result = await tool.invoke(ctx, args);
    const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    expect(text.length).toBeLessThanOrEqual(4000);
    return text;
  };
  return { invoke, session, sources: ctx.sources };
}

test("порции чтения сохраняют остаток ячейки, Unicode и адрес", async () => {
  const { invoke, sources } = await reader();
  const path = "long.csv";
  writeFileSync(join(root, path), `text,value\n${"a".repeat(255)}🌙finish,42\n1,2\n3,4\n5,6`);
  const first = await invoke({ path });
  expect(first).toContain("🌙finish");
  expect(first).not.toContain("�");
  const cursor = sources.coverage?.cursor;
  expect(cursor).toBeTruthy();
  const last = await invoke({ cursor });
  expect(last).not.toContain("🌙finish");
  expect(last).toContain('"row":5');
  expect(sources.coverage).toMatchObject({ checked: 1, partial: false });
});

test("выдача различает одноимённые вложение и проектный файл", async () => {
  const { invoke, session } = await reader();
  const store = log.materialStore();
  const path = "a.txt";
  writeFileSync(join(root, path), "order project");
  const item = await store.upload(
    session.id,
    { displayName: path, mediaType: "text/plain", requestId: crypto.randomUUID() },
    (async function* () {
      yield Buffer.from("order attached");
    })(),
  );
  store.finishExtraction(session.id, item.id, [{ locator: "text", text: "order attached" }]);
  store.reserveSubmission(session.id, "key", "test", [item.id], "submit");
  store.acceptSubmission(session.id, "key", "submit");
  const result = await invoke({ query: "order", path, materialIds: [item.id] });
  const [, attachment, project] = result.split("\n");
  expect(attachment).toContain(item.id);
  expect(attachment).toContain("order attached");
  expect(project).not.toContain(item.id);
  expect(project).toContain("order project");
});
