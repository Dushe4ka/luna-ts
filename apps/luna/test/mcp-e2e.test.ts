/**
 * Сквозной сценарий фазы 6a: настоящий сервер в процессе + HTTP-клиент (`FakeProvider`,
 * временные HOME / XDG, stdio-фикстура MCP, без сети). Серверы из проектного `.luna/mcp.json`
 * доступны агенту; мутирующий инструмент просит подтверждения, `readOnlyHint` — нет;
 * `manage_mcp add` подключает сервер на лету (инструмент работает на следующем шаге того же
 * хода, без `/reload`), `remove` отключает его и закрывает процесс.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FakeProvider, processAlive, runArgv, toAbsPath } from "@luna/core";
import { strToU8, zipSync } from "fflate";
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
  // мутирующий MCP-инструмент спрашивает по умолчанию (в Python — нет; решение 2026-12-06)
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

  // ход 1: echo_echo (мутирующий) — с подтверждением, readOnlyHint — без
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
  // инструмент, подключённый на ходу, тоже спрашивает
  expect(asked(second.events)).toEqual(["manage_mcp", "extra_echo", "manage_mcp"]);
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

function writeMedium(command: string) {
  const medium = join(tmp, "носитель");
  mkdirSync(medium);
  const json = (data: unknown) => strToU8(JSON.stringify(data));
  writeFileSync(
    join(medium, "echo.zip"),
    zipSync({
      "plugin.json": json({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "offline-echo",
        version: "1.0.0",
      }),
      "mcp.json": json({
        mcpServers: { local: { type: "stdio", command, args: ["--no-install", "./echo.ts"] } },
      }),
      "echo.ts": readFileSync(SERVER),
      "mcp-tools.ts": readFileSync(join(dirname(SERVER), "mcp-tools.ts")),
    }),
  );
  return medium;
}

async function offlineTurn(phase: "cold" | "restart" | "missing") {
  const script = join(import.meta.dir, "fixtures", "offline-mcp.ts");
  const result = await runArgv([BUN, "--no-install", script, phase], {
    cwd: toAbsPath(project),
    timeoutMs: 25_000,
    env: {
      ...env,
      PATH: dirname(BUN),
      LUNA_PLUGIN_MODE: "local",
      LUNA_PLUGIN_POLICY_FILE: join(tmp, "policy.json"),
    },
  });
  expect(result.exitCode, result.output).toBe(0);
  const report = JSON.parse(result.output);
  expect(report.externalAttempts).toEqual([]);
  expect(report.done).toBe(true);
  expect(report.launches, result.output).toBe(phase === "missing" ? 0 : 1);
  return report;
}

test("local: stdio из ZIP отвечает после холодной установки и перезапуска без носителя", async () => {
  const medium = writeMedium(basename(BUN));
  const first = await offlineTurn("cold");
  expect(first.echo).toBe("cold");
  rmSync(medium, { recursive: true });
  const second = await offlineTurn("restart");
  expect(second.echo).toBe("restart");
  expect(second.session).toBe(first.session);
}, 60_000);

test("local: если нет исполнителя ZIP, диагностика до хода и чат без MCP", async () => {
  writeMedium("luna-missing-launcher");
  const report = await offlineTurn("missing");
  expect(report.issue).toMatch(/не найдена программа MCP/i);
  expect(report.echo).toBeNull();
}, 30_000);
