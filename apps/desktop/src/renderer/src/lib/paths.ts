// Короткая запись длинного пути для узких мест: домашняя папка — «~», середина — «…».

/** Домашняя папка в начале пути: macOS, Linux, Windows. */
const HOME = /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[/\\]|$)/u;

/**
 * Путь с многоточием в середине: «~/…/Мои проекты/сайт». Последние `keep` частей остаются
 * целиком — по ним папку и узнают; полный путь показывают в подсказке.
 */
export function shortPath(path: string, keep = 2): string {
  const sep = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const home = HOME.exec(path)?.[0];
  const rest = home === undefined ? path : `~${path.slice(home.length)}`;
  const parts = rest.split(sep);
  // голова — «~», корень («» у абсолютного пути) или диск; дальше — части папок
  const head = parts[0] ?? "";
  const tail = parts.slice(1).filter((part) => part !== "");
  if (tail.length <= keep + 1) return rest;
  return [head, "…", ...tail.slice(-keep)].join(sep);
}
