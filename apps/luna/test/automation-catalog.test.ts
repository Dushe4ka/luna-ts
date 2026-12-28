import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventLog,
  LocalSandbox,
  McpManager,
  newToolState,
  ok,
  Session,
  type Tool,
  toAbsPath,
  Workspace,
} from "@luna/core";
import {
  type ActionSource,
  catalog,
  forgetMethods,
  rememberMethods,
} from "../src/server/automation/catalog.ts";
import { callBound } from "../src/server/automation/tools.ts";

function fixture() {
  const cwd = toAbsPath(mkdtempSync(join(tmpdir(), "bound-")));
  const log = new EventLog(":memory:");
  const session = Session.create(log, cwd);
  const context = {
    session,
    sessionId: session.id,
    workspace: new Workspace(cwd),
    callId: "c",
    signal: new AbortController().signal,
    sandbox: new LocalSandbox(),
    state: newToolState(),
    emit: () => {},
  };
  const source: ActionSource = {
    id: "pkg1",
    kind: "plugin",
    name: "echo",
    revision: "r",
    profile: "p",
    sessionId: session.id,
  };
  return {
    cwd,
    context,
    source,
    close() {
      log.close();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}
test("поиск без подключения, разные пакеты, отзыв и смена параметров", async () => {
  const { context, source, close } = fixture();
  let starts = 0,
    calls = 0;
  const other = { ...source, id: "pkg2" };
  const tool: Tool = {
    name: "echo",
    description: "echo",
    mutating: true,
    spec: { name: "echo", description: "echo", parameters: {} },
    describe: () => "echo.echo",
    async invoke() {
      calls++;
      return ok("ok");
    },
  };
  const ctx = {
    context,
    current: () => source,
    connect: async () => {
      starts++;
      return [tool];
    },
    authorize: () => true,
    consumeApproval: () => true,
  };
  try {
    const access = { sources: [source, other] };
    expect(catalog(access)[0]?.unavailable).toContain("Получить");
    for (const s of access.sources) rememberMethods(s, [tool]);
    const cards = catalog(access);
    const binding = cards[0]?.binding;
    if (!binding) throw Error();
    const startsOnSearch = starts;
    tool.spec.parameters = { type: "object" };
    expect((await callBound(binding, {}, ctx)).status).toBe("attention");
    expect([new Set(cards.map((c) => c.type)).size, startsOnSearch, calls]).toEqual([2, 0, 0]);
    tool.spec.parameters = {};
    expect((await callBound(binding, {}, { ...ctx, authorize: () => false })).status).toBe(
      "attention",
    );
    expect((await callBound(binding, {}, { ...ctx, consumeApproval: () => false })).status).toBe(
      "approval",
    );
    expect(
      (await callBound(binding, {}, { ...ctx, current: () => ({ ...source, profile: "new" }) }))
        .status,
    ).toBe("attention");
    forgetMethods(source);
    rememberMethods(source, [tool]);
    expect((await callBound(binding, {}, ctx)).status).toBe("attention");
    expect(calls).toBe(0);
  } finally {
    close();
  }
});
test("stdio echo даёт форму и непрозрачный JSON, повтор требует нового решения", async () => {
  const { context, source, cwd, close } = fixture();
  const m = new McpManager(
    {
      echo: {
        command: process.execPath,
        args: [join(import.meta.dir, "../../../packages/core/test/fixtures/mcp-echo-server.ts")],
      },
    },
    { cwd, env: { HOME: cwd, XDG_CONFIG_HOME: cwd } },
  );
  try {
    const tools = await m.start();
    rememberMethods(source, tools);
    const cards = catalog({ sources: [source] });
    expect(cards.find((c) => c.binding?.name === "echo_echo")?.parameters).toMatchObject({
      required: ["text"],
    });
    const binding = cards.find((c) => c.binding?.name === "echo_structured")?.binding;
    if (!binding) throw Error();
    const ctx = {
      context,
      current: () => source,
      connect: async () => tools,
      authorize: () => true,
      consumeApproval: (digest: string, revision: string) => !!digest && revision === "new",
    };
    expect(await callBound(binding, {}, ctx)).toEqual({
      status: "succeeded",
      value: { answer: 42, word: "мир" },
    });
    expect((await callBound(binding, {}, ctx)).status).toBe("approval");
  } finally {
    await m.close();
    close();
  }
});

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { AutomationCard } from "@luna/protocol";
import { shutdown } from "../src/server/app.ts";
import { dynamicCards } from "../src/server/automation/catalog.ts";
import { cleanup, makeApp, makeEnv } from "./support/server.ts";

test("карточки сессии не стартуют MCP и не раскрывают конфигурацию", async () => {
  const { tmp, env } = makeEnv();
  const app = makeApp(env);
  try {
    const session = Session.create(app.state.log, toAbsPath(tmp));
    mkdirSync(join(tmp, ".luna"), { recursive: true });
    const pid = join(tmp, "marker");
    writeFileSync(
      join(tmp, ".luna", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          echo: {
            command: process.execPath,
            args: [
              join(import.meta.dir, "../../../packages/core/test/fixtures/mcp-echo-server.ts"),
              `--pid-file=${pid}`,
            ],
          },
        },
      }),
    );
    const cards = dynamicCards(app.state, session.id).map((c) => AutomationCard.parse(c));
    expect(cards.some((c) => c.title === "echo")).toBeTrue();
    expect(JSON.stringify(cards)).not.toContain(tmp);
    expect(existsSync(pid)).toBeFalse();
    expect(dynamicCards(app.state, "missing")).toEqual([]);
  } finally {
    await shutdown(app);
    cleanup(tmp);
  }
});
