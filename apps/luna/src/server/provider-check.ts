/**
 * `POST /providers/models`: только чтение списка через listModels.
 * `POST /providers/check`: проверка своего сервера модели — по кнопке, не в фоне.
 *
 * Не больше двух запросов: `GET {base}/models` и (если модель известна) один
 * `POST {base}/chat/completions` с инструментом `ping`. Третьего нет: контекст берётся из
 * записи модели в ответе `/models`. Понимание картинок не определяется (его включает
 * пользователь сам). Любой сбой — `{ok: false, error}` с кодом 200; ключ не попадает ни в
 * ответ, ни в тексты ошибок, ни в логи (запрос не пишет ничего в лог).
 */

import type { FetchLike } from "@luna/core";
import { directFetch, userConfigDir } from "@luna/core";
import {
  ProtocolError,
  type ProviderCheck,
  ProviderModelsRequest,
  parseProviderCheckRequest,
} from "@luna/protocol";
import type { Hono } from "hono";
import { type LunaConfig, loadConfig } from "../config/config.ts";
import { listModels, OPENAI_COMPATIBLE_BASE_URLS, readBounded } from "../config/model-discovery.ts";
import {
  checkedModelBase,
  mergeProviders,
  modelPolicy,
  normalizeBaseUrl,
  ollamaEndpoint,
  PROVIDERS,
  resolveApiKey,
} from "../config/providers.ts";
import { isLocalUrl } from "../config/url.ts";
import { bypassProxyFor } from "../noproxy.ts";
import { allowsConfiguredServers } from "../plugins/policy.ts";
import type { ServerState } from "./app.ts";

type Env = Record<string, string | undefined>;

/** Таймаут каждого запроса к серверу модели, мс. */
export const CHECK_TIMEOUT_MS = 10_000;
/** Длина текста ошибки в ответе. */
const MAX_ERROR = 300;

const PING_TOOL = {
  type: "function",
  function: {
    name: "ping",
    description: "Reply by calling this tool.",
    parameters: { type: "object", properties: {} },
  },
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Текст ошибки без ключа и без `user:pass@` в адресах; длина ограничена. */
export function scrub(text: string, key: string | null): string {
  let out = text.replace(/(\w+:\/\/)[^/\s@]*@/g, "$1");
  if (key) {
    // и в «сыром» виде, и в виде, в каком он мог попасть в URL
    for (const form of new Set([key, encodeURIComponent(key)])) out = out.split(form).join("***");
  }
  return out.length > MAX_ERROR ? `${out.slice(0, MAX_ERROR)}…` : out;
}

/** Адрес без `user:pass@`: учётные данные в URL не уходят ни в запрос, ни в текст ошибки. */
function withoutUserinfo(raw: string): string {
  try {
    const u = new URL(raw);
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return raw;
  }
}

const failure = (error: string): ProviderCheck => ({
  ok: false,
  latency_ms: null,
  models: [],
  tools: "unknown",
  context: null,
  error,
});

/** Размер контекста из записи модели в `/models`; нет — `null`. */
function contextOf(entry: Record<string, unknown> | undefined): number | null {
  if (!entry) return null;
  for (const field of ["max_model_len", "context_length", "context_window"]) {
    const v = entry[field];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.trunc(v);
  }
  return null;
}

/** JSON-ответ с ограниченным чтением; сбой — исключение с коротким текстом. */
async function readJson(response: Response, what: string): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${what}: HTTP ${response.status}`);
  }
  const text = await readBounded(response);
  if (text === null) throw new Error(`${what}: ответ слишком большой`);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${what}: ответ не JSON`);
  }
}

/**
 * Любой непустой `tool_calls` (или устаревший `function_call`) — «yes»; текст без вызовов —
 * «no»; пустой ответ или обрыв по длине без вызовов — «unknown».
 */
function toolsVerdict(data: unknown): ProviderCheck["tools"] {
  const choices = isObject(data) && Array.isArray(data.choices) ? data.choices : [];
  const first = choices[0];
  if (!isObject(first) || !isObject(first.message)) return "unknown";
  const message = first.message;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return "yes";
  if (isObject(message.function_call)) return "yes";
  if (first.finish_reason === "length") return "unknown";
  const text = typeof message.content === "string" ? message.content.trim() : "";
  return text ? "no" : "unknown";
}

/** Внутренний DNS не обязан оканчиваться на .local. Доверяем только явно сохранённому
 * пользователем серверу, включая порт и путь. Проект и облачные пресеты исключены. */
