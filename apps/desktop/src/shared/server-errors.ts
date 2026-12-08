// Тексты ошибок задач от сервера Luna по-русски. В строке статуса (`SessionStatusRow.error`)
// кода нет — только текст; сервер пишет туда свои постоянные строки (например, `INTERRUPTED`
// в apps/luna/src/server/status.ts), и они переводятся по точному совпадению, не по подстроке.
// Остальное (ошибки провайдера и т. п.) показывается как есть.

/** Запуск оборвался остановкой или падением сервера (`INTERRUPTED` сервера). */
export const SERVER_INTERRUPTED = "interrupted by a restart";

const KNOWN: Readonly<Record<string, string>> = Object.freeze({
  [SERVER_INTERRUPTED]: "Прервано перезапуском Luna",
});

/** Текст ошибки задачи для человека. */
export function taskErrorText(error: string): string {
  return Object.hasOwn(KNOWN, error) ? (KNOWN[error] as string) : error;
}
