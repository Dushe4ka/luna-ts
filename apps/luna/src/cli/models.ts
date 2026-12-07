/**
 * `luna models update`: цены моделей из открытого каталога OpenRouter в
 * `<config>/models-cache.json` (новая команда TS-версии, в Python её нет). Обновление — только
 * этой командой, при старте Luna сеть не трогается.
 */
import { join } from "node:path";
import {
  fetchOpenRouterPrices,
  LunaError,
  PRICING_CACHE_FILE,
  type PricingCache,
  serializePricingCache,
  userConfigDir,
} from "@luna/core";
import type { CliDeps } from "../cli.ts";
import { loadConfig } from "../config/config.ts";
import { writeAtomic } from "../config/files.ts";
import { OFFLINE_REFUSAL } from "../offline.ts";
import { type GroupSpec, parseGroup, usageExit } from "./args.ts";

const MODELS: GroupSpec = {
  prog: "luna models",
  usage: "usage: luna models [-h] {update} ...",
  subs: {
    update: { prog: "luna models update", usage: "usage: luna models update [-h]" },
  },
};

export async function runModels(argv: string[], deps: CliDeps): Promise<number> {
  try {
    parseGroup(MODELS, argv);
  } catch (err) {
    const code = usageExit(err, deps);
    if (code === null) throw err;
    return code;
  }
  if (loadConfig({ env: deps.env, cwd: deps.cwd }).offline) {
    deps.err(`luna: ${OFFLINE_REFUSAL}price updates are off\n`);
    return 2;
  }
  const path = join(userConfigDir(deps.env), PRICING_CACHE_FILE);
  let cache: PricingCache;
  let text: string;
  try {
    // старый кэш заменяется только целым разобранным ответом, который потом прочитается
    cache = await fetchOpenRouterPrices(deps.fetch ? { fetch: deps.fetch } : {});
    text = serializePricingCache(cache);
  } catch (err) {
    if (!(err instanceof LunaError)) throw err;
    deps.err(`error: ${err.message}\n`);
    return 1;
  }
  try {
    writeAtomic(path, text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    deps.err(`error: could not save ${path}: ${reason}\n`);
    return 1;
  }
  deps.out(`saved prices for ${Object.keys(cache.models).length} models to ${path}\n`);
  return 0;
}
