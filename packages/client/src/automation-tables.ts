import { AutomationTableCommand, AutomationTablePage } from "@luna/protocol";
import { AutomationError } from "./automations.ts";
import type { JsonObject } from "./sse.ts";

export type TableRequest = (
  command: AutomationTableCommand,
  signal?: AbortSignal,
) => Promise<AutomationTablePage>;

/** Использует транспорт AutomationsClient, в том числе отмену, таймаут и обработку ошибок. */
export async function requestTable(
  command: AutomationTableCommand,
  send: (body: JsonObject) => Promise<JsonObject>,
): Promise<AutomationTablePage> {
  const input = AutomationTableCommand.safeParse(command);
  if (!input.success) throw new AutomationError("Проверьте параметры таблицы.", { status: 422 });
  const page = AutomationTablePage.safeParse(await send(input.data));
  if (!page.success) throw new AutomationError("Не удалось прочитать таблицу.");
  return page.data;
}
