import {
  ModelRoles,
  type PluginPolicy,
  type Provider,
  ROLES,
  type Role,
  type RoleTarget,
} from "@luna/core";
import type { LunaConfig } from "./config.ts";
import { LunaConfigError } from "./credentials.ts";
import { buildProvider, type ProviderSpec } from "./providers.ts";

/** Семейства моделей Ollama `family:tag`, похожие на имя провайдера (llama ~ ollama). */
const MODEL_FAMILIES = new Set([
  "llama",
  "mixtral",
  "mistral",
  "qwen",
  "gemma",
  "phi",
  "codellama",
]);

/** Число совпавших символов по Ratcliff/Obershelp, как `difflib.get_matching_blocks`. */
function matchedChars(a: string, b: string): number {
  let total = 0;
  const queue: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  for (let range = queue.pop(); range; range = queue.pop()) {
    const [alo, ahi, blo, bhi] = range;
    let besti = alo;
    let bestj = blo;
    let bestk = 0;
    for (let i = alo; i < ahi; i++) {
      for (let j = blo; j < bhi; j++) {
        let k = 0;
        while (i + k < ahi && j + k < bhi && a[i + k] === b[j + k]) k++;
        if (k > bestk) [besti, bestj, bestk] = [i, j, k];
      }
    }
    if (bestk === 0) continue;
    total += bestk;
    queue.push([alo, besti, blo, bestj], [besti + bestk, ahi, bestj + bestk, bhi]);
  }
  return total;
}

/** `difflib.SequenceMatcher(None, a, b).ratio()`. */
function ratio(a: string, b: string): number {
  const size = a.length + b.length;
  return size ? (2 * matchedChars(a, b)) / size : 1;
}

/** `difflib.get_close_matches(word, candidates, n=1, cutoff)[0]` или null. */
function closeMatch(word: string, candidates: string[], cutoff: number): string | null {
  let best: string | null = null;
  let bestScore = -1;
  for (const x of candidates) {
    const score = ratio(x, word);
    if (score < cutoff) continue;
    if (score > bestScore || (score === bestScore && best !== null && x > best)) {
      [best, bestScore] = [x, score];
    }
  }
  return best;
}

/** Разбор адресатов для сборки адаптеров и предупреждений без чтения ключей. */
export function roleAssignments(
  config: Pick<LunaConfig, "roles" | "fastModel">,
  registry: Readonly<Record<string, ProviderSpec>>,
) {
  const targets: Record<string, string> = { ...config.roles };
  if (config.fastModel) targets.fast = config.fastModel;
  return Object.entries(targets).map(([role, target]) => {
    const sep = target.indexOf(":");
    const prefix = sep < 0 ? null : target.slice(0, sep);
    const provider = prefix !== null && Object.hasOwn(registry, prefix) ? prefix : null;
    return { role, target, prefix, provider, model: target.slice(sep + 1) };
  });
}

/** Для своей модели сохраняем теги вроде qwen:7b, но не опечатку в имени провайдера. */
export function roleModel(
  assignment: ReturnType<typeof roleAssignments>[number],
  registry: Readonly<Record<string, ProviderSpec>>,
): string {
  const { provider, role, target, prefix, model } = assignment;
  if (provider !== null) return model;
  const close =
    prefix !== null && !MODEL_FAMILIES.has(prefix)
      ? closeMatch(prefix, Object.keys(registry), 0.9)
      : null;
  if (close) {
    throw new LunaConfigError(
      `model role '${role}': '${prefix}' is not a known provider; did you mean '${close}'? (write ${close}:${model} or drop the prefix)`,
    );
  }
  return target;
}

/**
 * Роли моделей из конфига: "model" (тот же провайдер) или "provider:model". Неизвестная
 * роль или префикс, похожий на известного провайдера (`opnai:gpt-5`), — LunaConfigError,
 * а не молчаливый id модели. `wrap` оборачивает провайдеры ролей (общий rate gate).
 */
export function rolesFromConfig(
  config: Pick<LunaConfig, "roles" | "fastModel">,
  registry: Readonly<Record<string, ProviderSpec>>,
  env: Record<string, string | undefined>,
  wrap: (provider: Provider) => Provider = (provider) => provider,
  policy?: PluginPolicy,
): ModelRoles {
  const values: Partial<Record<Role, RoleTarget>> = {};
  for (const assignment of roleAssignments(config, registry)) {
    const { role, provider } = assignment;
    if (!(ROLES as readonly string[]).includes(role)) {
      throw new LunaConfigError(
        `unknown model role '${role}' in the config; valid roles: ${ROLES.join(", ")}`,
      );
    }
    const model = roleModel(assignment, registry);
    if (provider !== null) {
      const built = buildProvider(provider, model || null, {
        env,
        registry,
        ...(policy ? { policy } : {}),
      });
      values[role as Role] = { provider: wrap(built.provider), model: built.model };
    } else {
      values[role as Role] = model;
    }
  }
  return new ModelRoles(values);
}
