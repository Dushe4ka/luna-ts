import { createHash } from "node:crypto";
import {
  cost,
  DEFAULT_RETRY,
  estimateTokens,
  loadPricingCache,
  lookup,
  type ModelInfo,
  type ModelRequest,
  type Provider,
  ProviderError,
  realpathLoose,
  type Session,
  userConfigDir,
} from "@luna/core";
import { addUsage, assertNever, emptyUsage, Usage, userMessage } from "@luna/protocol";
import { type LunaConfig, loadConfig } from "../../config/config.ts";
import {
  buildProvider,
  checkedModelBase,
  mergeProviders,
  modelBase,
  modelPolicy,
  PROVIDERS,
  resolveApiKey,
} from "../../config/providers.ts";
import { isLocalUrl } from "../../config/url.ts";
import { resolvePluginPolicy } from "../../plugins/policy.ts";
import type { SessionRuntime } from "../runtime.ts";
import { EventProblem } from "./types.ts";

const MAX_OUTPUT = 640;
const UNAVAILABLE = "Проверьте профиль чата, настройки модели и доступ к ней.";
const CHANGED = "Настройки чата изменились. Повторите проверку.";

/** Наружу пропускаем только собственные сообщения, даже если адаптер бросил EventProblem. */
class ModelProblem extends EventProblem {}

/** Сохраняем только суммы. assistant и turn_done изменили бы историю и текущий ход. */
export function accountModelUsage(session: Session, usage: Usage, info: ModelInfo) {
  if (!usage.input && !usage.output) return;
  const price = cost(usage, info);
  session.log.transaction(() => {
    const saved = session.log.info(session.id)?.meta.semanticUsage;
    const previous = saved && typeof saved === "object" && "cost" in saved ? saved.cost : 0;
    if (typeof previous !== "number" || !Number.isFinite(previous) || previous < 0)
      throw new ModelProblem("Не удалось учесть расход токенов в чате.");
    session.log.setMeta(session.id, {
      semanticUsage: {
        ...addUsage(Usage.parse(saved ?? {}), usage),
        cost: previous + (price ?? 0),
      },
    });
  });
}

function configuredProvider(config: LunaConfig) {
  const registry = mergeProviders(config.customProviders);
  const spec = registry[config.provider];
  if (!spec || !Object.hasOwn(registry, config.provider)) throw new ModelProblem(UNAVAILABLE);
  return { registry, spec };
}

/** У неявного Основного нет reviewId. До отправки храним только отпечаток учётной записи. */
export function implicitAccount({ env }: SessionRuntime, config: LunaConfig) {
  const { spec } = configuredProvider(config);
  const key = resolveApiKey(config.provider, spec, env);
  const scope = spec.api === "gigachat" ? env.GIGACHAT_SCOPE : undefined;
  return createHash("sha256")
    .update(JSON.stringify([spec.key, key, scope]))
    .digest("hex");
}

function checkPendingCost(runtime: SessionRuntime, config: LunaConfig) {
  if (config.maxCost !== null && runtime.hasPendingModelCost)
    throw new ModelProblem("Дождитесь завершения работы в чате, чтобы учесть расходы.");
}

function target(runtime: SessionRuntime, config: LunaConfig) {
  const { env, modelAccess } = runtime;
  const { registry, spec } = configuredProvider(config);
  const policy = resolvePluginPolicy({ env, offline: config.offline });
  const base = modelBase(spec, env);
  // Как у профиля, в офлайне внутренний DNS допустим для сохранённого пользователем сервера.
  const saved = !spec.project && !Object.hasOwn(PROVIDERS, config.provider);
  if (!base || (config.offline && !saved && !isLocalUrl(base)))
    throw new ModelProblem("Модель чата недоступна в текущем режиме сети.");
  if (modelAccess?.providerFactory) {
    // Подменённый адаптер также подчиняется ограничениям получателя, включая путь и OAuth.
    const effective = modelPolicy(env, policy, spec);
    if (effective) checkedModelBase(effective, base, spec.api === "gigachat");
    return {
      provider: modelAccess.providerFactory(runtime),
      model: config.model || spec.defaultModel,
    };
  }
  return buildProvider(config.provider, config.model, { env, registry, policy });
}

