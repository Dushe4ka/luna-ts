import { fingerprint } from "./model-cache.ts";

/** В журнале D9.4 используем hex: в base64url иногда встречается префикс
 * ключа, из-за которого фильтр удалял версию из входа и записи повтора.
 * Курсор наблюдателя, дедупликация и квитанции сохраняют исходный ID. */
export function observedVersion(stamp: string): string {
  return fingerprint("observed-file", stamp);
}

/** Старые запуски и явные версии передают исходную метку файла. */
export function matchesVersion(stamp: string, expected: unknown): boolean {
  return stamp === expected || observedVersion(stamp) === expected;
}
