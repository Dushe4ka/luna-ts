import type { AccessLevel } from "../state/commands.ts";

/** Сохранённый edits отображаем как есть, без автоматической замены на auto. */
export const ACCESS_CHOICES = ["ask", "auto", "full"] as const;
export const ACCESS_LABELS: Readonly<Record<AccessLevel, string>> = Object.freeze({
  ask: "Запрашивать разрешение",
  edits: "Автоправки (старый режим)",
  auto: "Подтверждать за меня",
  full: "Полный доступ",
});

export const ACCESS_HINTS: Readonly<Record<AccessLevel, string>> = {
  ask: "Luna спросит перед правками и запуском команд.",
  auto: "Обычные правки и команды — автоматически, рискованные — с подтверждением.",
  full: "Команды и правки без запросов, включая файлы вне проекта.",
  edits: "Luna создаёт и правит файлы проекта без запроса. Для команд нужно разрешение.",
};

/** Название уровня; неизвестный показываем как есть. */
export function accessLabel(level: string): string {
  return Object.hasOwn(ACCESS_LABELS, level) ? ACCESS_LABELS[level as AccessLevel] : level;
}
