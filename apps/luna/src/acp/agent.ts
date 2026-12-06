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
  type AgentContext,
  agent,
  PROTOCOL_VERSION,
  RequestError,
  type RequestPermissionOutcome,
  type SessionUpdate,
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
import type { RuntimeRegistry, SessionRuntime } from "../server/runtime.ts";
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

/** Приложение ACP-агента Luna поверх реестра рантаймов сервера. */
export function createAcpApp(opts: AcpAgentOptions): AgentApp {
  const { log, registry, env } = opts;
  const trusted = opts.trusted ?? defaultTrusted(env);
  const deps = opts.turnDeps ?? defaultTurnDeps(env);
  /** Сессии, созданные или загруженные в этом соединении (Python `_sessions`). */
  const known = new Set<string>();
  /** Идущие ходы: сигнал хода и висящих запросов разрешения сессии. */
  const turns = new Map<string, AbortController>();

  const notTrusted = (cwd: string) =>
    RequestError.invalidParams({ cwd, reason: NOT_TRUSTED_MESSAGE });

  /** Отменить ход сессии и её висящие запросы разрешения (R11). */
  const cancel = (sessionId: string): void => {
    registry.peek(sessionId)?.session.cancelTurn();
    turns.get(sessionId)?.abort();
  };

  /**
   * Подготовка хода под блокировкой сессии, как `launch` сервера. Строка — текст ошибки
   * подготовки для пользователя.
   */
  const prepare = (
    runtime: SessionRuntime,
    text: string,
  ): Promise<
    | {
        prepared: ReturnType<typeof prepareTurn>;
        bundle: Awaited<ReturnType<SessionRuntime["bundle"]>>;
      }
    | string
  > =>
    runtime.lock.run(async () => {
      try {
        // неверный проектный конфиг — отказ хода (fail closed, как `luna run`)
        runtime.config();
        const bundle = await runtime.bundle();
        const prepared = deps.prepareTurn(runtime.state, text, {
          workdir: runtime.workdir,
          subagentNames: bundle.subagents.names(),
        });
        await deps.beforeTurn(runtime.state);
        runtime.reloadAfterTurn = false;
        runtime.reloadRequested = false;
        if (!runtime.session.title) {
          log.setTitle(runtime.id, makeTitle(prepared.titleLine));
        }
        return { prepared, bundle };
      } catch (err) {
        console.error(`could not prepare a turn for ${runtime.id}: ${errorName(err)}`);
        return `Не удалось подготовить ход: ${errorName(err)}: ${errorText(err)}`;
      }
    });

  return (
    agent({ name: "luna" })
      .onConnect((connection) => {
        // редактор закрыл соединение: все ходы отменяются, реестр закрывает вызывающий
        connection.signal.addEventListener("abort", () => {
          for (const sessionId of turns.keys()) cancel(sessionId);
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
        if (cwd === null) {
          throw RequestError.invalidParams({ cwd: params.cwd, reason: "no such directory" });
        }
        if (!trusted(cwd)) throw notTrusted(cwd);
        const sessionId = log.create(toAbsPath(cwd), { meta: { kind: "acp" } });
        // бандл собирается лениво при первом ходе, как на сервере
        await registry.get(sessionId, cwd);
        known.add(sessionId);
        return { sessionId };
      })
      .onRequest("session/load", async ({ params, client }) => {
        const { sessionId } = params;
        const info = log.info(sessionId);
        if (info === null) throw unknownSession(sessionId);
        // папка — из журнала сессии, а не `cwd` клиента (Python `test_load_session_uses_session_workdir`)
        if (!trusted(info.workdir)) throw notTrusted(info.workdir);
        const runtime = await registry.get(sessionId, info.workdir);
        known.add(sessionId);
        for (const message of runtime.session.messages()) {
          if (message.role !== "user" && message.role !== "assistant") continue;
          const text = messageText(message);
          if (!text) continue;
          const kind = message.role === "user" ? "user_message_chunk" : "agent_message_chunk";
          await send(client, sessionId, textChunk(kind, text));
        }
        return {};
      })
      .onRequest("session/prompt", async ({ params, client, signal }) => {
        const { sessionId } = params;
        if (!known.has(sessionId)) throw unknownSession(sessionId);
        const runtime = await registry.get(sessionId, log.info(sessionId)?.workdir ?? ".");
        if (turns.has(sessionId) || runtime.lock.locked || registry.running(sessionId)) {
          throw RequestError.invalidRequest({ sessionId, reason: "session is busy" });
        }
        // синхронно с проверкой занятости: второй prompt увидит ход, даже пока идёт подготовка
        const controller = new AbortController();
        turns.set(sessionId, controller);
        const onAbort = () => cancel(sessionId);
        signal.addEventListener("abort", onAbort);
        const seen: TurnEvent[] = [];
        try {
          const { text, images } = promptToInput(params.prompt);
          const ready = await prepare(runtime, text);
          if (typeof ready === "string") {
            await send(client, sessionId, textChunk("agent_message_chunk", ready));
            return { stopReason: "end_turn" as const };
          }
          const { prepared, bundle } = ready;
          const model = bundle.agent;
          // окно контекста — тот же поиск по каталогу, что `Agent.run` делает для `modelInfo`
          const window = lookup(
            model.model,
            model.modelOverrides,
            null,
            model.provider.name,
          ).contextWindow;
          // уведомления автопрофилей — перед последним событием хода, как поток сервера
          const run = new WithNotices(model, deps).run(
            runtime.session,
            { text: prepared.text, images: [...prepared.images, ...images] },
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
        } finally {
          signal.removeEventListener("abort", onAbort);
          turns.delete(sessionId);
          if (seen.some((e) => e.event === "reload_requested")) runtime.reloadRequested = true;
          // занята, пока идёт `afterTurn`: реестр её не выгрузит
          registry.finishing.add(sessionId);
          try {
            await runtime.afterTurn();
          } catch (err) {
            console.error(`after_turn failed for ${sessionId}: ${errorName(err)}`);
          } finally {
            registry.finishing.delete(sessionId);
          }
        }
        return { stopReason: stopReasonFor(seen) };
      })
      .onNotification("session/cancel", ({ params }) => {
        if (known.has(params.sessionId)) cancel(params.sessionId);
      })
  );
}
