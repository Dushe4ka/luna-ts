/** Окружение дочерних процессов без секретов. */

import { fnmatchcase } from "../policy/fnmatch.ts";

/**
 * Имена переменных, которые команды `execute` по умолчанию не получают. Команда модели может
 * напечатать своё окружение (`env`), а вывод уходит в транскрипт, журнал и провайдеру — поэтому
 * ключи, токены и секреты отбрасываются. Шаблоны — `fnmatch`, сравниваются с учётом регистра
 * с именем в верхнем регистре. Пропустить конкретную переменную — `envPassthrough` песочницы.
 */
export const SECRET_ENV_PATTERNS: readonly string[] = Object.freeze([
  "*_API_KEY",
  "*_TOKEN",
  "*_SECRET",
  "*_SECRET_*",
  "*_PASSWORD",
  "*_CREDENTIALS",
  "GIGACHAT_*",
  "LUNA_SERVER_TOKEN",
]);

/** `name` подходит под один из секретных шаблонов. */
export function isSecretEnv(
  name: string,
  patterns: Iterable<string> = SECRET_ENV_PATTERNS,
): boolean {
  // Python `str.upper()`: для имён переменных окружения хватает `toUpperCase`
  const upper = name.toUpperCase();
  for (const p of patterns) if (fnmatchcase(upper, p)) return true;
  return false;
}

/** Копия `env` без секретных переменных, кроме имён из `passthrough`. */
export function scrubEnv(
  env: Record<string, string | undefined>,
  opts: { passthrough?: Iterable<string>; patterns?: Iterable<string> } = {},
): Record<string, string> {
  const keep = new Set(opts.passthrough ?? []);
  const patterns = [...(opts.patterns ?? SECRET_ENV_PATTERNS)];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (keep.has(k) || !isSecretEnv(k, patterns)) out[k] = v;
  }
  return out;
}
