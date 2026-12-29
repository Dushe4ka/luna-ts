/**
 * `GET/PATCH /settings`: настройки агента для десктоп-клиента. Пишутся в тот же
 * пользовательский `config.toml`, что и у CLI (`luna config set`), — через сервер, а не
 * правкой файла клиентом.
 *
 * Читается ТОЛЬКО пользовательский слой: `.luna.toml` проекта не участвует (настройки
 * глобальные, а сервер не привязан к папке), поэтому `cwd` для `loadConfig` — каталог
 * настроек пользователя, как у `POST /credentials`. Переменные `LUNA_*` окружения сервера
 * учитываются так же, как в `luna serve` (размер `SlotGate` считается тем же способом).
 * Ключи никогда не отдаются — только `has_key`.
 */
import { assertTarget, userConfigDir } from "@luna/core";
import {
  ProtocolError,
  type ProviderEntry,
  parseSettingsPatch,
  type Settings,
} from "@luna/protocol";
import type { Hono } from "hono";
import {
  defaultConcurrency,
  type LunaConfig,
  loadConfig,
  rememberModel,
  setConfigValues,
  userSetting,
  writeConfigTable,
} from "../config/config.ts";
import { LunaConfigError, unsetApiKey } from "../config/credentials.ts";
import { mergeProviders, PROVIDERS, resolveApiKey } from "../config/providers.ts";
import { bypassProxyFor } from "../noproxy.ts";
import { resolvePluginPolicy } from "../plugins/policy.ts";
import type { ServerState } from "./app.ts";
import { readLimits } from "./automation/capacity.ts";
import { personalDirWithSource } from "./personal.ts";
import { absolute } from "./trust.ts";

type Env = Record<string, string | undefined>;

/** Имя своего сервера: короткое, безопасное для TOML-ключа и имени переменной окружения. */
const CUSTOM_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Переменная окружения ключа своего сервера по умолчанию. */
const customEnvVar = (name: string): string =>
  `LUNA_${name.toUpperCase().replace(/-/g, "_")}_API_KEY`;

/** Пользовательский слой настроек (см. шапку файла). */
const readUser = (env: Env): LunaConfig => loadConfig({ env, cwd: userConfigDir(env) });

/** Представление настроек для клиента. */
function view(cfg: LunaConfig, env: Env): Settings {
  const registry = mergeProviders(cfg.customProviders);
  const providers: ProviderEntry[] = Object.entries(registry).map(([name, spec]) => {
    const custom = Object.hasOwn(cfg.customProviders, name) && !Object.hasOwn(PROVIDERS, name);
    return {
      name,
      kind: custom ? ("custom" as const) : ("preset" as const),
      ...(spec.baseUrl ? { base_url: spec.baseUrl } : {}),
      ...(spec.defaultModel ? { default_model: spec.defaultModel } : {}),
      ...(custom ? { vision: spec.vision === true } : {}),
      // только факт наличия ключа; значение дальше этой функции не идёт
      has_key: resolveApiKey(name, spec, env) !== null,
    };
  });
  const personal = personalDirWithSource(env);
  return {
    provider: cfg.provider,
    model: cfg.model ?? registry[cfg.provider]?.defaultModel ?? null,
    providers,
    offline: cfg.offline,
    access: cfg.access,
    automation_capacity: readLimits(env),
    max_concurrent: cfg.maxConcurrent,
    max_concurrent_effective: defaultConcurrency(cfg),
    max_cost: cfg.maxCost,
    // действующая папка «Личного» (конфиг → `LUNA_PERSONAL_DIR` → `личное хранилище Luna`)
    personal_dir: personal.dir,
    // откуда она: только `config` одинакова для любого сервера (TUI, CLI, десктоп)
    personal_dir_source: personal.source,
  };
}

const invalid = (detail: string) =>
  Response.json({ error: "invalid_setting", detail }, { status: 400 });

/** Допустимый адрес своего сервера: http(s) с хостом. */
function validUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "";
  } catch {
    return false;
  }
}

