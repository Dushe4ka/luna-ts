/**
 * Идентификаторы моделей провайдера: живые и офлайн (порт `PY/luna/config/model_discovery.py`).
 *
 * `listModels` спрашивает API провайдера; `knownModels` читает встроенный запасной список
 * (`known-models.toml`). Ни одна не бросает: закрытая сеть или неизвестный провайдер не
 * должны ни вешать, ни ронять вызывающего — только вернуть запасной вариант.
 */
import { directFetch, type FetchLike } from "@luna/core";
import type { Env } from "../commands/base.ts";
import packaged from "./known-models.toml";
import { checkedModelBase, modelPolicy, ollamaEndpoint, type ProviderSpec } from "./providers.ts";

/** Ответ больше этого — не список моделей (чтение ограничено). */
export const MAX_ANSWER = 4 * 1024 * 1024;
/** Python `timeout=3.0`. */
export const DEFAULT_TIMEOUT_MS = 3000;

/** Встроенные модели провайдера (копия) или `[]`, если их нет. */
export function knownModels(provider: string): string[] {
  const entry = Object.hasOwn(packaged, provider) ? packaged[provider] : undefined;
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
  const models = (entry as Record<string, unknown>).models;
  return Array.isArray(models) ? models.filter((m): m is string => typeof m === "string") : [];
}

/** Список без сети. Ручной ID и актуальный пресет могут опережать встроенный каталог. */
export function fallbackModels(
  provider: string,
  spec: Pick<ProviderSpec, "defaultModel">,
  selected?: string | null,
): string[] {
  const ids = [selected, spec.defaultModel, ...knownModels(provider)];
  return [...new Set(ids.map((id) => id?.trim() ?? "").filter(Boolean))];
}

const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models";
const ANTHROPIC_VERSION = "2023-06-01";
const GOOGLE_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";

/**
 * Адреса OpenAI-совместимых провайдеров, у пресета которых нет `baseUrl` (как в Python).
 * У Fireworks настоящий список моделей требует id аккаунта, которого Luna не знает: запрос
 * `{base}/models` не удастся, и вызывающий возьмёт `knownModels("fireworks")` — так задумано.
 */
export const OPENAI_COMPATIBLE_BASE_URLS: Readonly<Record<string, string>> = {
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  groq: "https://api.groq.com/openai/v1",
  fireworks: "https://api.fireworks.ai/inference/v1",
  together: "https://api.together.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
  mistral: "https://api.mistral.ai/v1",
  xai: "https://api.x.ai/v1",
  perplexity: "https://api.perplexity.ai/v1",
};

const nativeFetch: FetchLike = (url, init) => fetch(url, init);

/** Тело ответа, не больше {@link MAX_ANSWER} байт; больше — `null`. */
export async function readBounded(response: Response): Promise<string | null> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** GET `url` → разобранный JSON или `null` при любом сбое (Python `_safe_get_json`). */
async function safeGetJson(
  url: string,
  headers: Record<string, string>,
  fetchFn: FetchLike,
  timeoutMs: number,
): Promise<unknown> {
  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers,
      // спискам моделей переадресация не нужна: ответ 3xx — не список (иначе `x-api-key` ушёл
      // бы на чужой хост — `fetch` снимает при смене origin только `Authorization`)
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const text = await readBounded(response);
    return text === null ? null : (JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Значения `key` из элементов-объектов списка (только строки). */
const idsFrom = (items: unknown[], key: string): string[] =>
  items.flatMap((item) => (isObject(item) && typeof item[key] === "string" ? [item[key]] : []));

/** Список под ключом `field` объекта ответа, иначе `null`. */
const listField = (data: unknown, field: string): unknown[] | null =>
  isObject(data) && Array.isArray(data[field]) ? (data[field] as unknown[]) : null;

export interface ListModelsOptions {
  /** `null` — только у безключевого провайдера (Ollama, свой без ключа): без авторизации. */
  apiKey: string | null;
  /** Окружение процесса (`OLLAMA_HOST`). */
  env: Env;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Адрес из формы «Свой сервер» до сохранения провайдера. */
  inputBase?: string;
}

/** Живые модели провайдера или `null` при любом сбое. Никогда не бросает. */
export async function listModels(
  provider: string,
  spec: ProviderSpec,
  opts: ListModelsOptions,
): Promise<string[] | null> {
  const transport = opts.fetch ?? nativeFetch;
  const policy = modelPolicy(opts.env, undefined, opts.inputBase ?? spec);
  // Проверяем базу фактического URL списка, включая нативный путь Ollama.
  const fetchFn: FetchLike = policy
    ? async (url, init) => {
        const base =
          provider === "ollama"
            ? ollamaEndpoint(opts.env)?.baseUrl
            : provider === "anthropic"
              ? "https://api.anthropic.com"
              : url.slice(0, -"/models".length);
        const allowed = checkedModelBase(policy, base);
        if (new URL(url).origin !== new URL(allowed).origin)
          throw new Error("Недопустимый адрес модели");
        return directFetch(transport, url, init);
      }
    : transport;
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { apiKey } = opts;

  if (provider === "anthropic") {
    if (!apiKey) return null;
    const data = await safeGetJson(
      ANTHROPIC_MODELS_URL,
      { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION },
      fetchFn,
      timeout,
    );
    const items = listField(data, "data");
    return items === null ? null : idsFrom(items, "id");
  }

  if (provider === "google") {
    if (!apiKey) return null;
    const data = await safeGetJson(
      GOOGLE_MODELS_URL,
      { "x-goog-api-key": apiKey },
      fetchFn,
      timeout,
    );
    const items = listField(data, "models");
    if (items === null) return null;
    return idsFrom(items, "name").map((n) => (n.startsWith("models/") ? n.slice(7) : n));
  }

  if (provider === "ollama") {
    const endpoint = ollamaEndpoint(opts.env);
    if (!endpoint) return null;
    const items = listField(await safeGetJson(endpoint.tags, {}, fetchFn, timeout), "models");
    return items === null ? null : idsFrom(items, "name");
  }

  const base =
    spec.baseUrl ||
    (provider === "openai_chat"
      ? OPENAI_COMPATIBLE_BASE_URLS.openai
      : Object.hasOwn(OPENAI_COMPATIBLE_BASE_URLS, provider)
        ? OPENAI_COMPATIBLE_BASE_URLS[provider]
        : undefined);
  if (!base) return null;
  const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const data = await safeGetJson(`${base.replace(/\/+$/, "")}/models`, headers, fetchFn, timeout);
  const items = listField(data, "data");
  return items === null ? null : idsFrom(items, "id");
}
