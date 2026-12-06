/**
 * Общая обвязка тестов субагентов (задача 5 фазы 6b): временные HOME/XDG/LUNA_DB и git без
 * конфига пользователя, проект-git в каталоге с пробелом и кириллицей, журнал событий, каталог
 * состояния, родительский агент с `task`. Только `FakeProvider`, без сети.
 */
import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  Agent,
  type Approver,
  type BackgroundTasks,
  BUILTIN_SUBAGENTS,
  builtinTools,
  type CatalogEntries,
  EventLog,
  FakeProvider,
  type ModelRequest,
  type ModelRoles,
  Policy,
  type Provider,
  runArgv,
  type ScriptItem,
  type Session,
  SubagentRunner,
  type SubagentRunnerOptions,
  type SubagentSpec,
  type Tool,
  taskCancelTool,
  taskStatusTool,
  taskTool,
  toAbsPath,
  Workspace,
} from "@luna/core";
import { type Message, messageText, resultText, type ToolResultBlock } from "@luna/protocol";

export const HAS_GIT = Bun.which("git") !== null;

/** Окружение и каталоги одного теста. */
export interface Fixture {
  base: string;
  root: AbsPath;
  ws: Workspace;
  log: EventLog;
  stateDir: string;
}

/**
 * Регистрирует хуки: временный HOME/XDG/LUNA_DB на файл, проект на тест. `git: false` — проект
 * без git.
 */
export function useFixture(opts: { git?: boolean } = {}): Fixture {
  const fx = {} as Fixture;
  const saved: Record<string, string | undefined> = {};
  let home = "";
  beforeAll(() => {
    home = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-sub-home-")));
    writeFileSync(join(home, "gitconfig"), "");
    const env: Record<string, string> = {
      HOME: home,
      USERPROFILE: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_STATE_HOME: join(home, "state"),
      LUNA_DB: join(home, "luna.db"),
    };
    for (const [k, v] of Object.entries(env)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  beforeEach(async () => {
    fx.base = realpathSync.native(mkdtempSync(join(tmpdir(), "luna-sub-")));
    const root = join(fx.base, "проект с пробелом");
    mkdirSync(root);
    writeFileSync(join(root, "README.md"), "hi\n");
    if (opts.git !== false && HAS_GIT) {
      await mustGit(root, ["init", "-q"]);
      await mustGit(root, ["add", "README.md"]);
      await mustGit(root, ["commit", "-qm", "init"]);
    }
    fx.root = toAbsPath(root);
    fx.ws = new Workspace(fx.root);
    fx.log = new EventLog(join(fx.base, "db", "s.db"));
    fx.stateDir = join(fx.base, "state");
  });
  afterEach(() => {
    fx.log.close();
    rmSync(fx.base, { recursive: true, force: true, maxRetries: 5 });
  });
  return fx;
}

/** git самого теста над его временным каталогом. */
export async function testGit(cwd: string, args: string[]) {
  return runArgv(
    ["git", "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgSign=false", ...args],
    { cwd: cwd as AbsPath, timeoutMs: 60_000, env: { ...process.env }, stderr: "separate" },
  );
}

export async function mustGit(cwd: string, args: string[]): Promise<string> {
  const r = await testGit(cwd, args);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.output}${r.stderrText}`);
  return r.output;
}

/** Провайдер ребёнка: сценарий выбирается по метке в тексте задачи (Python `Routing`). */
export class Routing implements Provider {
  readonly name = "fake";
  readonly routes: Record<string, FakeProvider>;

  constructor(routes: Record<string, ScriptItem[]>) {
    this.routes = Object.fromEntries(
      Object.entries(routes).map(([k, v]) => [k, new FakeProvider(v)]),
    );
  }

  async *stream(request: ModelRequest) {
    const task = messageText(request.messages[0] as Message);
    const key = Object.keys(this.routes).find((k) => task.includes(k));
    if (key === undefined) throw new Error(`no route for ${task}`);
    yield* (this.routes[key] as FakeProvider).stream(request);
  }
}

export interface ParentOptions {
  specs?: Record<string, SubagentSpec>;
  tools?: Tool[];
  yolo?: boolean;
  approver?: Approver;
  maxParallel?: number;
  maxCost?: number;
  modelOverrides?: CatalogEntries;
  roles?: ModelRoles;
  background?: BackgroundTasks;
  /** Провайдер родителя вместо `FakeProvider(script)`. */
  provider?: Provider;
  /** Без `modelFor`: ребёнок берёт провайдера родителя. */
  childFromParent?: boolean;
  runner?: Partial<SubagentRunnerOptions>;
  /** Опции `taskTool` (короткая отсрочка отмены в тестах). */
  taskOpts?: { cancelGraceMs?: number };
}

/** Python `parent_agent`: родитель с встроенными инструментами, `task` и раннером. */
export function makeParent(
  fx: Fixture,
  script: ScriptItem[],
  child: Provider,
  opts: ParentOptions = {},
): { agent: Agent; runner: SubagentRunner; provider: Provider } {
  const runner = new SubagentRunner({
    specs: () => opts.specs ?? BUILTIN_SUBAGENTS,
    maxParallel: opts.maxParallel ?? 4,
    ...(opts.childFromParent
      ? {}
      : { modelFor: () => ({ provider: child, model: "child-model" }) }),
    stateDir: fx.stateDir,
    ...opts.runner,
  });
  const provider = opts.provider ?? new FakeProvider(script);
  const agent = new Agent({
    provider,
    model: "parent-model",
    system: "sys",
    workspace: fx.ws,
    tools: [
      ...(opts.tools ?? builtinTools()),
      taskTool(runner, opts.taskOpts),
      ...(opts.background ? [taskStatusTool(), taskCancelTool()] : []),
    ],
    policy: new Policy({ workspace: fx.ws, yolo: opts.yolo ?? true }),
    ...(opts.approver ? { approver: opts.approver } : {}),
    ...(opts.maxCost !== undefined ? { maxCost: opts.maxCost } : {}),
    ...(opts.modelOverrides ? { modelOverrides: opts.modelOverrides } : {}),
    ...(opts.roles ? { roles: opts.roles } : {}),
    ...(opts.background ? { background: opts.background } : {}),
  });
  return { agent, runner, provider };
}

/** Результаты инструментов сообщения `index` сессии. */
export function results(
  session: Session,
  index = 2,
): Array<{ text: string; isError: boolean; callId: string }> {
  const message = session.messages()[index] as Message;
  return message.content
    .filter((b): b is ToolResultBlock => b.type === "tool_result")
    .map((r) => ({ text: resultText(r), isError: r.is_error, callId: r.call_id }));
}

/** Все события хода. */
export async function drain<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

/** Каталоги worktree, оставшиеся в проекте. */
export function worktreeDirs(root: string): string[] {
  const holder = join(root, ".luna", "worktrees");
  if (!existsSync(holder)) return [];
  return readdirSync(holder, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
