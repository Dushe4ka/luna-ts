/**
 * Slash-команды по HTTP: одна точка входа, как `/session/:id/command` у opencode (порт
 * `PY/luna/server/commands.py`: `_ServerEnv`, `_env_for`, `post_command`, `get_commands`).
 *
 * Каждая команда — обработчик общего реестра (`../commands`), выполняемый над
 * {@link ServerEnv}.
 */
import type { AccessLevel, Agent, AgentManager, Session } from "@luna/core";
import { ACCESS_LEVELS, parseAccess, strip } from "@luna/core";
import type { Hono } from "hono";
import type { AgentBundle } from "../agent.ts";
import {
  type AccessScope,
  type CommandEnv,
  commandKind,
  dispatch,
  HISTORY_COMMANDS,
  listCommands,
  loadUserCommands,
  needsAgent,
  toJson,
  type UserCommand,
} from "../commands/index.ts";
import {
  type LunaConfig,
  projectAccessOf,
  setConfigValues,
  setProjectAccess,
} from "../config/config.ts";
import type { ServerState } from "./app.ts";
import { runtimeFor, type SessionRuntime } from "./runtime.ts";
import { jsonObject } from "./sessions.ts";
import { trustError } from "./trust.ts";

/** {@link CommandEnv} поверх {@link SessionRuntime} (Python `_ServerEnv`). */
export class ServerEnv implements CommandEnv {
  readonly canRebuild = true;
  readonly workdir: string;
  readonly userCommands: ReadonlyMap<string, UserCommand>;
  readonly manager: AgentManager | null;
  readonly signal?: AbortSignal;
  bundle: AgentBundle | null;
  private readonly rt: SessionRuntime;
  private cached: LunaConfig | null = null;

  constructor(
    runtime: SessionRuntime,
    manager: AgentManager | null,
    bundle: AgentBundle | null,
    userCommands: ReadonlyMap<string, UserCommand>,
    signal?: AbortSignal,
  ) {
    this.rt = runtime;
    this.manager = manager;
    this.bundle = bundle;
    this.workdir = runtime.workdir;
    this.userCommands = userCommands;
    if (signal !== undefined) this.signal = signal;
  }

  get env() {
    return this.rt.env;
  }

  get session() {
    return this.rt.session;
  }

  get state() {
    return this.rt.state;
  }

  get pinned() {
    return this.rt.state.pinned;
  }

  config(): LunaConfig {
    this.cached ??= this.rt.config();
    return this.cached;
  }

  agent(): Agent {
    if (this.bundle === null) {
      throw new Error("the agent could not be built; fix the config and /reload");
    }
    return this.bundle.agent;
  }

  getPlan(): boolean | null {
    return this.rt.state.plan;
  }

  setPlan(on: boolean): void {
    this.rt.setPlan(on);
  }

  getAccess(): AccessLevel | null {
    return this.rt.access();
  }

  setAccess(level: AccessLevel, scope: AccessScope): void {
    // сначала конфиг: ошибка записи не меняет и уровень сессии
    if (scope === "project") {
      // для папки пользовательский конфиг хранит только `full`; другие уровни папки задаёт
      // её `.luna.toml`, поэтому запись `full` для папки здесь снимается
      setProjectAccess(this.workdir, level === "full" ? "full" : null, this.rt.env);
    } else if (scope === "always") {
      setConfigValues({ "agent.access": level }, this.rt.env);
    }
    this.rt.setAccess(level);
    this.cached = null;
  }

  folderAccess(): { level: AccessLevel; source: "project" | "config" } | null {
    const level = this.rt.configAccess();
    if (level === null) return null;
    let entry: AccessLevel | null = null;
    try {
      entry = projectAccessOf(this.workdir, this.rt.env);
    } catch {
      entry = null;
    }
    return { level, source: entry !== null && entry === level ? "project" : "config" };
  }

  liveTasks(): boolean {
    return this.rt.hasLiveTasks;
  }

  fork(): Promise<Session> {
    return this.rt.fork();
  }

  private async afterRebuild(): Promise<void> {
    this.cached = null;
    this.bundle = await this.rt.bundle();
  }

  async rebuild(): Promise<void> {
    await this.rt.rebuild();
    await this.afterRebuild();
  }

  async switchModel(model: string): Promise<void> {
    await this.rt.switchModel(model);
    await this.afterRebuild();
  }

  async switchProvider(provider: string): Promise<void> {
    await this.rt.switchProvider(provider);
    await this.afterRebuild();
  }

  async switch(provider: string, model: string | null): Promise<void> {
    await this.rt.switch(provider, model);
    await this.afterRebuild();
  }
}

/**
 * Окружение команды; агент собирается только для команд, которые его читают. Неудачная
 * сборка оставляет `bundle = null`: об этом скажет команда, которой нужен агент, а команды
 * без агента (`/plan`, `/reload`…) работают и при сломанном конфиге.
 */
