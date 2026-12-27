/** Управление открывается по команде, без создания хода модели или фоновых таймеров. */
import { ServerError } from "@luna/client";
import { assertNever } from "@luna/protocol";
import type { ManagementName } from "../../commands/management.ts";
import { channels } from "./channels.ts";
import { type Host, localServer, UserIssue } from "./host.ts";
import { planner } from "./planner.ts";
import { profiles, projects, tasks } from "./sessions.ts";
import { settings } from "./settings.ts";

const errors: Record<string, string> = {
  session_busy: "Чат занят. Дождитесь завершения работы.",
  profile_busy: "Чат занят. Дождитесь завершения работы.",
  profile_conflict: "Профиль изменился. Повторите выбор в /profiles.",
  profile_blocked: "Проверьте подключения профиля в /settings.",
  not_a_directory: "Папка недоступна. Проверьте путь в /projects.",
  schedule_invalid: "Проверьте адрес доставки, время и права проекта.",
  schedule_conflict: "Задача или доступ изменились. Откройте /planner заново.",
};

export async function runManagement(h: Host, name: ManagementName): Promise<void> {
  if (!localServer(h.client.baseUrl)) throw new UserIssue("Нужен локальный сервер Luna.");
  try {
    switch (name) {
      case "/channels":
        return await channels(h);
      case "/settings":
      case "/network":
        return await settings(h, name === "/network");
      case "/planner":
        return await planner(h);
      case "/projects":
        return await projects(h);
      case "/profiles":
        return await profiles(h);
      case "/stop":
      case "/tasks":
      case "/approvals":
        return await tasks(h, name);
      case "/service": {
        const { serviceStatus } = await import("../../service/index.ts");
        const status = await serviceStatus({ env: h.env });
        await h.review(
          "Фоновая служба",
          [
            status,
            "",
            "Закрытие TUI через /exit сохраняет фоновый сервер.",
            "Управление в терминале · luna service install | start | stop | uninstall",
          ].join("\n"),
        );
        return;
      }
      default:
        assertNever(name, "команда управления");
    }
  } catch (error) {
    if (error instanceof UserIssue) throw error;
    const code = error instanceof ServerError ? error.code : undefined;
    throw new UserIssue(
      (code && errors[code]) ||
        `Не удалось выполнить ${name}. Проверьте состояние локального сервера в /doctor.`,
    );
  }
}
