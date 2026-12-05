/**
 * `luna config path|show|set|set-key|unset-key` (порт `_run_config` из `PY/luna/cli.py`).
 *
 * Отличия от Python, ради безопасности:
 * - ключ `set-key` читается только скрыто из терминала или из stdin, никогда из argv (его
 *   видят `ps` и история оболочки); ключ в argv — ошибка usage без эха;
 * - проектный `.luna.toml` читается, только если папка уже доверенная (без вопроса); иначе —
 *   только пользовательские настройки.
 */
import { resolve } from "node:path";
import { ProjectIndex, toAbsPath, userConfigDir } from "@luna/core";
import type { CliDeps } from "../cli.ts";
import { configPath, type LunaConfig, loadConfig, setConfigValues } from "../config/config.ts";
import {
  credentialsPath,
  getApiKey,
  LunaConfigError,
  maskKey,
  setApiKey,
  unsetApiKey,
} from "../config/credentials.ts";
import { mergeProviders } from "../config/providers.ts";
import { dbPath } from "../store.ts";
import { type GroupSpec, parseGroup, type SubSpec, UsageError, usageExit } from "./args.ts";

const CONFIG: GroupSpec = {
  prog: "luna config",
  usage: "usage: luna config [-h] {path,show,set,set-key,unset-key} ...",
  subs: {
    path: { prog: "luna config path", usage: "usage: luna config path [-h]" },
    show: { prog: "luna config show", usage: "usage: luna config show [-h]" },
    set: {
      prog: "luna config set",
      usage: "usage: luna config set [-h] key value",
      required: ["key", "value"],
    },
    "set-key": {
      prog: "luna config set-key",
      usage: "usage: luna config set-key [-h] provider",
      required: ["provider"],
    },
    "unset-key": {
      prog: "luna config unset-key",
      usage: "usage: luna config unset-key [-h] provider",
      required: ["provider"],
    },
  },
};

/** Ключ из argv не принимается: текст без самих аргументов (там может быть ключ). */
const KEY_IN_ARGV =
  "the API key is never taken from the command line: run `luna config set-key PROVIDER` " +
  "and type it, or pipe it on stdin";

/** Python `str(bool)`. */
const pyBool = (value: boolean): string => (value ? "True" : "False");

/**
 * Настройки для `show` / `set-key` / `unset-key`: `.luna.toml` папки — только доверенной
 * (без вопроса); иначе каталог настроек вместо папки, как у сервера без проверки доверия.
 */
function effectiveConfig(deps: CliDeps): LunaConfig {
  const db = dbPath(deps.env);
  let trusted: { workdir: string } | null;
  try {
    const workdir = toAbsPath(resolve(deps.cwd));
    const index = new ProjectIndex(db);
    try {
      trusted = index.isTrusted(workdir) ? { workdir } : null;
    } finally {
      index.close();
    }
  } catch (err) {
    // база доверия или путь папки недоступны: `luna: …` и выход 2, а не трассировка
    throw new LunaConfigError(
      `cannot check folder trust (${db}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return loadConfig({ env: deps.env, cwd: trusted?.workdir ?? userConfigDir(deps.env) });
}

/**
 * Похоже ли значение на имя провайдера: только такое можно показать в ошибке. Список
 * разрешённого, а не признаки ключа: ключи бывают короткими и без `sk-` (`AIza…`, `gsk_…`).
 */
const PROVIDER_NAME = /^[a-z0-9_-]{1,32}$/;
const KEY_HIDDEN = "(the value looks like an API key and is not shown)";

export async function runConfig(argv: string[], deps: CliDeps): Promise<number> {
  let parsed: ReturnType<typeof parseGroup>;
  try {
    try {
      parsed = parseGroup(CONFIG, argv);
    } catch (err) {
      // решает разобранная подкоманда (`luna config -- set-key p KEY` тоже): лишние
      // аргументы `set-key` не печатаются никогда — среди них может быть ключ
      if (err instanceof UsageError && err.cmd === "set-key") {
        const sub = CONFIG.subs["set-key"] as SubSpec;
        throw new UsageError(sub.usage, sub.prog, KEY_IN_ARGV);
      }
      throw err;
    }
  } catch (err) {
    const code = usageExit(err, deps);
    if (code === null) throw err;
    return code;
  }
  const { env } = deps;
  const provider = parsed.args.provider as string;
  switch (parsed.cmd) {
    case "path":
      deps.out(`config:      ${configPath(env)}\n`);
      deps.out(`credentials: ${credentialsPath(env)}\n`);
      return 0;
    case "show": {
      const cfg = effectiveConfig(deps);
      deps.out(`provider    ${cfg.provider}\n`);
      deps.out(`model       ${cfg.model || "(provider default)"}\n`);
      deps.out(`workdir     ${cfg.workdir}\n`);
      deps.out(`yolo        ${pyBool(cfg.yolo)}\n`);
      deps.out(`splash      ${pyBool(cfg.showSplash)}\n`);
      for (const name of Object.keys(mergeProviders(cfg.customProviders))) {
        const stored = getApiKey(name, env);
        // только отпечаток: ключ целиком не печатается никогда
        if (stored) deps.out(`key.${name}   ${maskKey(stored)}\n`);
      }
      return 0;
    }
    case "set": {
      const key = parsed.args.key as string;
      const value = parsed.args.value as string;
      const path = setConfigValues({ [key]: value }, env);
      deps.out(`set ${key} = ${value}  ->  ${path}\n`);
      return 0;
    }
    case "set-key": {
      const registry = mergeProviders(effectiveConfig(deps).customProviders);
      if (!Object.hasOwn(registry, provider)) {
        // до вопроса: `set-key sk-…` без провайдера не должен показать ключ ни в вопросе,
        // ни в ошибке
        const shown = PROVIDER_NAME.test(provider) ? `'${provider}'` : KEY_HIDDEN;
        // текст — как у `setApiKey` (Python `set_api_key`)
        const names = Object.keys(registry).sort().join(", ");
        deps.err(`luna: Unknown provider ${shown}. Choose one of: ${names}.\n`);
        return 1;
      }
      const read = deps.readSecret ?? (await import("./secret.ts")).readSecret;
      const key = await read(`${provider} API key: `);
      let path: string;
      try {
        path = setApiKey(provider, key, { env, registry });
      } catch (err) {
        if (!(err instanceof LunaConfigError)) throw err;
        deps.err(`luna: ${err.message}\n`);
        return 1;
      }
      deps.out(`stored ${maskKey(key)} for ${provider}  ->  ${path}\n`);
      return 0;
    }
    default: {
      const removed = unsetApiKey(provider, { env });
      // снятый ключ — значит, это имя провайдера; иначе ключ, ошибочно набранный вместо
      // имени, не печатается
      const shown = removed || PROVIDER_NAME.test(provider) ? provider : KEY_HIDDEN;
      deps.out(removed ? `removed key for ${shown}\n` : `no stored key for ${shown}\n`);
      return 0;
    }
  }
}
