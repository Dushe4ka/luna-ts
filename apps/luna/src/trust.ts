/**
 * Доверие к папке проекта — один хелпер для CLI и сервера.
 *
 * - {@link isTrusted}: короткая проверка CLI (`luna config`, `luna mcp`, `luna agents`) —
 *   открыть базу, спросить, закрыть; база недоступна — {@link LunaConfigError}
 *   (`luna: …` и выход 2, а не молчаливое «не доверена» и не трассировка).
 * - {@link trustedBy}: проверка через долгоживущий индекс сервера; любая ошибка — не
 *   доверена (fail closed).
 */
import { ProjectIndex, toAbsPath } from "@luna/core";
import { LunaConfigError } from "./config/credentials.ts";
import { dbPath } from "./store.ts";

type Env = Record<string, string | undefined>;

/** Папка не доверенная, а спросить нельзя (Python `luna run --background`). */
export const NOT_TRUSTED_MESSAGE =
  "luna: this folder is not trusted yet; open it once with `luna` and confirm";

/** Доверенная ли папка (без вопроса); база или путь папки недоступны — `LunaConfigError`. */
export function isTrusted(workdir: string, env: Env): boolean {
  const db = dbPath(env);
  try {
    const index = new ProjectIndex(db);
    try {
      const failure = index.openFailure;
      if (failure !== null) throw new Error(failure);
      return index.isTrusted(toAbsPath(workdir));
    } finally {
      index.close();
    }
  } catch (err) {
    throw new LunaConfigError(
      `cannot check folder trust (${db}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Доверена ли папка по открытому индексу; ошибка (путь, база) — `false`. */
export function trustedBy(index: ProjectIndex, workdir: string): boolean {
  try {
    return index.isTrusted(toAbsPath(workdir));
  } catch {
    return false;
  }
}
