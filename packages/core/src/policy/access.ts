/** Уровни доступа агента (спека Luna Desktop, «Уровни доступа»). */
export const ACCESS_LEVELS = ["ask", "edits", "auto", "full"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

/** Правка файлов проекта, которую уровень `edits` разрешает без вопроса. */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file"]);

/** Уровень из конфига, тела запроса или команды; чужое значение — `null`. */
export function parseAccess(value: unknown): AccessLevel | null {
  return typeof value === "string" && (ACCESS_LEVELS as readonly string[]).includes(value)
    ? (value as AccessLevel)
    : null;
}
