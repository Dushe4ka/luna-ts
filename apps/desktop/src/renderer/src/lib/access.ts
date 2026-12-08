// Уровни доступа сессии и их названия в интерфейсе (спека «Уровни доступа»).

export const ACCESS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  ask: "Спрашивать",
  edits: "Правки без спроса",
  auto: "Без спроса",
  full: "Полный доступ",
});

/** Название уровня; неизвестный показываем как есть. */
export function accessLabel(level: string): string {
  return Object.hasOwn(ACCESS_LABELS, level) ? (ACCESS_LABELS[level] as string) : level;
}
