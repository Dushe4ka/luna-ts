/**
 * `/model` и `/provider` (порт `PY/luna/commands/builtin.py`: `_model_groups`,
 * `_model_options`, `_remember`, `_host`, `_need_key` и сами команды). Тексты — как в Python.
 *
 * Ключ провайдера никогда не идёт текстом команды: без ключа команда отдаёт эффект
 * `need_key`, клиент собирает ключ скрыто и шлёт его в `POST /credentials`.
 */
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { pyRepr, strip } from "@luna/core";
import type { LunaConfig } from "../config/config.ts";
import { rememberModel } from "../config/config.ts";
import { credentialsPath, LunaConfigError } from "../config/credentials.ts";
import { fallbackModels, listModels } from "../config/model-discovery.ts";
import {
  keyHint,
  mergeProviders,
  ollamaEndpoint,
  PROVIDERS,
  type ProviderSpec,
  resolveApiKey,
} from "../config/providers.ts";
import { isLocalUrl } from "../config/url.ts";
import { hasModelPolicy } from "../plugins/policy.ts";
import type { Notice, NoticeLevel } from "../turn/engine.ts";
import {
  type CommandEnv,
  type CommandResult,
  commandResult,
  type Env,
  GROUP_HEADER,
} from "./base.ts";
import { register } from "./registry.ts";

/** Сколько списков моделей запрашивается одновременно. */
export const MAX_DISCOVERY = 8;

/** Источники списков моделей (подменяются в тестах, как Python `monkeypatch`). */
export const discovery = { listModels, knownModels: fallbackModels };

const notice = (level: NoticeLevel, text: string): Notice => ({ level, text });
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Ошибка файловой системы (Python `OSError`). */
const isOsError = (err: unknown): boolean =>
  err instanceof Error && typeof (err as NodeJS.ErrnoException).code === "string";

/** Ключ провайдера или `null` (и у безключевого). */
const apiKey = (provider: string, spec: ProviderSpec, env: Env): string | null =>
  resolveApiKey(provider, spec, env);

/**
 * Модели каждого подключённого провайдера, провайдер сессии — первым.
 *
 * Подключён — есть сохранённый ключ или это безключевой адрес (Ollama, локальный свой
 * провайдер), который отвечает прямо сейчас. Списки запрашиваются параллельно (не дольше
 * 3 с каждый). Провайдер с ключом, чей API не ответил, и провайдер сессии берут встроенный
 * список.
 */
export async function modelGroups(
  cfg: LunaConfig,
  env: Env,
  scope: "current" | "all" = "all",
): Promise<Array<[string, string[]]>> {
  const registry = mergeProviders(cfg.customProviders);
  const current = cfg.provider;
  const restricted = cfg.offline || hasModelPolicy(env);
  const keys = [current, ...Object.keys(registry).filter((key) => key !== current)];
  const fetchOne = async (key: string): Promise<string[]> => {
    const spec = Object.hasOwn(registry, key) ? registry[key] : undefined;
    if (spec === undefined) return [];
    const fallback = () => discovery.knownModels(key, spec, key === current ? cfg.model : null);
    const base = key === "ollama" ? ollamaEndpoint(env)?.baseUrl : spec.baseUrl;
    if (restricted && !isLocalUrl(base ?? "")) return key === current ? fallback() : [];
    const secret = apiKey(key, spec, env);
    if (key !== current && spec.envVar && !secret) return [];
    // Открытие меню не рассылает ключи всем остальным провайдерам.
    if (scope === "current" && key !== current)
      return secret || (spec.baseUrl && !Object.hasOwn(PROVIDERS, key)) ? fallback() : [];
    const live = await discovery.listModels(key, spec, { apiKey: secret, env });
    if (!live?.length) return key === current || spec.envVar ? fallback() : [];
    return [...new Set(live)];
  };
  // не больше MAX_DISCOVERY запросов сразу (Python `ThreadPoolExecutor(max_workers=min(8, …))`)
  const lists: string[][] = new Array(keys.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < keys.length) {
      const i = next++;
      lists[i] = await fetchOne(keys[i] as string);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_DISCOVERY, keys.length) }, worker));
  // У своего сервера с корпоративным DNS нет встроенного списка. Сохраняем ручной
  // выбор первым в группе текущего провайдера даже без ответа /models.
  if (restricted && cfg.model && !lists[0]?.includes(cfg.model)) {
    lists[0] = [cfg.model, ...(lists[0] ?? [])];
  }
  return keys
    .map((key, i) => [key, lists[i] ?? []] as [string, string[]])
    .filter(([, models]) => models.length > 0);
}

/** Строки выбора: заголовок на провайдера, затем варианты `"<provider> <model>"`. */
export function modelOptions(
  cfg: LunaConfig,
  groups: ReadonlyArray<readonly [string, readonly string[]]>,
): Array<[string, string]> {
  const options: Array<[string, string]> = [];
  for (const [provider, models] of groups) {
    options.push([GROUP_HEADER, provider]);
    for (const model of models) {
      const current = provider === cfg.provider && model === cfg.model;
      options.push([`${provider} ${model}`, current ? `${model}  ✓ текущая` : model]);
    }
  }
  return options;
}