export async function envFor(
  runtime: SessionRuntime,
  manager: AgentManager | null,
  name: string,
  userCommands: ReadonlyMap<string, UserCommand>,
  signal?: AbortSignal,
): Promise<ServerEnv> {
  let bundle: AgentBundle | null = null;
  // Просмотр расширений не должен запускать MCP и требовать ключ модели.
  if (name === "/mcp" || name === "/skill" || name === "/skills") {
    bundle = runtime.currentBundle;
  } else if (needsAgent(name)) {
    try {
      bundle = await runtime.bundle();
    } catch {
      bundle = null; // об этом скажет команда, которой нужен агент
    }
  }
  return new ServerEnv(runtime, manager, bundle, userCommands, signal);
}

/** `GET /commands` и `POST /sessions/{id}/command`. */
/**
 * `/access <уровень> [--always|--project]` с уровнем ниже `current` (порядок
 * `ask < edits < auto < full`). Без уровня (выбор в клиенте) — не понижение.
 */
export function lowersAccess(line: string, current: AccessLevel): boolean {
  const words = line.split(/\s+/).slice(1);
  const levels = words.filter((w) => !w.startsWith("--"));
  if (levels.length !== 1) return false;
  const level = parseAccess(levels[0]);
  return level !== null && ACCESS_LEVELS.indexOf(level) < ACCESS_LEVELS.indexOf(current);
}

/** Старые клиенты не передают ожидание. Явный null требует чата без привязки. */
function profileError(runtime: SessionRuntime, expected: unknown): Response | null {
  if (expected === undefined) return null;
  try {
    if (expected === (runtime.binding()?.reviewId ?? null)) return null;
    return Response.json({ error: "profile_conflict" }, { status: 409 });
  } catch {
    return Response.json({ error: "profile_blocked" }, { status: 409 });
  }
}

export function commandRoutes(app: Hono, state: ServerState): void {
  /** Выполнить одну slash-команду сессии и вернуть её структурный результат. */
  app.post("/sessions/:id/command", async (c) => {
    const sessionId = c.req.param("id");
    const body = await jsonObject(c.req.raw);
    if (body === null) return c.json({ error: "bad_request" }, 400);
    const error = trustError(state.trustCheck, body.workdir);
    if (error !== null) return error;
    const workdir = typeof body.workdir === "string" ? body.workdir : ".";
    const runtime = await runtimeFor(state.runtimes, sessionId, workdir);
    if (runtime instanceof Response) return runtime;
    if (typeof body.line !== "string") return c.json({ error: "bad_request" }, 400);
    const conflict = profileError(runtime, body.expected_profile);
    if (conflict) return conflict;
    const line = strip(body.line);
    const space = line.indexOf(" ");
    const name = space < 0 ? line : line.slice(0, space);
    // сюда доходит только доверенная папка (или сервер без проверки доверия)
    const userCommands = loadUserCommands(runtime.workdir, { env: state.env, trusted: true });
    const kind = commandKind(name, userCommands);
    if (kind === "ui") return c.json({ error: "client_command" }, 400);
    const busy =
      state.reviewing.has(runtime.workdir) ||
      runtime.lock.locked ||
      (name === "/access" &&
        (runtime.hasLiveTasks ||
          state.runtimes.finishing.has(sessionId) ||
          state.planner.reserved(sessionId) ||
          runtime.session.pendingApprovals().length > 0)) ||
      state.runtimes.running(sessionId);
    // понизить уровень доступа можно и посреди хода (политика берёт его со следующего
    // вызова инструмента); повысить — только между ходами
    const lowering = busy && name === "/access" && lowersAccess(line, runtime.turnAccess());
    if (kind !== "read" && busy && !lowering) return c.json({ error: "session_busy" }, 409);
    if (HISTORY_COMMANDS.has(name) && runtime.hasLiveTasks) {
      // фоновый субагент может ещё писать файлы этой сессии
      return c.json({ error: "session_busy" }, 409);
    }
    const execute = async () => {
      const env = await envFor(runtime, state.manager, name, userCommands, c.req.raw.signal);
      // Пока собирался агент, другое окно могло сменить профиль. Особенно важно для /btw,
      // который работает и посреди хода, без блокировки сессии.
      const changed = profileError(runtime, body.expected_profile);
      if (changed) return changed;
      const done = await dispatch(env, line);
      if (kind !== "read") {
        runtime.save();
        if (name === "/access") {
          state.status.forgetAccess();
          state.status.refresh(sessionId);
        }
      }
      return c.json(toJson(done));
    };
    // Чтение и понижение доступа доступны посреди хода. Остальные команды меняют
    // историю или файлы только под блокировкой сессии.
    return kind === "read" || lowering ? execute() : runtime.lock.run(execute);
  });

  /** Встроенные и проектные команды — для справки и автодополнения клиента. */
  app.get("/commands", (c) => {
    const workdir = c.req.query("workdir");
    const error = trustError(state.trustCheck, workdir);
    if (error !== null) return error;
    const userCommands = loadUserCommands(workdir || ".", { env: state.env, trusted: true });
    return c.json({ commands: listCommands(userCommands) });
  });
}
