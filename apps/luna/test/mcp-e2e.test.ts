/**
 * Сквозной сценарий фазы 6a: настоящий сервер в процессе + HTTP-клиент (`FakeProvider`,
 * временные HOME / XDG, stdio-фикстура MCP, без сети). Серверы из проектного `.luna/mcp.json`
 * доступны агенту; мутирующий инструмент просит подтверждения, `readOnlyHint` — нет;
 * `manage_mcp add` подключает сервер на лету (инструмент работает на следующем шаге того же
 * хода, без `/reload`), `remove` отключает его и закрывает процесс.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeProvider, processAlive } from "@luna/core";
import {
  cleanup,
  type Env,
  makeApp,
  makeEnv,
  type Served,
  send,
  serve,
  until,
} from "./support/server.ts";

const BUN = process.execPath;
const SERVER = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "packages",
  "core",
  "test",
  "fixtures",
  "mcp-echo-server.ts",
);

let tmp: string;
let env: Env;
let project: string;
let served: Served | null = null;
const pids: number[] = [];

beforeEach(() => {
  ({ tmp, env } = makeEnv("mcp-e2e-"));
  tmp = realpathSync.native(tmp);
  // запуск bun на Windows: безопасный список переменных stdio-сервера
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
  project = join(tmp, "проект");
  mkdirSync(join(project, ".luna"), { recursive: true });
});
afterEach(async () => {
  try {
    await served?.close();
  } finally {
    served = null;
    for (const pid of pids.splice(0)) {
      await until(() => !processAlive(pid)).catch(() => {});
      expect(processAlive(pid)).toBe(false);
    }
    cleanup(tmp);
  }
});

const pidOf = (tag: string): number => {
  const pid = Number(readFileSync(join(tmp, `${tag}.pid`), "utf8"));
  pids.push(pid);
  return pid;
};

const createSession = async (s: Served): Promise<string> => {
  const resp = await s.fetch("/sessions", { method: "POST", json: { workdir: project } });
  return ((await resp.json()) as { id: string }).id;
};

const asked = (events: Record<string, unknown>[]): string[] =>
  events
    .filter((e) => e.event === "approval_needed")
    .flatMap((e) =>
      (e.value as { action_requests: Array<{ name: string }> }).action_requests.map((r) => r.name),
    );

const results = (events: Record<string, unknown>[]) =>
  events
    .filter((e) => e.event === "tool_finished")
    .map((e) => ({ name: e.name as string, ok: e.ok as boolean }));

test("project MCP tools go through approvals; manage_mcp add/remove is live in one turn", async () => {
  writeFileSync(
    join(project, ".luna", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        echo: { command: BUN, args: [SERVER], env: { MCP_PID_FILE: join(tmp, "echo.pid") } },
      },
    }),
  );
  // Python-паритет: мутирующий MCP-инструмент сам подтверждения не требует (спрашивают
  // правила `ask` и `EXTENSION_APPROVALS`); для echo_echo правило `ask` задаёт проект.
  writeFileSync(join(project, ".luna", "permissions.toml"), '[permissions]\nask = ["echo_echo"]\n');
  const app = makeApp(env, {
    default: [
      FakeProvider.call("echo_echo", { text: "привет" }, "c1"),
      FakeProvider.call("echo_readonly_echo", { text: "читаю" }, "c2"),
      FakeProvider.text("первый ход готов"),
      // второй ход: новый сервер добавляется и используется в том же ходе
      FakeProvider.call(
        "manage_mcp",
        {
          action: "add",
          name: "extra",
          command: BUN,
          command_args: [SERVER, `--pid-file=${join(tmp, "extra.pid")}`],
        },
        "c3",
      ),
      FakeProvider.call("extra_echo", { text: "сразу" }, "c4"),
      FakeProvider.call("manage_mcp", { action: "remove", name: "extra" }, "c5"),
      FakeProvider.call("extra_echo", { text: "уже нет" }, "c6"),
      FakeProvider.text("второй ход готов"),
    ],
  });
  served = serve(app);
  const s = served;
  const sid = await createSession(s);
  const approve = { type: "approve" };

  // ход 1: echo_echo (правило ask) — с подтверждением, readOnlyHint — без
  const first = await send(s, sid, project, "go", { decide: approve });
  expect(first.events.at(-1)?.event).toBe("turn_done");
  expect(asked(first.events)).toEqual(["echo_echo"]);
  expect(results(first.events)).toEqual([
    { name: "echo_echo", ok: true },
    { name: "echo_readonly_echo", ok: true },
  ]);
  expect(JSON.stringify(first.events)).toContain("привет");
  const echoPid = pidOf("echo");

  // ход 2: manage_mcp add → инструмент нового сервера работает на следующем шаге без /reload
  const second = await send(s, sid, project, "add", { decide: approve });
  expect(second.events.at(-1)?.event).toBe("turn_done");
  expect(asked(second.events)).toEqual(["manage_mcp", "manage_mcp"]);
  expect(second.events.some((e) => e.event === "reload_requested")).toBe(false);
  const done = results(second.events);
  expect(done.slice(0, 3)).toEqual([
    { name: "manage_mcp", ok: true },
    { name: "extra_echo", ok: true },
    { name: "manage_mcp", ok: true },
  ]);
  expect(JSON.stringify(second.events)).toContain("сразу");
  // после remove инструмента нет: вызов не проходит
  expect(done[3]?.name).toBe("extra_echo");
  expect(done[3]?.ok).toBe(false);
  const extraPid = pidOf("extra");
  await until(() => !processAlive(extraPid));
  // проектный сервер жив до закрытия сервера
  expect(processAlive(echoPid)).toBe(true);

  // запись в пользовательский mcp.json: сервер удалён
  const userFile = join(env.XDG_CONFIG_HOME as string, "luna", "mcp.json");
  expect(JSON.parse(readFileSync(userFile, "utf8")).mcpServers).toEqual({});
}, 60_000);
