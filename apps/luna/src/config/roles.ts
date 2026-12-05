import { ModelRoles, type Provider, ROLES, type Role, type RoleTarget } from "@luna/core";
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
): ModelRoles {
  const targets: Record<string, string> = { ...config.roles };
  if (config.fastModel) targets.fast = config.fastModel; // fastModel — псевдоним roles.fast
  const values: Partial<Record<Role, RoleTarget>> = {};
  for (const [role, target] of Object.entries(targets)) {
    if (!(ROLES as readonly string[]).includes(role)) {
      throw new LunaConfigError(
        `unknown model role '${role}' in the config; valid roles: ${ROLES.join(", ")}`,
      );
    }
    const sep = target.indexOf(":");
    const name = sep < 0 ? target : target.slice(0, sep);
    const rest = sep < 0 ? "" : target.slice(sep + 1);
    if (sep >= 0 && Object.hasOwn(registry, name)) {
      const built = buildProvider(name, rest || null, { env, registry });
      values[role as Role] = { provider: wrap(built.provider), model: built.model };
      continue;
    }
    const close =
      sep >= 0 && !MODEL_FAMILIES.has(name) ? closeMatch(name, Object.keys(registry), 0.9) : null;
    if (close) {
      throw new LunaConfigError(
        `model role '${role}': '${name}' is not a known provider; did you mean '${close}'? (write ${close}:${rest} or drop the prefix)`,
      );
    }
    values[role as Role] = target;
  }
  return new ModelRoles(values);
}
