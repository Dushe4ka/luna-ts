// Названия задач, которых сервер ещё не знает: название он ставит с началом хода, а задача,
// ждущая очереди к модели, до этого безымянна. Окно помнит первый отправленный текст задачи
// и показывает его, пока сервер не пришлёт своё.
import { useSyncExternalStore } from "react";

/** Длина названия — как у сервера (`makeTitle` ядра: 60 символов и «…»). */
const TITLE_MAX = 60;

const titles = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;

/** Название из текста: пробелы схлопнуты, длина ограничена. */
export function titleFrom(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  return chars.length <= TITLE_MAX ? clean : `${chars.slice(0, TITLE_MAX).join("")}…`;
}

/** Запомнить первый текст задачи (следующие сообщения название не меняют). */
export function rememberTitle(sessionId: string, text: string): void {
  if (titles.has(sessionId)) return;
  const title = titleFrom(text);
  if (title === "") return;
  titles.set(sessionId, title);
  version += 1;
  for (const listener of listeners) listener();
}

/** Запомненное название или `null`. */
export function pendingTitle(sessionId: string): string | null {
  return titles.get(sessionId) ?? null;
}

/** Название строки: серверное, иначе запомненное, иначе «Новая задача». */
export function displayTitle(row: { id: string; title: string }): string {
  return row.title.trim() || pendingTitle(row.id) || "Новая задача";
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Перерисовать компонент, когда запомнено новое название. */
export function usePendingTitles(): number {
  return useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );
}

/** Для тестов: забыть всё. */
export function resetPendingTitles(): void {
  titles.clear();
  version += 1;
  for (const listener of listeners) listener();
}
