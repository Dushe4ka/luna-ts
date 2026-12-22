import { readFileSync } from "node:fs";
import { assertNever } from "@luna/protocol";
import { LunaError } from "../errors.ts";
import { directFetch } from "../platform/direct-fetch.ts";
import { AnthropicMessages } from "./anthropic.ts";
import { caFetch, GigaChat } from "./gigachat.ts";
import { GoogleGenAI } from "./google.ts";
import { OpenAIChat } from "./openai-chat.ts";
import { OpenAIResponses } from "./openai-responses.ts";
import type { FetchLike } from "./sse.ts";
import type { Provider } from "./types.ts";

export const APIS = ["openai_chat", "openai_responses", "anthropic", "google", "gigachat"] as const;
export type Api = (typeof APIS)[number];

export interface PresetOptions {
  maxTokensField?: string;
  sendReasoning?: boolean;
  reasoningParam?: boolean;
  headers?: Record<string, string>;
}

/** Именованный провайдер: wire-API, модель по умолчанию, переменная ключа, адрес. */
export interface Preset {
  key: string;
  api: Api;
  defaultModel: string;
  envVar: string | null;
  baseUrl: string | null;
  options: PresetOptions;
}

const p = (
  key: string,
  api: Api,
  defaultModel: string,
  envVar: string | null,
  baseUrl: string | null = null,
  options: PresetOptions = {},
): Preset => ({ key, api, defaultModel, envVar, baseUrl, options });

const LIST: Preset[] = [
  p("anthropic", "anthropic", "claude-sonnet-5", "ANTHROPIC_API_KEY"),
  p("openai", "openai_responses", "gpt-6-astra", "OPENAI_API_KEY"),
  p("openai_chat", "openai_chat", "gpt-6.1-sol", "OPENAI_API_KEY", null, {
    maxTokensField: "max_completion_tokens",
  }),
  p("deepseek", "openai_chat", "deepseek-flash", "DEEPSEEK_API_KEY", "https://api.deepseek.com", {
    sendReasoning: true,
  }),
  p("google", "google", "gemini-3.1-pro-preview", "GOOGLE_API_KEY"),
  p("gigachat", "gigachat", "GigaChat-2-Max", "GIGACHAT_CREDENTIALS"),
  p(
    "yandex",
    "openai_chat",
    "yandexgpt/latest",
    "YANDEX_API_KEY",
    "https://llm.api.cloud.yandex.net/v1",
  ),
  p("ollama", "openai_chat", "qwen3-coder", null, "http://localhost:11434/v1"),
  p(
    "mistral",
    "openai_chat",
    "mistral-large-latest",
    "MISTRAL_API_KEY",
    "https://api.mistral.ai/v1",
  ),
  p("xai", "openai_chat", "grok-4.7", "XAI_API_KEY", "https://api.x.ai/v1"),
  p("groq", "openai_chat", "openai/gpt-oss-120b", "GROQ_API_KEY", "https://api.groq.com/openai/v1"),
  p(
    "fireworks",
    "openai_chat",
    "accounts/fireworks/models/qwen3p5-397b-a17b",
    "FIREWORKS_API_KEY",
    "https://api.fireworks.ai/inference/v1",
  ),
  p(
    "together",
    "openai_chat",
    "Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8",
    "TOGETHER_API_KEY",
    "https://api.together.xyz/v1",
  ),
  p(
    "openrouter",
    "openai_chat",
    "anthropic/claude-sonnet-5",
    "OPENROUTER_API_KEY",
    "https://openrouter.ai/api/v1",
  ),
  p("perplexity", "openai_chat", "sonar", "PPLX_API_KEY", "https://api.perplexity.ai"),
  p("cerebras", "openai_chat", "gpt-oss-120b", "CEREBRAS_API_KEY", "https://api.cerebras.ai/v1"),
];

export const PRESETS: Readonly<Record<string, Preset>> = Object.freeze(
  Object.fromEntries(LIST.map((x) => [x.key, x])),
);

export interface AdapterArgs {
  name: string;
  apiKey: string | null;
  baseUrl?: string;
  options?: PresetOptions;
  fetch?: FetchLike;
  checkUrl?: (url: string) => void;
  env?: Record<string, string | undefined>;
}

