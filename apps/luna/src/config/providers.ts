import {
  assertTarget,
  type FetchLike,
  GIGACHAT_AUTH_URL,
  type PluginPolicy,
  PluginPolicyError,
  PRESETS,
  type Preset,
  type Provider,
  ProviderError,
  resolveProvider,
} from "@luna/core";
import { allowsConfiguredServers, hasModelPolicy, resolvePluginPolicy } from "../plugins/policy.ts";
import { userOffline } from "./config.ts";
import { apiKeyOf, LunaConfigError, loadCredentials } from "./credentials.ts";
import { isLocalUrl, normalizeBaseUrl } from "./url.ts";

export { normalizeBaseUrl };

type Env = Record<string, string | undefined>;

export interface ProviderSpec extends Preset {
  /** Объявлен в проектном `.luna.toml`: ключ никогда не берётся из окружения. */
  project: boolean;
  /** Свой сервер понимает картинки (`[provider.custom.X] vision`); по умолчанию нет. */
  vision?: boolean;
}

const ORDER = ["anthropic", "deepseek", "openai", "google", "ollama"];
const rank = (k: string) => (ORDER.includes(k) ? ORDER.indexOf(k) : ORDER.length);

export const PROVIDERS: Readonly<Record<string, ProviderSpec>> = Object.freeze(
  Object.fromEntries(
    Object.values(PRESETS)
      .map((p, i) => [p, i] as const)
      .sort(([a, i], [b, j]) => rank(a.key) - rank(b.key) || i - j)
      .map(([p]) => [p.key, { ...p, project: false, vision: false }]),
  ),
);
export const DEFAULT_PROVIDER = "anthropic";

/** Один адрес Ollama для нативного списка и OpenAI-совместимого API, включая путь прокси. */
export function ollamaEndpoint(env: Env): { baseUrl: string; tags: string } | null {
  const host = env.OLLAMA_HOST ?? PRESETS.ollama?.baseUrl?.replace(/\/v1$/, "");
  if (!host) return null;
  try {
    const url = new URL(host);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    const root = url.origin + url.pathname.replace(/\/+$/, "");
    return { baseUrl: `${root}/v1`, tags: `${root}/api/tags` };
  } catch {
    return null;
  }
}

export const KEY_URLS: Readonly<Record<string, string>> = {
  anthropic: "https://console.anthropic.com/settings/keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  openai: "https://platform.openai.com/api-keys",
  openai_chat: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  gigachat: "https://developers.sber.ru/studio",
  yandex: "https://console.yandex.cloud",
  mistral: "https://console.mistral.ai/api-keys",
  xai: "https://console.x.ai",
  groq: "https://console.groq.com/keys",
  fireworks: "https://fireworks.ai/account/api-keys",
  together: "https://api.together.ai/settings/api-keys",
  openrouter: "https://openrouter.ai/keys",
  perplexity: "https://www.perplexity.ai/settings/api",
  cerebras: "https://cloud.cerebras.ai",
};

export const keyHint = (provider: string) =>
  Object.hasOwn(KEY_URLS, provider)
    ? `Где взять ключ: ${KEY_URLS[provider]}`
    : "Ключ выдаёт ваш провайдер";

/** Свои провайдеры + встроенные; свой никогда не перекрывает встроенного. */
export const mergeProviders = (
  custom: Record<string, ProviderSpec>,
): Record<string, ProviderSpec> => ({
  ...custom,
  ...PROVIDERS,
});

/**
 * Ключ провайдера или null. Встроенный и пользовательский: переменная окружения, затем файл.
 * Проектный (из `.luna.toml`) окружение не читает — иначе клонированный репозиторий мог бы
 * назвать GITHUB_TOKEN и отправить его на свой base_url — и берёт только ключ, сохранённый
 * для того же base_url. Безключевой провайдер файл ключей не читает вовсе.
 */
export function resolveApiKey(provider: string, spec: ProviderSpec, env: Env): string | null {
  if (!spec.envVar) return null;
  if (spec.project) {
    const data = loadCredentials(env);
    const section = Object.hasOwn(data, provider) ? data[provider] : undefined;
    if (!section || section.base_url !== normalizeBaseUrl(spec.baseUrl)) return null;
    return apiKeyOf(data, provider);
  }
  return env[spec.envVar] || apiKeyOf(loadCredentials(env), provider);
}

/** Те же базовые адреса для карточки профиля и для адаптера. */
const implicit: Record<ProviderSpec["api"], string> = {
  openai_chat: "https://api.openai.com/v1",
  openai_responses: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  google: "https://generativelanguage.googleapis.com/v1beta",
  gigachat: "https://gigachat.devices.sberbank.ru/api/v1",
};

