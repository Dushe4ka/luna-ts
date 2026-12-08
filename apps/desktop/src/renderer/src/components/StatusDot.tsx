/** @jsxImportSource react */
// Точка статуса задачи. Декоративная: статус всегда дублирует текст рядом или подпись кнопки.
import type { TaskStatus } from "../state/projects.ts";

export function StatusDot({ status }: { status: TaskStatus }) {
  return <span className={`status-dot status-dot--${status}`} aria-hidden="true" />;
}