/** Запомнить выбор для следующего запуска (не вышло — предупреждение, не ошибка). */
function remember(env: CommandEnv, provider: string, model: string | null): Notice[] {
  const registry = mergeProviders(env.config().customProviders);
  const spec = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
  // провайдер из .luna.toml есть только в той папке: в другой сохранённый выбор не дал бы
  // Luna запуститься
  if (spec === undefined || spec.project) return [];
  try {
    rememberModel(provider, model, env.env);
  } catch (err) {
    if (!(err instanceof LunaConfigError) && !isOsError(err)) throw err;
    return [notice("warn", `выбор не сохранён для следующего запуска: ${errorText(err)}`)];
  }
  return [];
}

/** Хост `url` для подписи (сам URL, если хоста нет). */
export function host(url: string | null): string {
  try {
    const name = new URL(url ?? "").hostname;
    if (name) return name.startsWith("[") ? name.slice(1, -1) : name;
  } catch {
    // не URL — как Python `urlsplit(...).hostname` None
  }
  return url || "?";
}

/** Путь файла ключей для показа: `~/…` под домашним каталогом, один стиль разделителей. */
function shownPath(env: Env): string {
  const path = credentialsPath(env);
  // как Python `Path.home()`: на POSIX — `$HOME`
  const home = (process.platform !== "win32" && env.HOME) || homedir();
  const rel = relative(home, path);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return join("~", rel);
  return path;
}

/** Попросить клиента собрать ключ `provider` (никогда текстом команды). */
export function needKey(provider: string, spec: ProviderSpec, env: Env): CommandResult {
  return commandResult({
    notices: [notice("dim", `нужен ключ для ${provider} — luna config set-key ${provider}`)],
    effects: {
      need_key: {
        provider,
        // ключ проектного провайдера никогда не берётся из переменной
        env_var: spec.project ? null : spec.envVar,
        hint: spec.project ? `ключ для ${host(spec.baseUrl)}` : keyHint(provider),
        path: shownPath(env),
      },
    },
  });
}

register(
  "/model",
  "pick a model of any connected provider, or /model [provider] <name>",
  "mutate",
  async (env, arg) => {
    const cfg = env.config();
    if (!arg) {
      const current = notice(
        "dim",
        `model: ${cfg.model || "(provider default)"} (${cfg.provider})`,
      );
      const groups = await modelGroups(cfg, env.env, "current");
      if (groups.length === 0) return commandResult({ notices: [current] });
      return commandResult({
        notices: [current],
        choice: { title: "Модель", options: modelOptions(cfg, groups), resubmit: "/model {value}" },
      });
    }
    const registry = mergeProviders(cfg.customProviders);
    const space = arg.indexOf(" ");
    const first = space < 0 ? arg : arg.slice(0, space);
    const rest = space < 0 ? "" : strip(arg.slice(space + 1));
    // «/model <provider> <model>» (так шлёт выбор); одно слово — модель текущего провайдера
    const named = rest !== "" && Object.hasOwn(registry, first);
    const [provider, model] = named ? [first, rest] : [cfg.provider, arg];
    if (provider !== cfg.provider) {
      const spec = registry[provider] as ProviderSpec;
      if (spec.envVar && !apiKey(provider, spec, env.env)) return needKey(provider, spec, env.env);
    }
    try {
      if (provider === cfg.provider) await env.switchModel(model);
      else await env.switch(provider, model);
    } catch (err) {
      // неверная модель не должна ронять сессию
      return commandResult({ notices: [notice("error", `could not switch: ${errorText(err)}`)] });
    }
    const text = named ? `model → ${provider} · ${model}` : `model → ${model}`;
    const effects = named ? { model, provider } : { model };
    return commandResult({
      notices: [notice("info", text), ...remember(env, provider, model)],
      effects,
    });
  },
);

register(
  "/provider",
  "show or switch the provider (/provider <key>)",
  "mutate",
  async (env, arg) => {
    const cfg = env.config();
    const registry = mergeProviders(cfg.customProviders);
    if (!arg) {
      const current = cfg.provider;
      const ready = new Map(
        Object.entries(registry).map(([k, spec]) => [
          k,
          !spec.envVar || !!apiKey(k, spec, env.env),
        ]),
      );
      // устойчивая сортировка: внутри групп порядок реестра
      const keys = Object.keys(registry).sort(
        (a, b) => Number(!ready.get(a)) - Number(!ready.get(b)),
      );
      const options: Array<[string, string]> = keys.map((key) => {
        const spec = registry[key] as ProviderSpec;
        let label = key + (key === current ? "  ✓ текущий" : "");
        const tags: string[] = [];
        if (spec.project) tags.push(`из проекта (${host(spec.baseUrl)})`);
        if (!ready.get(key) && key !== current) tags.push("нужен ключ");
        if (tags.length > 0) label += `  · ${tags.join(" · ")}`;
        return [key, label];
      });
      const warnings = cfg.warnings.map((w) => notice("warn", w));
      return commandResult({
        notices: [notice("dim", `provider: ${current}`), ...warnings],
        choice: { title: "Провайдер", options, resubmit: "/provider {value}" },
      });
    }
    if (!Object.hasOwn(registry, arg)) {
      return commandResult({ notices: [notice("error", `unknown provider ${pyRepr(arg)}`)] });
    }
    const spec = registry[arg] as ProviderSpec;
    if (spec.envVar && !apiKey(arg, spec, env.env)) return needKey(arg, spec, env.env);
    try {
      await env.switchProvider(arg);
    } catch (err) {
      // неверный провайдер не должен ронять сессию
      return commandResult({ notices: [notice("error", `could not switch: ${errorText(err)}`)] });
    }
    return commandResult({
      notices: [notice("info", `provider → ${arg}`), ...remember(env, arg, null)],
      effects: { provider: arg },
    });
  },
);
