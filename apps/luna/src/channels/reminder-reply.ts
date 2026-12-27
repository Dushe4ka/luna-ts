import { type ScheduledTask, scheduleLocal, type TurnEvent } from "@luna/protocol";

/** Только задачи текущего хода, уже отобранные шлюзом по доступу, чату и теме. */
export function reminderReply(
  created: readonly ScheduledTask[],
  events: readonly TurnEvent[],
): string | undefined {
  const [task] = created;
  if (
    created.length !== 1 ||
    !task?.turnId ||
    task.origin !== "telegram" ||
    !task.binding ||
    task.deliveryIssue ||
    task.delivery !== "telegram" ||
    task.kind !== "reminder" ||
    task.rule.type !== "once" ||
    task.state !== "active" ||
    task.revision !== 1 ||
    task.nextAt === null
  )
    return;

  // Если буфер обрезан или в ходе есть ещё действия, сохраняем общий ответ.
  const start = events[0];
  if (start?.event !== "turn_started" || start.turn_id !== task.turnId) return;
  let call: string | undefined;
  let success = false;
  for (const event of events) {
    switch (event.event) {
      case "tool_started":
        if (call !== undefined || event.name !== "schedule_task") return;
        call = event.call_id;
        break;
      case "tool_finished":
        if (success || !event.ok || event.name !== "schedule_task" || event.call_id !== call)
          return;
        success = true;
        break;
      case "notice":
        if (event.level === "error" || event.level === "warn") return;
        break;
      case "error":
      case "cancelled":
      case "approval_needed":
      case "background_done":
      case "todos":
        return;
    }
  }
  const last = events.at(-1);
  if (!success || last?.event !== "turn_done" || last.stop_reason !== "end") return;
  const { date, time } = scheduleLocal(task.nextAt, task.zone, true);
  return `Напомню здесь ${date.split("-").reverse().join(".")} в ${time}.`;
}
