/**
 * Помощники тестов сервера (аналог `PY/tests/server_helpers.py`): приложение со сценариями
 * `FakeProvider` по сессиям, настоящий HTTP-сервер Bun на `127.0.0.1` и ход, запущенный
 * прямо через `AgentManager` (маршруты хода — задача 5).
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type EventLog,
  FakeProvider,
  type IndexedEvent,
  type ScriptItem,
  toAbsPath,
} from "@luna/core";
import { userMessage } from "@luna/protocol";
import { createApp, type LunaApp, shutdown } from "../../src/server/app.ts";
import { makeSessionBuild } from "../../src/server/runtime.ts";
import type { TrustCheck } from "../../src/server/trust.ts";

export type Env = Record<string, string | undefined>;

/** Временные HOME / XDG_* / LUNA_DB: реальные `~/.config/luna` не читаются. */
export function makeEnv(prefix = "сервер-"): { tmp: string; env: Env } {
  const tmp = mkdtempSync(join(tmpdir(), prefix));
  const home = join(tmp, "home");
  mkdirSync(home);
  const env: Env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".state"),
    LUNA_DB: join(home, "luna.db"),
  };
  return { tmp, env };
}

export interface MakeAppOptions {
  scripts?: Record<string, ScriptItem[]>;
  default?: ScriptItem[];
  trustCheck?: TrustCheck | null;
  built?: string[];
  log?: EventLog;
}

/** Приложение с токеном `t`; провайдер сессии — `FakeProvider` по её сценарию. */
export function makeApp(env: Env, opts: MakeAppOptions = {}): LunaApp {
  return createApp({
    token: "t",
    env,
    trustCheck: opts.trustCheck === undefined ? () => true : opts.trustCheck,
    ...(opts.log ? { log: opts.log } : {}),
    build: makeSessionBuild({
      env,
      providerFactory: (runtime) => {
        opts.built?.push(runtime.id);
        const script = opts.scripts?.[runtime.id] ?? opts.default ?? [FakeProvider.text("ok")];
        return new FakeProvider([...script]);
      },
    }),
  });
}

export interface Served {
  readonly base: string;
  /** Запрос с `Authorization: Bearer t` (или с заданными заголовками). */
  fetch(path: string, init?: RequestInit & { json?: unknown }): Promise<Response>;
  close(): Promise<void>;
}

/** Поднять `app` на `127.0.0.1` со свободным портом. */
export function serve(app: LunaApp): Served {
  const server = Bun.serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  let closed = false;
  return {
    base,
    fetch(path, init = {}) {
      const { json, ...rest } = init;
      const headers = new Headers(rest.headers);
      if (!headers.has("authorization")) headers.set("authorization", "Bearer t");
      if (json !== undefined) headers.set("content-type", "application/json");
      return fetch(`${base}${path}`, {
        ...rest,
        headers,
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await shutdown(app);
      } finally {
        await server.stop(true);
      }
    },
  };
}

/**
 * Ход сессии `sid` в `workdir` через `AgentManager`: события до `approval_needed` (ход тогда
 * остаётся на паузе) или до конца запуска.
 */
export async function turn(
  app: LunaApp,
  sid: string,
  workdir: string,
  content: string,
): Promise<IndexedEvent[]> {
  const runtime = await app.state.runtimes.get(sid, resolve(workdir));
  const bundle = await runtime.bundle();
  const events: IndexedEvent[] = [];
  const { promise, resolve: stop } = Promise.withResolvers<void>();
  const unsubscribe = app.state.manager.subscribe(sid, (event) => {
    events.push(event);
    if (event.event === "approval_needed") stop();
  });
  try {
    app.state.manager.start(bundle.agent, runtime.session, content);
    await Promise.race([promise, app.state.manager.wait(sid)]);
  } finally {
    unsubscribe();
  }
  return events;
}

/** Сессия с одним сообщением пользователя в `workdir`; возвращает её id. */
export function seed(log: EventLog, workdir: string, title: string, sessionId?: string): string {
  const sid = log.create(toAbsPath(resolve(workdir)), {
    title,
    ...(sessionId !== undefined ? { id: sessionId } : {}),
  });
  log.append(sid, "user", { message: userMessage(title) });
  return sid;
}

export function cleanup(tmp: string): void {
  rmSync(tmp, { recursive: true, force: true });
}
