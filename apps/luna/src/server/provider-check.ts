/**
 * `POST /providers/check`: проверка своего сервера модели — по кнопке, не в фоне.
 *
 * Не больше двух запросов: `GET {base}/models` и (если модель известна) один
 * `POST {base}/chat/completions` с инструментом `ping`. Третьего нет: контекст берётся из
 * записи модели в ответе `/models`. Понимание картинок не определяется (его включает
 * пользователь сам). Любой сбой — `{ok: false, error}` с кодом 200; ключ не попадает ни в
 * ответ, ни в тексты ошибок, ни в логи (запрос не пишет ничего в лог).
 */

import type { FetchLike } from "@luna/core";
import { userConfigDir } from "@luna/core";
import { ProtocolError, type ProviderCheck, parseProviderCheckRequest } from "@luna/protocol";
import type { Hono } from "hono";
import { loadConfig } from "../config/config.ts";
import { OPENAI_COMPATIBLE_BASE_URLS, readBounded } from "../config/model-discovery.ts";
import { mergeProviders, resolveApiKey } from "../config/providers.ts";
import { isLocalUrl } from "../config/url.ts";
import { bypassProxyFor } from "../noproxy.ts";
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

interface Target {
  base: string;
  key: string | null;
  model: string | null;
  /** Имя сохранённого провайдера (для текста про офлайн). */
  label: string;
}

/** Проверить сервер; не бросает. */
export async function checkServer(
  target: Target,
  deps: { fetch: FetchLike; offline: boolean; env: Record<string, string | undefined> },
): Promise<ProviderCheck> {
  const { key } = target;
  const base = withoutUserinfo(target.base);
  if (deps.offline && !isLocalUrl(base)) {
    // ни одного запроса: в режиме «Без интернета» облако не трогаем
    return failure(`offline mode: ${target.label} is not on the local network`);
  }
  bypassProxyFor(base, deps.env);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  const root = base.replace(/\/+$/, "");
  const call = (url: string, init: RequestInit) =>
    deps.fetch(url, {
      ...init,
      headers,
      // переадресация не нужна: с ней ключ мог бы уйти на чужой хост
      redirect: "manual",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });

  // запрос 1: список моделей (и контекст из их записей)
  const started = performance.now();
  let entries: unknown[];
  try {
    const data = await readJson(await call(`${root}/models`, { method: "GET" }), "models");
    entries = isObject(data) && Array.isArray(data.data) ? data.data : [];
  } catch (err) {
    return failure(scrub((err as Error).message, key));
  }
  const latency = Math.round(performance.now() - started);
  const records = entries.filter(isObject);
  const models = records.flatMap((r) => (typeof r.id === "string" ? [r.id] : []));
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
    const body = JSON.stringify({
      model,
      messages: [{ role: "user", content: "Call the ping tool." }],
      tools: [PING_TOOL],
      max_tokens: 16,
    });
    const data = await readJson(
      await call(`${root}/chat/completions`, { method: "POST", body }),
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
    if (!validUrl(base)) return { error: "invalid base_url" };
    const target = { base, key: req.key || null, model: req.model ?? null, label: "server" };
    return { target, offline: cfg.offline };
  }
  const registry = mergeProviders(cfg.customProviders);
  const spec = Object.hasOwn(registry, req.provider) ? registry[req.provider] : undefined;
  if (!spec) return { error: `unknown provider: ${req.provider}` };
  const base =
    spec.baseUrl ||
    (Object.hasOwn(OPENAI_COMPATIBLE_BASE_URLS, req.provider)
      ? OPENAI_COMPATIBLE_BASE_URLS[req.provider]
      : undefined);
  if (!base) return { error: `${req.provider} has no OpenAI-compatible address to check` };
  const target = {
    base,
    key: resolveApiKey(req.provider, spec, env),
    model: req.model ?? spec.defaultModel ?? null,
    label: req.provider,
  };
  return { target, offline: cfg.offline };
}

/** `POST /providers/check`. */
export function providerCheckRoutes(app: Hono, state: ServerState): void {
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
