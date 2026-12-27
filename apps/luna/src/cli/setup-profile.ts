/** Настройка только пользовательского профиля. Проект в мастере никогда не участвует. */
import type { LunaClient } from "@luna/client";
import { userConfigDir } from "@luna/core";
import type { CliDeps } from "../cli.ts";
import {
  type LunaConfig,
  loadConfig,
  rememberModel,
  userOffline,
  writeConfigTable,
} from "../config/config.ts";
import {
  apiKeyOf,
  checkApiKey,
  getApiKey,
  loadCredentials,
  setApiKey,
  unsetApiKey,
} from "../config/credentials.ts";
import {
  buildProvider,
  checkedModelBase,
  DEFAULT_PROVIDER,
  mergeProviders,
  modelBase,
  modelPolicy,
  PROVIDERS,
  type ProviderSpec,
  resolveApiKey,
} from "../config/providers.ts";
import { isLocalUrl, normalizeBaseUrl } from "../config/url.ts";
import { allowsConfiguredServers } from "../plugins/policy.ts";
import { localClient } from "./wizard.ts";

type Env = CliDeps["env"];
export const profile = (env: Env, provider?: string) =>
  loadConfig({ env, cwd: userConfigDir(env), cli: { provider } });

/** Никаких URL с пользовательскими данными в интерфейсе и конфигурации. */
export function serverUrl(value: string): string | null {
  const parsed = URL.parse(value);
  if (
    !parsed ||
    !["https:", "http:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    /\s/.test(value)
  )
    return null;
  return normalizeBaseUrl(value);
}

function usableBase(spec: ProviderSpec, env: Env, offline: boolean) {
  const base = modelBase(spec, env);
  if (!base || !serverUrl(base)) return null;
  if (offline && Object.hasOwn(PROVIDERS, spec.key) && !isLocalUrl(base)) return null;
  return base;
}

export function available(spec: ProviderSpec, env: Env, offline: boolean): boolean {
  if (spec.project) return false;
  const base = usableBase(spec, env, offline);
  if (!base) return false;
  try {
    const policy = modelPolicy(env, undefined, spec);
    if (policy) checkedModelBase(policy, base, spec.api === "gigachat");
    return true;
  } catch {
    return false;
  }
}

/** Единая проверка для setup --json и запуска TUI. Политику адреса проверяет buildProvider. */
export function launchModel(config: LunaConfig, env: Env): string {
  const registry = mergeProviders(config.customProviders);
  const spec = registry[config.provider];
  if (spec && !spec.project && !usableBase(spec, env, config.offline))
    throw new Error("Проверьте адрес модели и режим сети в luna setup.");
  return buildProvider(config.provider, config.model, { env, registry }).model;
}

/** Проверка только локальных данных. Не запрашивает список моделей или генерацию. */
export function ready(config: LunaConfig, env: Env): boolean {
  try {
    launchModel(config, env);
    return true;
  } catch {
    return false;
  }
}

/** Для нового адреса нужен свободный ID, в том числе в файле ключей и окружении. */
function newServer(env: Env, registry: Record<string, ProviderSpec>): ProviderSpec {
  const credentials = loadCredentials(env);
  const reserved = new Set(Object.values(registry).map((s) => s.envVar));
  let n = 1;
  for (;;) {
    const key = n === 1 ? "local" : `local${n}`;
    const envVar = `LUNA_${key.toUpperCase()}_API_KEY`;
    n++;
    if (
      Object.hasOwn(registry, key) ||
      env[envVar] ||
      reserved.has(envVar) ||
      apiKeyOf(credentials, key)
    )
      continue;
    return {
      key,
      api: "openai_chat",
      envVar,
      baseUrl: null,
      defaultModel: "",
      options: {},
      project: false,
    };
  }
}

export interface Selection {
  provider: string;
  model: string;
}

export class Connection {
  readonly registry: Record<string, ProviderSpec>;
  readonly custom: ProviderSpec;
  spec: ProviderSpec;
  model = "";
  key = "";
  models: string[] | null = null;
  private client?: LunaClient;

  constructor(
    readonly deps: CliDeps,
    readonly config: LunaConfig,
    readonly repair: boolean,
  ) {
    const { env } = deps;
    const all = mergeProviders(config.customProviders);
    this.registry = Object.fromEntries(
      Object.entries(all).filter(([, spec]) => available(spec, env, config.offline)),
    );
    this.custom = newServer(env, all);
    this.spec = this.registry[config.provider] ?? this.custom;
    this.model = this.spec === this.custom || repair ? "" : config.model || this.spec.defaultModel;
  }

  get stored() {
    return this.spec !== this.custom && !!resolveApiKey(this.spec.key, this.spec, this.deps.env);
  }

  get needsKey() {
    return this.spec !== this.custom && !!this.spec.envVar && !this.key && !this.stored;
  }

  select(spec: ProviderSpec) {
    if (this.spec === spec) return;
    this.spec = spec;
    this.model =
      spec.key === this.config.provider
        ? this.config.model || spec.defaultModel
        : spec.defaultModel;
    this.clear();
  }

  clear() {
    this.key = "";
    this.models = null;
  }

  async close() {
    this.clear();
    await this.client?.close();
  }

  async local() {
    this.client ??= await localClient(this.deps);
    return this.client;
  }

  /** Только явное действие в форме. Черновик не записывается даже при неудаче. */
  async request(test: boolean) {
    const { spec, key, model } = this;
    const { env } = this.deps;
    const offline = userOffline(env);
    const base = modelBase(spec, env);
    if (
      !base ||
      !available(spec, env, offline) ||
      (offline && !isLocalUrl(base) && !allowsConfiguredServers(env))
    )
      return false;
    const client = await this.local();
    const request = {
      ...(spec === this.custom || (key && !Object.hasOwn(PROVIDERS, spec.key))
        ? { base_url: base }
        : { provider: spec.key }),
      ...(key ? { key } : {}),
    };
    if (test) {
      if (spec.api !== "openai_chat") return false;
      const result = await client.checkProvider({ ...request, model });
      if (!result.ok || result.error) return false;
      this.models = result.models;
      return true;
    }
    this.models = await client.providerModels(request);
    return !!this.models?.length;
  }

  async save(): Promise<Selection> {
    const {
      spec,
      model,
      key,
      config,
      deps: { env },
    } = this;
    const provider = spec.key;
    const fresh = spec === this.custom;
    if (!model || this.needsKey || !available(spec, env, userOffline(env))) throw new Error();
    if (key) checkApiKey(key);
    const target = { ...spec, envVar: fresh && !key ? null : spec.envVar };
    // Проверка самой сборки адаптера (например, YANDEX_FOLDER_ID) до первой записи.
    buildProvider(provider, model, {
      env: key && target.envVar ? { ...env, [target.envVar]: key } : env,
      registry: { [provider]: target },
    });
    const selected = { provider, model };
    const changed =
      this.repair || provider !== config.provider || model !== (config.model || spec.defaultModel);
    if (!changed && !key) return selected;
    const client = this.repair ? null : await this.local();
    const settings = await client?.getSettings();
    const current = settings?.providers.find((p) => p.name === provider);
    if (fresh) {
      if (
        current ||
        !spec.baseUrl ||
        newServer(
          env,
          mergeProviders(profile(env, this.repair ? DEFAULT_PROVIDER : undefined).customProviders),
        ).key !== provider
      )
        throw new Error();
    } else if (
      settings &&
      (!current || normalizeBaseUrl(current.base_url) !== normalizeBaseUrl(spec.baseUrl))
    ) {
      throw new Error();
    }
    const previous = key ? getApiKey(provider, env) : null;
    let created = false;
    try {
      if (fresh) {
        // PATCH /settings всегда создаёт env_var. Для безключевого сервера она запрещена.
        writeConfigTable(
          ["provider", "custom", provider],
          {
            base_url: spec.baseUrl,
            default_model: model,
            ...(key ? { env_var: spec.envVar } : {}),
          },
          env,
        );
        created = true;
      }
      if (key) {
        if (client) await client.setKey(provider, key);
        else setApiKey(provider, key, { env, registry: { [provider]: target } });
      }
      if (changed) {
        if (client) await client.patchSettings(selected);
        else rememberModel(provider, model, env);
      }
      return selected;
    } catch (error) {
      // При обрыве ответа запись могла пройти. Не откатываем применённый выбор или чужой ключ.
      const actual = profile(env, this.repair ? DEFAULT_PROVIDER : undefined);
      if (
        changed &&
        !this.repair &&
        actual.provider === provider &&
        actual.model === model &&
        (!key || getApiKey(provider, env) === key)
      )
        return selected;
      if (created && actual.customProviders[provider]?.baseUrl !== spec.baseUrl) throw error;
      if (key && getApiKey(provider, env) === key) {
        if (previous) setApiKey(provider, previous, { env, registry: { [provider]: target } });
        else unsetApiKey(provider, { env });
      }
      if (created) writeConfigTable(["provider", "custom", provider], null, env);
      throw error;
    }
  }
}
