/**
 * LSP-навигация в агенте Luna (фаза 6c): язык из `[agent] language` или по маркерам, сервер —
 * через подменённый поиск (настоящие серверы из `PATH` не ищутся), пул — свой на тест.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approveAll,
  EventLog,
  FakeProvider,
  LSP_TOOL_NAMES,
  LspPool,
  Session,
  toAbsPath,
} from "@luna/core";
import type { TurnEvent } from "@luna/protocol";
import { type AgentBundle, type BuildAgentOptions, buildAgent } from "../src/agent.ts";
import { type LunaConfig, loadConfig } from "../src/config/config.ts";

const FIXTURE = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "packages",
  "core",
  "test",
  "fixtures",
  "fake-lsp.ts",
);

let tmp: string;
let cfgHome: string;
let env: Record<string, string | undefined>;
let log: EventLog;
let pool: LspPool;
const bundles: AgentBundle[] = [];

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "агент-lsp-")));
  cfgHome = realpathSync.native(mkdtempSync(join(tmpdir(), "агент-lsp-cfg-")));
  env = {
    XDG_CONFIG_HOME: join(cfgHome, ".config"),
    XDG_STATE_HOME: join(cfgHome, ".state"),
    HOME: cfgHome,
    LUNA_DB: join(cfgHome, "luna.db"),
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
  };
  log = new EventLog(":memory:");
  pool = new LspPool();
});
afterEach(async () => {
  for (const b of bundles.splice(0)) await b.close().catch(() => {});
  await pool.closeAll();
  log.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  rmSync(cfgHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Поиск сервера, записывающий запрошенные языки. */
function finder(result: string[] | null) {
  const asked: string[] = [];
  const find = (language: string) => {
    asked.push(language);
    return result;
  };
  return { asked, find };
}

const fixture = () => finder([process.execPath, FIXTURE]);

async function build(
  over: Partial<LunaConfig>,
  opts: Partial<BuildAgentOptions>,
  provider: FakeProvider = new FakeProvider([]),
): Promise<AgentBundle> {
  const config = { ...loadConfig({ env, cwd: tmp }), workdir: tmp, ...over };
  const bundle = await buildAgent(config, {
    provider,
    env,
    approver: approveAll,
    lspPool: pool,
    ...opts,
  });
  bundles.push(bundle);
  return bundle;
}

describe("buildAgent: LSP-навигация", () => {
  test("маркер языка и найденный сервер — четыре read-only инструмента", async () => {
    writeFileSync(join(tmp, "tsconfig.json"), "{}");
    const { asked, find } = fixture();
    const bundle = await build({}, { lspFind: find });
    expect(asked).toEqual(["typescript"]);
    expect(bundle.agent.tool("goto_definition")).toBeDefined();
    for (const name of LSP_TOOL_NAMES) {
      expect(bundle.agent.tool(name)?.mutating).toBe(false);
    }
  });

  test("сервер не найден — инструментов нет", async () => {
    writeFileSync(join(tmp, "tsconfig.json"), "{}");
    const { asked, find } = finder(null);
    const bundle = await build({}, { lspFind: find });
    expect(asked).toEqual(["typescript"]);
    for (const name of LSP_TOOL_NAMES) expect(bundle.agent.tool(name)).toBeUndefined();
  });

  test("ни маркеров, ни [agent] language — поиск не вызывается", async () => {
    const { asked, find } = fixture();
    const bundle = await build({ language: "" }, { lspFind: find });
    expect(asked).toEqual([]);
    for (const name of LSP_TOOL_NAMES) expect(bundle.agent.tool(name)).toBeUndefined();
  });

  test("[agent] language важнее маркеров", async () => {
    writeFileSync(join(tmp, "tsconfig.json"), "{}");
    const { asked, find } = finder(null);
    await build({ language: "go" }, { lspFind: find });
    expect(asked).toEqual(["go"]);
  });

  test("неизвестный язык (в т.ч. имя из прототипа) — инструментов нет, сборка не падает", async () => {
    for (const language of ["ruby", "constructor", "__proto__"]) {
      const bundle = await build({ language }, {});
      expect(bundle.agent.tool("goto_definition")).toBeUndefined();
    }
  });

  test("ход модели с goto_definition проходит через языковой сервер", async () => {
    writeFileSync(join(tmp, "tsconfig.json"), "{}");
    writeFileSync(join(tmp, "a.ts"), "function foo() {\n}\nfoo();\n");
    const fake = new FakeProvider([
      FakeProvider.call("goto_definition", { file: "a.ts", line: 3, symbol: "foo" }),
      FakeProvider.text("done"),
    ]);
    const bundle = await build({}, { lspFind: fixture().find }, fake);
    const session = Session.open(log, log.create(toAbsPath(tmp)));
    const events: TurnEvent[] = [];
    for await (const e of bundle.agent.run(session, { text: "go" })) events.push(e);
    const finished = events.filter((e) => e.event === "tool_finished");
    expect(finished.map((e) => (e.event === "tool_finished" ? e.ok : null))).toEqual([true]);
    const results = JSON.stringify(fake.requests[1]?.messages.at(-1));
    expect(results).toContain("a.ts:1");
    // пул общий на процесс: бандл его не закрывает
    await bundles.splice(0)[0]?.close();
    expect(pool.size).toBe(1);
  });
});
