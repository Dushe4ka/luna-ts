/**
 * ACP-агент: Luna внутри редакторов (перенос Python `luna_core.acp.LunaAcpAgent`).
 *
 * Отличие от Python (R2): ход идёт через машинерию сервера — `RuntimeRegistry` +
 * `makeSessionBuild`, подготовка `prepareTurn` / `beforeTurn` под `runtime.lock`, `afterTurn`
 * после хода. Поэтому в редакторе работают `@file`, `@name`, журнал /undo и уведомления
 * автопрофилей, как в `luna serve`. Доверие к папке проверяется (R3), занятая сессия
 * отказывает (R12), отмена снимает висящие запросы разрешения (R11).
 *
 * Состояние соединения (известные сессии и идущие ходы) живёт в замыкании
 * {@link createAcpApp}: один процесс `luna acp` обслуживает одно соединение.
 */
import { realpathSync } from "node:fs";
import {
  type AgentApp,
  type AgentConnection,
  type AgentContext,
  agent,
  PROTOCOL_VERSION,
  RequestError,
  type RequestPermissionOutcome,
  type SessionUpdate,
  type StopReason,
} from "@agentclientprotocol/sdk";
import {
  type ApprovalDecision,
  type EventLog,
  lookup,
  makeTitle,
  type Session,
  toAbsPath,
} from "@luna/core";
import { type ApprovalRequest, messageText, type TurnEvent } from "@luna/protocol";
import type { AgentBundle } from "../agent.ts";
import { readBinding } from "../profiles/binding.ts";
import { isChatSession, type RuntimeRegistry, type SessionRuntime } from "../server/runtime.ts";
import { defaultTurnDeps, type TurnDeps, WithNotices } from "../server/turns.ts";
import { isTrusted, NOT_TRUSTED_MESSAGE } from "../trust.ts";
import type { prepareTurn } from "../turn/engine.ts";
import { VERSION } from "../version.ts";
import {
  decisionFor,
  permissionFor,
  promptToInput,
  stopReasonFor,
  textChunk,
  updatesFor,
} from "./bridge.ts";

type Env = Record<string, string | undefined>;

export interface AcpAgentOptions {
  log: EventLog;
  /** Реестр рантаймов, собранный вызывающим (`luna acp` / тесты) с `makeSessionBuild`. */
  registry: RuntimeRegistry;
  env: Env;
  /** Доверена ли папка; по умолчанию — `isTrusted(cwd, env)` (ошибка базы — не доверена). */
  trusted?: (cwd: string) => boolean;
  /** Подменяемые шаги хода; по умолчанию — `defaultTurnDeps(env)`. */
  turnDeps?: Pick<TurnDeps, "prepareTurn" | "beforeTurn" | "deliverNotices">;
}

/** Причина отказа для сессии, которой нет у этого соединения (текст Python). */
const UNKNOWN_SESSION = "unknown session: create it with session/new or open it with session/load";

const unknownSession = (sessionId: string) =>
  RequestError.invalidParams({ sessionId, reason: UNKNOWN_SESSION });

/** Python `type(exc).__name__`. */
const errorName = (err: unknown): string =>
  err instanceof Error ? err.name || "Error" : typeof err === "object" ? "object" : typeof err;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Доверие по умолчанию: короткая проверка CLI; база недоступна — не доверена (fail closed). */
const defaultTrusted =
  (env: Env) =>
  (cwd: string): boolean => {
    try {
      return isTrusted(cwd, env);
    } catch (err) {
      console.error(`luna acp: ${errorText(err)}`);
      return false;
    }
  };

/** Обновление `session/update`; сбой отправки (клиент ушёл) не ломает ход. */
async function send(client: AgentContext, sessionId: string, update: SessionUpdate) {
  try {
    await client.notify("session/update", { sessionId, update });
  } catch (err) {
    console.error(`luna acp: session/update failed: ${errorText(err)}`);
  }
}

/**
 * Спросить редактор о подтверждении `request` и всегда выполнить ожидающее решение.
 *
 * Сбой запроса или ответа (клиент ответил ошибкой, отменил, соединение закрылось) — исход
 * `null` («cancelled in the editor»); любой другой сбой — отказ `permission request failed`.
 * Решение уходит в сессию, только если вызов ещё ждёт его; id вида `<child>:<call>` `decide`
 * родителя сам направляет субагенту. Экспортируется для теста подтверждения субагента
 * (Python вызывал `agent._ask` напрямую).
 */