/** `GET/PATCH /settings`. */
export function settingsRoutes(app: Hono, state: ServerState): void {
  const { env } = state;
  /** Текущее состояние ответом; битый конфиг — `500 config_invalid`. */
  const current = (): { cfg: LunaConfig } | { response: Response } => {
    try {
      return { cfg: readUser(env) };
    } catch (err) {
      if (!(err instanceof LunaConfigError)) throw err;
      return {
        response: Response.json({ error: "config_invalid", detail: err.message }, { status: 500 }),
      };
    }
  };

  app.post("/settings/result", async (c) => {
    c.header("Cache-Control", "no-store");
    const got = current();
    if ("response" in got) return got.response;
    const { offline } = got.cfg;
    const body: unknown = await c.req.json().catch(() => null);
    if (
      offline ||
      !body ||
      typeof body !== "object" ||
      !("url" in body) ||
      typeof body.url !== "string"
    )
      return c.json({ allowed: false });
    const policy = resolvePluginPolicy({ env, offline });
    try {
      const url = new URL(body.url);
      if (url.protocol === "mailto:")
        return c.json({ allowed: policy.mode === "online" && !policy.targets });
      assertTarget(policy, "result", url);
      return c.json({ allowed: true });
    } catch {
      return c.json({ allowed: false });
    }
  });

  app.get("/settings", (c) => {
    const got = current();
    if ("response" in got) return got.response;
    return c.json(view(got.cfg, env));
  });

  app.patch("/settings", async (c) => {
    const raw = await c.req.json().catch(() => null);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return c.json({ error: "bad_request" }, 400);
    }
    let patch: ReturnType<typeof parseSettingsPatch>;
    try {
      patch = parseSettingsPatch(raw);
    } catch (err) {
      if (err instanceof ProtocolError) return invalid(err.message);
      throw err;
    }
    if (patch.access === "full" && patch.confirm_full !== true) {
      return c.json({ error: "confirm_full_required" }, 400);
    }

    const got = current();
    if ("response" in got) return got.response;
    const before = got.cfg;

    // 1) вся проверка — до первой записи: клиент не должен увидеть «половину» правки
    if (patch.personal_dir !== undefined && !absolute(patch.personal_dir)) {
      return invalid("personal_dir must be an absolute path");
    }
    if (patch.max_cost != null && !(patch.max_cost >= 0)) {
      return invalid("[agent] max_cost must be a number >= 0");
    }
    if (patch.model !== undefined && !patch.model.trim()) return invalid("model must not be empty");
    const custom = patch.custom;
    const removed = new Set<string>();
    const added = new Set<string>();
    if (custom) {
      if (!CUSTOM_NAME.test(custom.name)) {
        return invalid(`Custom provider name must match ${CUSTOM_NAME.source}`);
      }
      if (Object.hasOwn(PROVIDERS, custom.name)) {
        return invalid(`Custom provider name ${custom.name} is a built-in provider`);
      }
      if ("remove" in custom) {
        if (!Object.hasOwn(before.customProviders, custom.name)) {
          return invalid(`Unknown custom provider ${custom.name}`);
        }
        removed.add(custom.name);
      } else {
        if (!validUrl(custom.base_url)) return invalid("base_url must be an http(s) URL");
        if (custom.default_model !== undefined && !custom.default_model.trim()) {
          return invalid("default_model must not be empty");
        }
        if (!Object.hasOwn(before.customProviders, custom.name)) {
          // `a-b` и `a_b` дают одну переменную ключа: второй сервер получил бы чужой ключ
          const envVar = customEnvVar(custom.name);
          for (const [other, spec] of Object.entries(mergeProviders(before.customProviders))) {
            if (spec.envVar === envVar) {
              return invalid(
                `Custom provider ${custom.name} would use the key variable ${envVar}, ` +
                  `which provider ${other} already uses; pick another name`,
              );
            }
          }
        }
        added.add(custom.name);
      }
    }
    const known = new Set([...Object.keys(mergeProviders(before.customProviders)), ...added]);
    for (const name of removed) known.delete(name);
    const target = patch.provider ?? before.provider;
    if (!known.has(target)) return invalid(`Unknown provider '${target}'`);

    // 2) запись: сначала скаляры (`setConfigValues` проверяет значения до записи), затем свой
    // сервер, затем провайдер/модель, которые на него могут ссылаться
    const updates: Record<string, string> = {};
    const unset: string[] = [];
    if (patch.offline !== undefined) updates["network.offline"] = String(patch.offline);
    if (patch.access !== undefined) updates["agent.access"] = patch.access;
    if (patch.personal_dir !== undefined) updates["personal.dir"] = patch.personal_dir;
    if (patch.max_concurrent === null) unset.push("model.max_concurrent");
    else if (patch.max_concurrent !== undefined) {
      updates["model.max_concurrent"] = String(patch.max_concurrent);
    }
    if (patch.max_cost === null) unset.push("agent.max_cost");
    else if (patch.max_cost !== undefined) updates["agent.max_cost"] = String(patch.max_cost);

    let wrote = false;
    try {
      if (Object.keys(updates).length > 0 || unset.length > 0) {
        setConfigValues(updates, env, unset);
        wrote = true;
      }
      if (patch.automation_capacity) {
        writeConfigTable(["automations", "capacity"], { ...patch.automation_capacity }, env);
        wrote = true;
        state.planner.configureCapacity(state, patch.automation_capacity);
      }
      if (custom) {
        if ("remove" in custom) {
          writeConfigTable(["provider", "custom", custom.name], null, env);
          // ключ уходит вместе с сервером: иначе новый сервер с тем же именем и другим адресом
          // отправил бы старый ключ чужому хосту
          unsetApiKey(custom.name, { env });
        } else {
          const existing = userSetting(`provider.custom.${custom.name}`, env);
          const old =
            typeof existing === "object" && existing !== null && !Array.isArray(existing)
              ? (existing as Record<string, unknown>)
              : {};
          writeConfigTable(
            ["provider", "custom", custom.name],
            {
              ...old,
              base_url: custom.base_url.trim(),
              ...(custom.default_model !== undefined
                ? { default_model: custom.default_model }
                : {}),
              ...(custom.vision !== undefined ? { vision: custom.vision } : {}),
              // без env_var ключ такого сервера не сохранить через `POST /credentials`
              env_var:
                typeof old.env_var === "string" && old.env_var
                  ? old.env_var
                  : customEnvVar(custom.name),
            },
            env,
          );
        }
        if (!("remove" in custom)) bypassProxyFor(custom.base_url.trim(), env);
        wrote = true;
      }
      // удалённый выбранный сервер заменяется провайдером из патча (проверено выше)
      if (patch.provider !== undefined && patch.provider !== before.provider) {
        rememberModel(patch.provider, patch.model ?? null, env);
        wrote = true;
      } else if (patch.model !== undefined) {
        setConfigValues({ "model.name": patch.model.trim() }, env);
        wrote = true;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // реальное состояние файла после сбоя (не догадки клиента); нечитаемый — `null`
      let fresh: LunaConfig | null = null;
      try {
        fresh = readUser(env);
      } catch {
        fresh = null;
      }
      if (wrote) finish(state, fresh, before.offline);
      // ничего не записано и причина — само значение: обычная ошибка проверки
      if (!wrote && err instanceof LunaConfigError) return invalid(message);
      // запись оборвалась на середине: клиенту — реальное состояние файла, а не его догадки
      return c.json(
        {
          error: "write_failed",
          detail: message,
          settings: fresh === null ? null : view(fresh, env),
        },
        500,
      );
    }
    const after = current();
    if ("response" in after) {
      finish(state, null, before.offline);
      return after.response;
    }
    finish(state, after.cfg, before.offline);
    return c.json(view(after.cfg, env));
  });
}

/** После записи: пересчитать предел запросов к модели и сообщить клиентам. */
function finish(state: ServerState, cfg: LunaConfig | null, wasOffline: boolean): void {
  // При отключённой сети web_search не включён в схему. Обновляем её
  // перед следующим ходом, сохраняя текущий ход и историю.
  if (wasOffline && cfg && !cfg.offline) {
    for (const runtime of state.runtimes.all()) runtime.invalidateExtensions();
  }
  state.channels.refresh();
  if (cfg !== null) state.slots?.setSize(defaultConcurrency(cfg));
  state.status.publish({ event: "settings_changed" });
}