/** Не собираем рассуждения и аргументы инструментов. Учитываем полученные токены и при обрыве. */
async function reply(provider: Provider, request: ModelRequest, session: Session, info: ModelInfo) {
  let usage = emptyUsage();
  let text = "";
  let complete = false;
  let invalid = false;
  try {
    for await (const event of provider.stream(request)) {
      switch (event.type) {
        case "text_delta":
          text += event.text;
          break;
        case "thinking_delta":
          break;
        case "tool_call_start":
        case "tool_call_delta":
          invalid = true;
          break;
        case "usage":
          usage = addUsage(usage, Usage.parse(event.usage));
          break;
        case "stop":
          complete = event.reason === "end";
          break;
        default:
          assertNever(event, "model event");
      }
      request.signal.throwIfAborted();
    }
  } finally {
    accountModelUsage(session, usage, info);
  }
  request.signal.throwIfAborted();
  if (invalid || !complete || !text.trim())
    throw new ModelProblem("Модель чата не вернула полного текстового ответа.");
  return text;
}

/** Один запрос к модели чата. Не входим в ход и не запускаем сборку инструментов или MCP. */
export async function classifyText(
  runtime: SessionRuntime,
  system: string,
  prompt: string,
  signal: AbortSignal,
  verify?: () => void,
): Promise<string> {
  const { env, session, modelAccess } = runtime;
  let release: (() => void) | undefined;
  let settled: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    if (!modelAccess) throw new ModelProblem(UNAVAILABLE);
    if (!prompt.trim()) throw new ModelProblem("Нет данных для проверки.");
    const before = runtime.baseConfig();
    checkPendingCost(runtime, before);
    const route = runtime.routeKey(before);
    const recipient = runtime.binding()?.reviewId ?? implicitAccount(runtime, before);
    if (modelAccess.slots) {
      // Как у агента, рабочие копии делят лимит проекта. Ожидание не меняет статус чата.
      const project = realpathLoose(runtime.slotProjectRoot ?? runtime.workdir);
      const config = runtime.slotProjectRoot ? loadConfig({ env, cwd: project }) : before;
      release = await modelAccess.slots.acquire(signal, undefined, {
        project,
        limit: config.projectMaxConcurrent ?? Infinity,
      });
    }
    await modelAccess.gate.acquire(signal);
    while (runtime.accountingSemanticCost) await runtime.waitForSemanticCost(signal);
    signal.throwIfAborted();
    // После ожидания нельзя отправлять уже прочитанные данные другому получателю.
    const current = runtime.baseConfig();
    if (
      runtime.routeKey(current) !== route ||
      before.access !== current.access ||
      before.offline !== current.offline
    )
      throw new ModelProblem(CHANGED);
    const profile = runtime.resolvedProfile();
    if ((profile?.card.reviewId ?? implicitAccount(runtime, current)) !== recipient)
      throw new ModelProblem(CHANGED);
    const config = profile?.config ?? current;
    checkPendingCost(runtime, config);
    if (config.maxCost !== null && session.cost() >= config.maxCost)
      throw new ModelProblem("Достигнут лимит расходов чата. Проверка по смыслу не выполнена.");
    const { provider, model } = target(runtime, config);
    const info = lookup(
      model,
      config.pricing,
      loadPricingCache(userConfigDir(env)),
      config.provider,
    );
    const limit = config.maxTokens ?? MAX_OUTPUT;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new ModelProblem("Проверьте лимит токенов ответа модели чата.");
    const maxTokens = Math.min(MAX_OUTPUT, limit, info.maxOutput ?? MAX_OUTPUT);
    const request: ModelRequest = {
      model,
      system,
      messages: [userMessage(prompt)],
      tools: [],
      cache: false,
      maxTokens,
      signal,
    };
    if (estimateTokens(request) + maxTokens > info.contextWindow)
      throw new ModelProblem("Данные для проверки не помещаются в контекст модели чата.");
    // Повторные проверки планирует сам наблюдатель. Не повторяем запрос внутри адаптера.
    const once = provider.withRetry?.({ ...DEFAULT_RETRY, attempts: 1 }) ?? provider;
    try {
      verify?.();
    } catch {
      throw new ModelProblem("Проверьте, что правило и доступ к источнику не изменились.");
    }
    signal.throwIfAborted();
    if (config.maxCost !== null) settled = runtime.reserveSemanticCost();
    const metered = modelAccess.gate.chatProvider?.(once, request, true);
    return await reply(metered ?? once, request, session, info);
  } catch (error) {
    // Полученный 429 действует на весь сервер, даже если эту проверку уже отменили.
    const limited =
      error instanceof ProviderError && error.kind === "rate_limit" && error !== signal.reason;
    if (limited) modelAccess?.gate.penalize(error.retryAfter);
    // В ошибке провайдера и даже в signal.reason может оказаться текст документа или ключ.
    if (signal.aborted) throw new EventProblem("Проверка по смыслу отменена.");
    if (error instanceof ModelProblem) throw error;
    if (limited)
      throw new EventProblem("Модель чата ограничила частоту запросов. Повторите проверку позже.");
    throw new EventProblem(UNAVAILABLE);
  } finally {
    settled?.();
    release?.();
  }
}