export async function askPermission(
  client: AgentContext,
  sessionId: string,
  session: Session,
  request: ApprovalRequest,
  signal: AbortSignal,
): Promise<void> {
  let decision: ApprovalDecision;
  try {
    const { toolCall, options } = permissionFor(request);
    let outcome: RequestPermissionOutcome | null;
    try {
      const response = await client.request(
        "session/request_permission",
        { sessionId, toolCall, options },
        // отмена хода (R11) снимает запрос и не ждёт ответа клиента
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
      outcome = response.outcome;
    } catch {
      outcome = null;
    }
    decision = decisionFor(outcome, request);
  } catch (err) {
    console.error(`luna acp: permission request failed for call ${request.call_id}`);
    decision = { type: "reject", message: `permission request failed: ${errorText(err)}` };
  }
  if (session.pendingApprovals().includes(request.call_id)) {
    try {
      session.decide(request.call_id, decision);
    } catch (err) {
      // ход успел закончиться между проверкой и решением
      console.error(`luna acp: could not deliver the decision: ${errorText(err)}`);
    }
  }
}

/** Канонический путь папки или `null`, если её нет. */
function canonical(cwd: string): string | null {
  try {
    return realpathSync.native(cwd);
  } catch {
    return null;
  }
}

/** Окно контекста модели бандла рантайма; бандла ещё нет — `null` (расход не шлётся). */
function windowOf(bundle: AgentBundle | null): number | null {
  if (bundle === null) return null;
  const { agent: model } = bundle;
  // тот же поиск по каталогу, что `Agent.run` делает для `modelInfo`
  return lookup(model.model, model.modelOverrides, null, model.provider.name).contextWindow;
}

/**
 * Обновления для события вне хода (`session.notify`). `background_done` в Python ACP не было:
 * итог фоновой задачи показывается в редакторе отдельным сообщением, остальное — как в ходе.
 */
export function outOfTurnUpdates(event: TurnEvent, window: number | null): SessionUpdate[] {
  if (event.event === "background_done") {
    const status = event.ok ? "finished" : "failed";
    return [
      textChunk(
        "agent_message_chunk",
        `\n_background task ${event.handle} ${status}_\n${event.summary}\n`,
      ),
    ];
  }
  return updatesFor(event, window);
}

/** Приложение ACP-агента Luna поверх реестра рантаймов сервера. */
export function createAcpApp(opts: AcpAgentOptions): AgentApp {
  const { log, registry, env } = opts;
  const trusted = opts.trusted ?? defaultTrusted(env);
  const deps = opts.turnDeps ?? defaultTurnDeps(env);
  // Привязка при открытии: null — обычный чат, undefined — только история повреждённого чата.
  const known = new Map<string, string | null | undefined>();
  const changed = "Профиль чата изменился или недоступен. Откройте чат заново.";
  /** Идущие ходы: сигнал хода и висящих запросов разрешения сессии. */
  const turns = new Map<string, AbortController>();
  /** Соединение (для событий вне хода, у которых нет контекста запроса). */
  let connection: AgentConnection | null = null;
  /**
   * Подписки на события вне хода: по рантайму сессии. Выгруженный реестром рантайм
   * заменяется новым при следующем `registry.get`, и подписка переходит на него.
   */
  const watched = new Map<string, { runtime: SessionRuntime; off: () => void }>();
  /** Подтверждения вне хода, о которых редактор уже спрошен (`<session>\0<call>`). */
  const asking = new Set<string>();

  const notTrusted = (cwd: string) =>
    RequestError.invalidParams({ cwd, reason: NOT_TRUSTED_MESSAGE });
  const noDirectory = (cwd: string) =>
    RequestError.invalidParams({ cwd, reason: "no such directory" });

  /** Отменить ход сессии и её висящие запросы разрешения (R11). */
  const cancel = (sessionId: string): void => {
    registry.peek(sessionId)?.cancelPreparation();
    registry.peek(sessionId)?.session.cancelTurn();
    turns.get(sessionId)?.abort();
  };

  /**
   * Спросить редактор о подтверждении вне хода (фоновый субагент) — по одному разу на вызов;
   * после ответа рантайм его забывает, как `POST /approve` сервера.
   */
  const askOutOfTurn = (runtime: SessionRuntime, request: ApprovalRequest): void => {
    if (connection === null || connection.signal.aborted) return;
    const key = `${runtime.id}\0${request.call_id}`;
    if (asking.has(key)) return;
    asking.add(key);
    void askPermission(
      connection.client,
      runtime.id,
      runtime.session,
      request,
      connection.signal,
    ).finally(() => {
      asking.delete(key);
      runtime.answered(request.call_id);
    });
  };

  /** Событие вне хода → редактор. События хода идут только потоком `run`, сюда не попадают. */
  const outOfTurn = (runtime: SessionRuntime, event: TurnEvent): void => {
    if (connection === null || connection.signal.aborted) return;
    if (event.event === "approval_needed") {
      for (const request of event.value.action_requests) askOutOfTurn(runtime, request);
      return;
    }
    for (const update of outOfTurnUpdates(event, windowOf(runtime.currentBundle))) {
      void send(connection.client, runtime.id, update);
    }
  };

  /** Подписаться на события вне хода рантайма сессии (один раз на рантайм). */
  const watch = (runtime: SessionRuntime): void => {
    const current = watched.get(runtime.id);
    if (current?.runtime === runtime) return;
    current?.off();
    const off = runtime.listen((event) => outOfTurn(runtime, event));
    watched.set(runtime.id, { runtime, off });
  };

  /**
   * Подготовка хода под блокировкой сессии, как `launch` сервера. Строка — текст ошибки
   * подготовки для пользователя.
   */
  const prepare = (
    runtime: SessionRuntime,
    text: string,
    expected: string | null | undefined,
  ): Promise<{ prepared: ReturnType<typeof prepareTurn>; bundle: AgentBundle } | string> =>
    runtime.lock.run(async () => {
      try {
        // неверный проектный конфиг — отказ хода (fail closed, как `luna run`); уровень
        // доступа из конфига закрепляется на ход
        if ((runtime.binding()?.reviewId ?? null) !== expected) return changed;
        runtime.beginTurn();
        const bundle = await runtime.bundle();
        const prepared = deps.prepareTurn(runtime.state, text, {
          workdir: runtime.workdir,
          subagentNames: bundle.subagents.names(),
        });
        await deps.beforeTurn(runtime.state);
        runtime.reloadAfterTurn = false;
        runtime.reloadRequested = false;
        return { prepared, bundle };
      } catch (err) {
        console.error(`could not prepare a turn for ${runtime.id}: ${errorName(err)}`);
        return `Не удалось подготовить ход: ${errorName(err)}: ${errorText(err)}`;
      }
    });

  /** Ход сессии; `controller` уже зарегистрирован в `turns`. */
  const runTurn = async (
    client: AgentContext,
    runtime: SessionRuntime,
    prompt: Parameters<typeof promptToInput>[0],
    controller: AbortController,
    expected: string | null | undefined,
  ): Promise<StopReason> => {
    const sessionId = runtime.id;
    const seen: TurnEvent[] = [];
    let started = false;
    try {
      const { text, images } = promptToInput(prompt);
      const ready = await prepare(runtime, text, expected);
      if (typeof ready === "string") {
        await send(client, sessionId, textChunk("agent_message_chunk", ready));
        return "end_turn";
      }
      // отмена пришла, пока ход готовился: модель не вызывается
      if (controller.signal.aborted) return "cancelled";
      const { prepared, bundle } = ready;
      // Другой процесс может сменить профиль во время сборки или beforeTurn.
      // Проверяем и снимок при открытии, и актуальные адреса до записи заголовка.
      let current: string | null;
      try {
        current = runtime.resolvedProfile()?.card.reviewId ?? null;
      } catch {
        await send(client, sessionId, textChunk("agent_message_chunk", changed));
        return "end_turn";
      }
      if (current !== expected || runtime.currentBundle !== bundle) {
        await send(client, sessionId, textChunk("agent_message_chunk", changed));
        return "end_turn";
      }
      if (!runtime.session.title) log.setTitle(sessionId, makeTitle(prepared.titleLine));
      started = true;
      const window = windowOf(bundle);
      // уведомления автопрофилей — перед последним событием хода, как поток сервера
      const run = new WithNotices(bundle.agent, deps).run(
        runtime.session,
        { text: prepared.text, images: [...prepared.images, ...images], interactive: false },
        controller.signal,
      );
      for await (const event of run) {
        seen.push(event);
        for (const update of updatesFor(event, window)) await send(client, sessionId, update);
        if (event.event === "approval_needed") {
          // не ждать: ход сам ждёт `session.decide`
          for (const request of event.value.action_requests) {
            void askPermission(client, sessionId, runtime.session, request, controller.signal);
          }
        }
      }
      return stopReasonFor(seen);
    } finally {
      // ход кончился (в том числе ошибкой): висящие запросы разрешения снимаются
      controller.abort();
      // При отказе до старта не перезаписываем состояние, сохранённое другим клиентом.
      if (started) {
        if (seen.some((e) => e.event === "reload_requested")) runtime.reloadRequested = true;
        registry.finishing.add(sessionId);
        try {
          await runtime.afterTurn();
        } catch (err) {
          console.error(`after_turn failed for ${sessionId}: ${errorName(err)}`);
        } finally {
          registry.finishing.delete(sessionId);
        }
      }
    }
  };

  return (
    agent({ name: "luna" })
      .onConnect((conn) => {
        connection = conn;
        // редактор закрыл соединение: ходы отменяются, подписки снимаются; реестр закрывает
        // вызывающий
        conn.signal.addEventListener("abort", () => {
          for (const sessionId of turns.keys()) cancel(sessionId);
          for (const { off } of watched.values()) off();
          watched.clear();
        });
      })
      .onRequest("initialize", () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
        },
        agentInfo: { name: "luna", title: "Luna", version: VERSION },
      }))
      // `mcpServers` клиента не используются (R4), как в Python
      .onRequest("session/new", async ({ params }) => {
        const cwd = canonical(params.cwd);
        if (cwd === null) throw noDirectory(params.cwd);
        if (!trusted(cwd)) throw notTrusted(cwd);
        const sessionId = log.create(toAbsPath(cwd), { meta: { kind: "acp" } });
        // бандл собирается лениво при первом ходе, как на сервере
        watch(await registry.get(sessionId, cwd));
        known.set(sessionId, null);
        return { sessionId };
      })
      .onRequest("session/load", async ({ params, client }) => {
        const { sessionId } = params;
        const info = log.info(sessionId);
        if (!info || !isChatSession(info)) throw unknownSession(sessionId);
        // папка — из журнала сессии, а не `cwd` клиента (Python `test_load_session_uses_session_workdir`)
        if (canonical(info.workdir) === null) throw noDirectory(info.workdir);
        if (!trusted(info.workdir)) throw notTrusted(info.workdir);
        const runtime = await registry.get(sessionId, info.workdir);
        watch(runtime);
        try {
          known.set(sessionId, readBinding(info.meta)?.reviewId ?? null);
        } catch {
          known.set(sessionId, undefined);
        }
        for (const message of runtime.session.messages()) {
          if (message.role !== "user" && message.role !== "assistant") continue;
          const text = messageText(message);
          if (!text) continue;
          const kind = message.role === "user" ? "user_message_chunk" : "agent_message_chunk";
          await send(client, sessionId, textChunk(kind, text));
        }
        // подтверждения фоновых субагентов, ждущие с прошлого раза, — как `/events` сервера
        for (const event of runtime.pendingOutOfTurn()) {
          if (event.event !== "approval_needed") continue;
          for (const request of event.value.action_requests) askOutOfTurn(runtime, request);
        }
        return {};
      })
      .onRequest("session/prompt", async ({ params, client, signal }) => {
        const { sessionId } = params;
        if (!known.has(sessionId)) throw unknownSession(sessionId);
        const expected = known.get(sessionId);
        const busy = () => RequestError.invalidRequest({ sessionId, reason: "session is busy" });
        if (turns.has(sessionId)) throw busy();
        // ход регистрируется до первого `await`: второй prompt и `session/cancel`, пришедшие
        // пока грузится рантайм или идёт подготовка, его видят
        const controller = new AbortController();
        turns.set(sessionId, controller);
        const onAbort = () => cancel(sessionId);
        signal.addEventListener("abort", onAbort);
        try {
          const info = log.info(sessionId);
          if (!info || !isChatSession(info)) throw unknownSession(sessionId);
          const runtime = await registry.get(sessionId, info.workdir);
          watch(runtime);
          if (runtime.lock.locked || registry.running(sessionId)) throw busy();
          return {
            stopReason: await runTurn(client, runtime, params.prompt, controller, expected),
          };
        } finally {
          signal.removeEventListener("abort", onAbort);
          if (turns.get(sessionId) === controller) turns.delete(sessionId);
        }
      })
      .onNotification("session/cancel", ({ params }) => {
        if (known.has(params.sessionId)) cancel(params.sessionId);
      })
  );
}