export function modelBase(spec: ProviderSpec, env: Env) {
  if (spec.key === "ollama") return ollamaEndpoint(env)?.baseUrl;
  return spec.baseUrl ?? (Object.hasOwn(PRESETS, spec.key) ? implicit[spec.api] : undefined);
}

export function modelPolicy(
  env: Env,
  snapshot?: PluginPolicy,
  configured?: ProviderSpec | string,
): PluginPolicy | undefined {
  if (!hasModelPolicy(env)) return undefined;
  // Строка поступает только из формы «Свой сервер». У проекта и пресетов нет такого разрешения.
  const base =
    typeof configured === "string"
      ? configured
      : configured && !configured.project && !Object.hasOwn(PROVIDERS, configured.key)
        ? configured.baseUrl
        : undefined;
  if (base && allowsConfiguredServers(env))
    return { mode: "intranet", targets: { model: [normalizeBaseUrl(base)] } };
  return snapshot ?? resolvePluginPolicy({ env, offline: userOffline(env) });
}

export function checkedModelBase(policy: PluginPolicy, raw: string | undefined, gigachat = false) {
  try {
    const url = URL.parse(raw ?? "");
    if (
      !url ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      !["http:", "https:"].includes(url.protocol)
    )
      throw new PluginPolicyError("адресу модели");
    const base = url.origin + url.pathname.replace(/\/+$/, "");
    assertTarget(policy, "model", base);
    if (gigachat) assertTarget(policy, "oauth", GIGACHAT_AUTH_URL);
    return base;
  } catch (err) {
    throw new LunaConfigError((err as Error).message);
  }
}

/**
 * Адаптер и модель. Ключ передаётся адаптеру напрямую и никогда не экспортируется в
 * окружение процесса (его унаследовал бы каждый `execute`).
 */
export function buildProvider(
  provider: string,
  model: string | null,
  opts: {
    env: Env;
    policy?: PluginPolicy;
    registry?: Readonly<Record<string, ProviderSpec>>;
    fetch?: FetchLike;
  },
): { provider: Provider; model: string } {
  const registry = opts.registry ?? PROVIDERS;
  const spec = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
  if (!spec) {
    throw new LunaConfigError(
      `Unknown provider '${provider}'. Choose one of: ${Object.keys(registry).sort().join(", ")}.`,
    );
  }
  // Без своего адреса адаптер по умолчанию отправил бы запрос в публичный API.
  if (!Object.hasOwn(PRESETS, provider) && !spec.baseUrl?.trim()) {
    throw new LunaConfigError(`Custom provider '${provider}' needs base_url.`);
  }
  const ollama = provider === "ollama" ? ollamaEndpoint(opts.env) : undefined;
  if (ollama === null || (ollama && !isLocalUrl(ollama.baseUrl) && userOffline(opts.env))) {
    throw new LunaConfigError(
      "Проверьте OLLAMA_HOST. Для внутреннего DNS в офлайне настройте «Свой сервер».",
    );
  }
  const actual = Object.hasOwn(PROVIDERS, provider) ? (PROVIDERS[provider] ?? spec) : spec;
  const policy = modelPolicy(opts.env, opts.policy, actual);
  const baseUrl = policy
    ? checkedModelBase(policy, modelBase(actual, opts.env), actual.api === "gigachat")
    : ollama?.baseUrl;
  const checkUrl = (url: string) => {
    try {
      const current = modelPolicy(opts.env, undefined, actual);
      if (!current) throw new PluginPolicyError("адресу модели");
      const giga = actual.api === "gigachat";
      const base = checkedModelBase(current, baseUrl, giga);
      if (giga && url === GIGACHAT_AUTH_URL) return;
      const target = new URL(url);
      if (target.origin !== new URL(base).origin || !target.href.startsWith(`${base}/`))
        throw new PluginPolicyError("адресу модели");
    } catch (err) {
      throw new ProviderError((err as Error).message, "bad_request");
    }
  };
  const apiKey = resolveApiKey(provider, spec, opts.env);
  if (spec.envVar && !apiKey) {
    throw new LunaConfigError(
      `No API key for ${spec.key}. Run 'luna setup' to configure one, export ${spec.envVar}, or pick another provider with --provider.`,
    );
  }
  const custom = Object.hasOwn(PRESETS, provider) ? undefined : { [provider]: spec };
  try {
    return resolveProvider(provider, {
      apiKey,
      env: opts.env,
      ...(baseUrl ? { baseUrl } : {}),
      ...(policy ? { checkUrl } : {}),
      ...(model ? { model } : {}),
      ...(custom ? { custom } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  } catch (err) {
    throw new LunaConfigError((err as Error).message);
  }
}
