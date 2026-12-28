import { parseArgs } from "node:util";
import { type LunaClient, ServerError } from "@luna/client";
import { PlannerSignal } from "@luna/protocol";
import { type CliDeps, EMIT_USAGE, placeWarnings } from "../cli.ts";
import { liveServer } from "./sessions.ts";
import { clientAt } from "./wizard.ts";

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      options: {
        session: { type: "string" },
        name: { type: "string" },
        id: { type: "string" },
        text: { type: "string", default: "" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch {
    return null;
  }
}

export async function runEmit(argv: string[], deps: CliDeps): Promise<number> {
  const usage = `usage: ${EMIT_USAGE}\n`;
  const values = parse(argv);
  if (!values) {
    deps.err(usage);
    return 2;
  }
  if (values.help) {
    deps.out(
      `${usage}Отправляет событие в указанный чат через уже запущенный локальный сервер Luna.\n` +
        "Укажите точное имя события в --name. При повторной отправке используйте тот же --id.\n" +
        "--json выводит число правил, принявших событие, в поле accepted.\n",
    );
    return 0;
  }
  const session = values.session?.trim();
  const { name, id, text } = values;
  const event = PlannerSignal.safeParse({ name, id, text });
  if (!session || session === "." || session === ".." || !event.success) {
    deps.err(usage);
    return 2;
  }

  let client: LunaClient | undefined;
  try {
    const server = (deps.liveServer ?? liveServer)(deps.env);
    if (!server || typeof server.token !== "string" || !server.token.trim()) {
      deps.err("luna emit: нет запущенного локального сервера Luna с токеном доступа.\n");
      return 1;
    }
    if (placeWarnings(deps.env, server).length) {
      deps.err("luna emit: локальный сервер Luna использует другой профиль.\n");
      return 1;
    }
    client = clientAt(deps, server);
    const accepted = await client.emitEvent(session, event.data);
    const result = values.json
      ? JSON.stringify({ accepted })
      : `Правил, принявших событие: ${accepted}`;
    deps.out(`${result}\n`);
    return 0;
  } catch (err) {
    // Тело ответа и сообщения исключений могут содержать текст события.
    const status = err instanceof ServerError ? err.status : undefined;
    deps.err(
      status && status >= 400
        ? `luna emit: сервер отклонил событие (HTTP ${status}).\n`
        : "luna emit: нет подтверждения от локального сервера Luna.\n",
    );
    return 1;
  } finally {
    await client?.close();
  }
}