function savedServer(cfg: LunaConfig, req: { provider: string } | { base_url: string }): boolean {
  return Object.entries(cfg.customProviders).some(
    ([name, spec]) =>
      !spec.project &&
      !Object.hasOwn(PROVIDERS, name) &&
      ("provider" in req
        ? name === req.provider
        : normalizeBaseUrl(spec.baseUrl) === normalizeBaseUrl(req.base_url)),
  );
}

interface Target {
  saved?: boolean;
  manual?: boolean;
  base: string;
  key: string | null;
  savedKey?: () => string | null;
  model: string | null;
  /** Имя сохранённого провайдера (для текста про офлайн). */
  label: string;
}

/** Проверить сервер; не бросает. */
export async function checkServer(
  target: Target,
  deps: { fetch: FetchLike; offline: boolean; env: Record<string, string | undefined> },
): Promise<ProviderCheck> {
  if (!validUrl(target.base)) return failure("invalid base_url");
  // В общей поставке сохраняем прежнюю обработку адресов с userinfo.
  const currentPolicy = () =>
    modelPolicy(
      deps.env,
      deps.offline ? { mode: "local" } : undefined,
      target.manual || target.saved ? target.base : undefined,
    );
  const policy = currentPolicy();
  let base: string;
  try {
    base = policy
      ? checkedModelBase(policy, target.base)
      : withoutUserinfo(target.base).replace(/\/+$/, "");
  } catch (err) {
    return failure(scrub((err as Error).message, target.key));
  }
  if (
    deps.offline &&
    !target.saved &&
    !isLocalUrl(base) &&
    !(target.manual && allowsConfiguredServers(deps.env))
  ) {
    if (target.label === "server") {
      return failure(
        "В режиме «Без интернета» сначала сохраните адрес внутреннего сервера в настройках.",
      );
    }
    return failure(`offline mode: ${target.label} is not on the local network`);
  }
  let key: string | null;
  try {
    key = target.key ?? target.savedKey?.() ?? null;
  } catch (err) {
    return failure(scrub((err as Error).message, null));
  }
  bypassProxyFor(base, deps.env);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  const call = (url: string, init: RequestInit) => {
    const options: RequestInit = {
      ...init,
      headers,
      // переадресация не нужна: с ней ключ мог бы уйти на чужой хост
      redirect: "manual",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    };
    return policy ? directFetch(deps.fetch, url, options) : deps.fetch(url, options);
  };

  // запрос 1: список моделей (и контекст из их записей)
  const started = performance.now();
  let entries: unknown[];
  try {
    const data = await readJson(await call(`${base}/models`, { method: "GET" }), "models");
    entries = isObject(data) && Array.isArray(data.data) ? data.data : [];
  } catch (err) {
    return failure(scrub((err as Error).message, key));
  }
  const latency = Math.round(performance.now() - started);
  const records = entries.filter(isObject);
  const models = cleanModels(
    records.flatMap((r) => (typeof r.id === "string" ? [r.id] : [])),
    key,
  );
  const model = target.model ?? models[0] ?? null;
  const result: ProviderCheck = {
    ok: true,
    latency_ms: latency,
    models,
    tools: "unknown",
    context: contextOf(records.find((r) => r.id === model)),
    error: null,
  };
  if (model === null) return result;

  // запрос 2: вызывает ли модель инструмент
  try {
    // За время GET администратор мог отозвать разрешение. Не меняем адрес POST.
    const current = currentPolicy();
    if (current) checkedModelBase(current, base);
  } catch (err) {
    return failure(scrub((err as Error).message, key));
  }
  try {
    const body = JSON.stringify({
      model,
      messages: [{ role: "user", content: "Call the ping tool." }],
      tools: [PING_TOOL],
      max_tokens: 16,
    });
    const data = await readJson(
      await call(`${base}/chat/completions`, { method: "POST", body }),
      "chat",
    );
    result.tools = toolsVerdict(data);
  } catch (err) {
    result.error = scrub((err as Error).message, key);
  }
  return result;
}

const bad = (detail: string) =>
  Response.json({ error: "invalid_request", detail }, { status: 400 });

/** Допустимый адрес: http(s) с хостом. */
function validUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "";
  } catch {
    return false;
  }
}

