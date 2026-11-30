/**
 * Приложение Hono локального сервера Luna (протокол v1 поверх `luna-core`). Порт
 * `PY/luna/server/app.py`: авторизация, `/health`, маршруты сессий и ключей. Ход по SSE,
 * история, подтверждения, отмена, фон, `/events`, `/agents`, `/state` подключаются через
 * `routes` (задача 5).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { AgentManager, EventLog, type RunInfo } from "@luna/core";
import { PROTOCOL_VERSION } from "@luna/protocol";
import { Hono } from "hono";
import pkg from "../../package.json" with { type: "json" };
import { dbPath } from "../store.ts";
import { credentialRoutes } from "./credentials.ts";
import { RuntimeRegistry, type SessionBuild } from "./runtime.ts";
import { sessionRoutes } from "./sessions.ts";
import type { TrustCheck } from "./trust.ts";

type Env = Record<string, string | undefined>;

/** Общее состояние приложения (Python `app.state`). */
export interface ServerState {
  readonly env: Env;
  readonly log: EventLog;
  readonly manager: AgentManager;
  readonly runtimes: RuntimeRegistry;
  /** `null` — проверки доверия нет (тесты, встраивание). */
  readonly trustCheck: TrustCheck | null;
  /**
   * Обработчик конца запуска (Python `on_done`: уведомление, флаги перезагрузки,
   * `after_turn`); его ставят маршруты хода. Вызывается `AgentManager` ровно один раз.
   */
  onRunDone: ((info: RunInfo) => void) | null;
  /** Незаконченные обработчики конца запусков; `shutdown` их дожидается. */
  readonly finishing: Set<Promise<void>>;
  /** Закрыть ли журнал при `shutdown` (приложение открыло его само). */
  readonly ownsLog: boolean;
}

/** Приложение Hono с состоянием сервера. */
export type LunaApp = Hono & { readonly state: ServerState };

export interface CreateAppOptions {
  /** Bearer-токен, без которого сервер отвечает `401`. */
  token: string;
  /** Собирает бандл агента сессии (см. `makeSessionBuild`). */
  build: SessionBuild;
  /**
   * Проверка доверия каждого маршрута с `workdir` (см. `makeTrustCheck`); `null` — без
   * проверки. Обязательный параметр: отказаться от проверки можно только явно.
   */
  trustCheck: TrustCheck | null;
  /** Окружение: каталоги настроек и состояния, ключи. */
  env: Env;
  /** Журнал событий; по умолчанию — `luna.db` приложения. */
  log?: EventLog;
  /** Сколько runtime'ов держать загруженными. */
  capacity?: number;
  /** Дополнительные маршруты (ход, история, подтверждения…), подключаются после базовых. */
  routes?: (app: Hono, state: ServerState) => void;
}

/** SHA-256 строки: сравниваются дайджесты равной длины. */
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();

/** Собрать приложение Hono поверх `luna-core`. */
export function createApp(opts: CreateAppOptions): LunaApp {
  const log = opts.log ?? new EventLog(dbPath(opts.env));
  let state: ServerState;
  const manager = new AgentManager({ onDone: (info) => state.onRunDone?.(info) });
  state = {
    env: opts.env,
    log,
    manager,
    runtimes: new RuntimeRegistry(opts.build, {
      log,
      manager,
      env: opts.env,
      ...(opts.capacity !== undefined ? { capacity: opts.capacity } : {}),
    }),
    trustCheck: opts.trustCheck,
    onRunDone: null,
    finishing: new Set(),
    ownsLog: opts.log === undefined,
  };

  const app = new Hono();
  const expected = digest(`Bearer ${opts.token}`);
  // Bearer-токен на каждом пути, включая несуществующие; сравнение за постоянное время.
  app.use("*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    if (!timingSafeEqual(digest(header), expected)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });
  app.get("/health", (c) => c.json({ ok: true, version: pkg.version, protocol: PROTOCOL_VERSION }));
  sessionRoutes(app, state);
  credentialRoutes(app, state);
  opts.routes?.(app, state);
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    // Только имя ошибки: сообщение или стек могли бы процитировать тело запроса (ключ из
    // `POST /credentials`), а ключ не должен попасть в лог ни при какой регрессии.
    console.error(`luna server: unhandled ${err.name} on ${c.req.method} ${c.req.path}`);
    return c.json({ error: "internal_error" }, 500);
  });
  return Object.assign(app, { state });
}

/** Отменить все запуски, дождаться их обработчиков и закрыть все runtime'ы. */
export async function shutdown(app: LunaApp): Promise<void> {
  const { state } = app;
  await state.manager.shutdown();
  while (state.finishing.size > 0) await Promise.allSettled([...state.finishing]);
  await state.runtimes.aclose();
  if (state.ownsLog) state.log.close();
}
