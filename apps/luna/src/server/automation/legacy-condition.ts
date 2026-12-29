import { type AutomationItem, EventRule } from "@luna/protocol";
import { evaluateEvents } from "../events/conditions.ts";

/** Вычисляем условие D9.3 отдельно для каждого элемента до сбора группы. */
export function matchLegacyEvent(raw: unknown, item: AutomationItem, text: unknown) {
  const rule = EventRule.parse(raw);
  const { name, path, title, removed } = item.fields;
  const label = rule.source.type === "file" ? path : rule.source.type === "web" ? title : name;
  if (typeof label !== "string" || label === "[скрыто]" || text === "[скрыто]") return false;
  const result = evaluateEvents(rule, {
    cursor: "",
    items: [
      {
        id: item.id,
        label,
        removed: removed === true,
        ...(typeof text === "string" ? { text } : {}),
      },
    ],
  });
  if (result.status === "error") throw Error("invalid_event_data");
  return result.status === "match";
}