/** Цель проверки по запросу: сохранённый провайдер или голый адрес. */
function resolveTarget(
  req: ReturnType<typeof parseProviderCheckRequest>,
  env: Env,
): { target: Target; offline: boolean } | { error: string } {
  const cfg = loadConfig({ env, cwd: userConfigDir(env) });
  if ("base_url" in req) {
    const base = req.base_url.trim();
    const target = {
      base,
      key: req.key || null,
      model: req.model ?? null,
      label: "server",
      manual: true,
      saved: savedServer(cfg, req),
    };
    return { target, offline: cfg.offline };
  }
  const registry = mergeProviders(cfg.customProviders);
  const spec = Object.hasOwn(registry, req.provider) ? registry[req.provider] : undefined;
  if (!spec) return { error: `unknown provider: ${req.provider}` };
  const provider = req.provider === "openai_chat" ? "openai" : req.provider;
  const base =
    provider === "ollama"
      ? ollamaEndpoint(env)?.baseUrl
      : spec.baseUrl ||
        (Object.hasOwn(OPENAI_COMPATIBLE_BASE_URLS, provider)
          ? OPENAI_COMPATIBLE_BASE_URLS[provider]
          : undefined);
  if (provider === "ollama" && (!base || (cfg.offline && !isLocalUrl(base)))) {
    return {
      error: "Проверьте OLLAMA_HOST. Для внутреннего DNS в офлайне настройте «Свой сервер».",
    };
  }
  if (!base) return { error: `${req.provider} has no OpenAI-compatible address to check` };
  const target = {
    base,
    key: req.key?.trim() || null,
    savedKey: () => resolveApiKey(req.provider, spec, env),
    model: req.model ?? spec.defaultModel ?? null,
    label: req.provider,
    saved: savedServer(cfg, req),
  };
  return { target, offline: cfg.offline };
}

/** Не возвращать в окно ключ, даже если сервер отразил его в id модели. */
function cleanModels(ids: string[], key: string | null): string[] {
  const secrets = key ? [key, encodeURIComponent(key)] : [];
  const unique = new Set<string>();
  for (const raw of ids) {
    const id = raw.trim();
    if (id && !secrets.some((secret) => id.includes(secret))) unique.add(id);
  }
  return [...unique];
}

async function discoverModels(
  req: ProviderModelsRequest,
  state: ServerState,
): Promise<string[] | null> {
  const { env } = state;
  const cfg = loadConfig({ env, cwd: userConfigDir(env) });
  const registry = mergeProviders(cfg.customProviders);
  const name = "provider" in req ? req.provider : "openai_chat";
  const preset = Object.hasOwn(registry, name) ? registry[name] : undefined;
  if (!preset) return null;
  // У произвольного адреса нет доступа к ключам пресетов или сохранённых серверов.
  if ("base_url" in req && !validUrl(req.base_url.trim())) return null;
  const spec = "base_url" in req ? { ...preset, baseUrl: req.base_url.trim() } : preset;
  const key = req.key?.trim() || ("provider" in req ? resolveApiKey(name, spec, env) : null);
  const configured = "base_url" in req || savedServer(cfg, req);
  const ids = await listModels(name === "openai_chat" && !spec.baseUrl ? "openai" : name, spec, {
    apiKey: key,
    env,
    ...("base_url" in req ? { inputBase: req.base_url.trim() } : {}),
    fetch: async (url, init) => {
      // Проверяем конечный URL, включая OLLAMA_HOST и адреса нативных API.
      if (
        !validUrl(url) ||
        (cfg.offline && !isLocalUrl(url) && !(configured && allowsConfiguredServers(env)))
      )
        throw new Error("unavailable");
      bypassProxyFor(url, env);
      return (state.providerFetch ?? fetch)(withoutUserinfo(url), init);
    },
  });
  return ids === null ? null : cleanModels(ids, key);
}

export function providerCheckRoutes(app: Hono, state: ServerState): void {
  app.post("/providers/models", async (c) => {
    const parsed = ProviderModelsRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return bad("invalid provider models request");
    const models = await discoverModels(parsed.data, state).catch(() => null);
    return c.json({ models });
  });

  app.post("/providers/check", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return bad("body must be JSON");
    }
    let req: ReturnType<typeof parseProviderCheckRequest>;
    try {
      req = parseProviderCheckRequest(raw);
    } catch (err) {
      if (err instanceof ProtocolError) return bad("unexpected fields");
      throw err;
    }
    let resolved: ReturnType<typeof resolveTarget>;
    try {
      resolved = resolveTarget(req, state.env);
    } catch (err) {
      return c.json(failure(scrub((err as Error).message, null)));
    }
    if ("error" in resolved) return c.json(failure(resolved.error));
    const fetchFn: FetchLike = state.providerFetch ?? ((url, init) => fetch(url, init));
    return c.json(
      await checkServer(resolved.target, {
        fetch: fetchFn,
        offline: resolved.offline,
        env: state.env,
      }),
    );
  });
}
