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
  type FetchLike,
  type IndexedEvent,
  type Provider,
  type ScriptItem,
  toAbsPath,
} from "@luna/core";
import { userMessage } from "@luna/protocol";
import { closeJournals } from "../../src/extensions/autoprofiles.ts";
import { createApp, type LunaApp, shutdown } from "../../src/server/app.ts";
import { makeSessionBuild } from "../../src/server/runtime.ts";
import type { TrustCheck } from "../../src/server/trust.ts";
import type { TurnDeps } from "../../src/server/turns.ts";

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
  /** Последний `FakeProvider` каждой сессии (Python `bundle.agent.provider`). */
  providers?: Map<string, FakeProvider>;
  turnDeps?: Partial<TurnDeps>;
  /** Буфер повтора событий `AgentManager` (по умолчанию — как у сервера). */
  eventBuffer?: number;
  /** Обернуть `FakeProvider` сессии (например, придержать ход на середине). */
  wrap?: (provider: FakeProvider, sessionId: string) => Provider;
  /** Срок неотвеченного подтверждения без клиентов, мс (по умолчанию — как у сервера). */
  unattendedMs?: number;
  /** Подменить `fetch` проверки сервера модели. */
  providerFetch?: FetchLike;
}

/** Приложение с токеном `t`; провайдер сессии — `FakeProvider` по её сценарию. */
export function makeApp(env: Env, opts: MakeAppOptions = {}): LunaApp {
  return createApp({
    token: "t",
    env,
    trustCheck: opts.trustCheck === undefined ? () => true : opts.trustCheck,
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.turnDeps ? { turnDeps: opts.turnDeps } : {}),
    ...(opts.providerFetch ? { providerFetch: opts.providerFetch } : {}),
    ...(opts.eventBuffer !== undefined ? { eventBuffer: opts.eventBuffer } : {}),
    ...(opts.unattendedMs !== undefined ? { unattendedMs: opts.unattendedMs } : {}),
    build: makeSessionBuild({
      env,
      providerFactory: (runtime) => {
        opts.built?.push(runtime.id);
        const script = opts.scripts?.[runtime.id] ?? opts.default ?? [FakeProvider.text("ok")];
        const provider = new FakeProvider([...script]);
        opts.providers?.set(runtime.id, provider);
        return opts.wrap ? opts.wrap(provider, runtime.id) : provider;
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
  // журналы автопрофилей процесса держат базу в `tmp` открытой (Windows не удалит файл)
  closeJournals();
  rmSync(tmp, { recursive: true, force: true });
}

/** Разобрать события `data:` потока SSE по мере прихода; `stop(event)` — бросить чтение. */
export async function readSse(
  resp: Response,
  stop: (event: Record<string, unknown>) => boolean | Promise<boolean> = () => false,
): Promise<Record<string, unknown>[]> {
  const events: Record<string, unknown>[] = [];
  if (resp.body === null) return events;
  const reader = resp.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line.startsWith("data:")) continue;
        const event = JSON.parse(line.slice(5)) as Record<string, unknown>;
        events.push(event);
        if (await stop(event)) return events;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return events;
}

export interface TurnResult {
  resp: Response;
  events: Record<string, unknown>[];
}

/**
 * Одно сообщение `sid` через `POST /messages` (Python `server_helpers.turn`).
 * `approval_needed` получает решение `decide` (поток идёт дальше) или, без `decide`,
 * заканчивает чтение (ход остаётся на паузе; соединение закрывается).
 */
export async function send(
  s: Served,
  sid: string,
  workdir: string,
  content: string,
  opts: { decide?: Record<string, unknown>; extra?: Record<string, unknown> } = {},
): Promise<TurnResult> {
  const controller = new AbortController();
  const resp = await s.fetch(`/sessions/${sid}/messages`, {
    method: "POST",
    json: { workdir, content, ...opts.extra },
    signal: controller.signal,
  });
  if (resp.status !== 200) {
    await resp.arrayBuffer();
    return { resp, events: [] };
  }
  const events = await readSse(resp, async (event) => {
    if (event.event !== "approval_needed") return false;
    if (opts.decide === undefined) return true;
    const value = event.value as { action_requests: Array<{ call_id: string }> };
    for (const request of value.action_requests) {
      const answer = await s.fetch(`/sessions/${sid}/approve`, {
        method: "POST",
        json: { call_id: request.call_id, decision: opts.decide },
      });
      const body = await answer.json();
      if (JSON.stringify(body) !== '{"ok":true}')
        throw new Error(`approve: ${JSON.stringify(body)}`);
    }
    return false;
  });
  controller.abort();
  return { resp, events };
}

/** События без поля повтора `index` (для точных сравнений). */
export function stripIndex(events: Record<string, unknown>[]): Record<string, unknown>[] {
  return events.map(({ index: _index, ...rest }) => rest);
}

/** Ждать `cond` до `ms` миллисекунд. */
export async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
    await Bun.sleep(10);
  }
}

/** Дождаться всех обработчиков конца запусков (Python `asyncio.gather(*app.state.finishing)`). */
export async function settle(app: LunaApp): Promise<void> {
  while (app.state.finishing.size > 0) await Promise.allSettled([...app.state.finishing]);
}