/** Адаптер нужного wire-API. */
export function buildAdapter(api: Api, args: AdapterArgs): Provider {
  // Проверяем каждую фактическую отправку, сохраняя TLS и подменный транспорт.
  const guarded = (transport: FetchLike | undefined): FetchLike | undefined => {
    const check = args.checkUrl;
    if (!check) return transport;
    return async (url, init) => {
      check(url);
      // Прокси окружения не входит в список разрешённых получателей.
      return directFetch(transport ?? fetch, url, init);
    };
  };
  const fetchFn = guarded(args.fetch);
  const common = {
    name: args.name,
    apiKey: args.apiKey,
    ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
    ...(fetchFn ? { fetch: fetchFn } : {}),
  };
  const o = args.options ?? {};
  switch (api) {
    case "openai_chat":
      return new OpenAIChat({
        ...common,
        ...(o.headers ? { headers: o.headers } : {}),
        ...(o.sendReasoning !== undefined ? { sendReasoning: o.sendReasoning } : {}),
        ...(o.reasoningParam !== undefined ? { reasoningParam: o.reasoningParam } : {}),
        ...(o.maxTokensField ? { maxTokensField: o.maxTokensField } : {}),
      });
    case "openai_responses":
      return new OpenAIResponses(common);
    case "anthropic":
      return new AnthropicMessages(common);
    case "google":
      return new GoogleGenAI(common);
    case "gigachat": {
      const env = args.env ?? {};
      const caPath = env.GIGACHAT_CA_BUNDLE;
      let caBundle: string | undefined;
      if (caPath) {
        try {
          caBundle = readFileSync(caPath, "utf8");
        } catch (err) {
          throw new LunaError(
            `cannot read GIGACHAT_CA_BUNDLE ${caPath}: ${(err as Error).message}`,
          );
        }
      }
      const gigaFetch = guarded(args.fetch ?? (caBundle ? caFetch(caBundle) : undefined));
      return new GigaChat({
        credentials: args.apiKey,
        name: args.name,
        ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
        ...(gigaFetch ? { fetch: gigaFetch } : {}),
        ...(env.GIGACHAT_SCOPE ? { scope: env.GIGACHAT_SCOPE } : {}),
      });
    }
    default:
      return assertNever(api, "api");
  }
}

/** Адаптер и id модели для ключа провайдера. Встроенные пресеты главнее `custom`. */
export function resolveProvider(
  key: string,
  args: {
    model?: string;
    apiKey?: string | null;
    baseUrl?: string;
    options?: PresetOptions;
    custom?: Record<string, Preset>;
    env?: Record<string, string | undefined>;
    fetch?: FetchLike;
    checkUrl?: (url: string) => void;
  },
): { provider: Provider; model: string } {
  const registry: Record<string, Preset> = { ...(args.custom ?? {}), ...PRESETS };
  const preset = Object.hasOwn(registry, key) ? registry[key] : undefined;
  if (!preset) {
    throw new LunaError(
      `Unknown provider '${key}'. Choose one of: ${Object.keys(registry).sort().join(", ")}.`,
    );
  }
  const env = args.env ?? {};
  const apiKey = args.apiKey || (preset.envVar ? env[preset.envVar] : undefined) || null;
  if (preset.envVar && !apiKey) {
    throw new LunaError(`No API key for ${key}: set ${preset.envVar} or pass api_key.`);
  }
  let model = args.model || preset.defaultModel;
  const options: PresetOptions = { ...preset.options, ...(args.options ?? {}) };
  if (preset.key === "yandex") {
    const folder = env.YANDEX_FOLDER_ID;
    if (!folder)
      throw new LunaError("Yandex AI Studio needs YANDEX_FOLDER_ID (the cloud folder id).");
    if (!model.startsWith("gpt://")) model = `gpt://${folder}/${model}`;
    options.headers = { "OpenAI-Project": folder, ...(options.headers ?? {}) };
  }
  const baseUrl = args.baseUrl || preset.baseUrl || undefined;
  const provider = buildAdapter(preset.api, {
    name: preset.key,
    apiKey,
    options,
    env,
    ...(baseUrl ? { baseUrl } : {}),
    ...(args.fetch ? { fetch: args.fetch } : {}),
    ...(args.checkUrl ? { checkUrl: args.checkUrl } : {}),
  });
  return { provider, model };
}
