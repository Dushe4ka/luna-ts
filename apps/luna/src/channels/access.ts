import { randomUUID } from "node:crypto";
import { ACCESS_LEVELS, type AccessLevel } from "@luna/core";
import { ACCESS_HINTS, ACCESS_LABELS as names, ACCESS_CHOICES as options } from "../access.ts";
import type { ChannelContext } from "./context.ts";
import { type Button, menu } from "./menu.ts";

const stale = "Настройки изменились или кнопка устарела. Откройте /access заново.";
const busy = "Чат занят. Повысить доступ можно после завершения работы.";
type Choice = (typeof options)[number];
type Ticket = { key: string; choice: Choice; confirmed: boolean; until: number };

/** Кнопки действуют только в чате и теме, где их показали. Текст от модели не меняет доступ. */
export class ChatAccess {
  private readonly tickets = new Map<string, Ticket>();

  private button(key: string, choice: Choice, label: string, confirmed = false): Button {
    const id = randomUUID().replaceAll("-", "");
    this.tickets.set(id, { key, choice, confirmed, until: Date.now() + 120_000 });
    if (this.tickets.size > 128) {
      const oldest = this.tickets.keys().next().value;
      if (oldest) this.tickets.delete(oldest);
    }
    return { label, data: `/access ${id}`, ...(choice === "full" && { style: "danger" as const }) };
  }

  async handle(ctx: ChannelContext, callback: boolean): Promise<true> {
    const { arg, state, sessionId: id, binding, routes, scope } = ctx;
    const respond = (text: string, buttons: Button[] = []) => {
      ctx.reply(text, [...buttons, menu]);
      return true as const;
    };
    const info = state.log.info(id);
    if (!info || (!scope.shared && !scope.history))
      return respond("Чаты проекта недоступны для этой привязки.");
    if (ctx.control === "ask")
      return respond(
        "Владелец ограничил эту привязку. Для общего доступа выберите «Как в Luna» на компьютере.",
      );
    const rt = await state.runtimes.get(id, info.workdir);
    const chatVersion = routes.selected(binding)?.grant.chatVersion;
    const valid = () => {
      const now = ctx.scopeFor(id);
      const selected = routes.selected(binding)?.grant;
      return (
        ctx.allowed() &&
        selected?.session === id &&
        !!chatVersion &&
        selected.chatVersion === chatVersion &&
        state.runtimes.peek(id) === rt &&
        !state.runtimes.deleting.has(id) &&
        now?.version === scope.version &&
        now.access === scope.access &&
        now.noFiles === scope.noFiles &&
        (now.shared || now.history)
      );
    };
    if (!valid()) return respond(stale);
    const before = rt.access();
    const key = JSON.stringify([
      binding,
      ctx.threadId,
      id,
      scope.version,
      chatVersion,
      ctx.control,
      before,
      rt.accessRevision,
    ]);
    const title = routes.location(binding) ?? "Этот чат";
    const show = (level: AccessLevel) => {
      const lines = [
        title,
        "Как подтверждать действия Luna?",
        "",
        ...options.map((option) => `${names[option]}. ${ACCESS_HINTS[option]}`),
      ];
      if (level === "edits") lines.push(`Сейчас · ${names.edits}. Команды требуют разрешения.`);
      return respond(
        lines.join("\n"),
        options.map((choice) =>
          this.button(key, choice, (choice === level ? "✓ " : "") + names[choice]),
        ),
      );
    };
    if (!arg) return show(before);
    const ticket = callback ? this.tickets.get(arg) : undefined;
    if (ticket) this.tickets.delete(arg);
    if (callback && (!ticket || ticket.key !== key || ticket.until <= Date.now()))
      return respond(stale);
    const choice = ticket?.choice ?? options.find((value) => value === arg);
    if (!choice) return respond("Выберите режим через /access.");
    if (choice === before) return show(before);
    const raising = ACCESS_LEVELS.indexOf(choice) > ACCESS_LEVELS.indexOf(before);
    // У «Личного» нет файлового гранта. Управление его чатами владелец
    // предоставляет только в режиме всех проектов с доступом к истории.
    const canChange =
      scope.project === null
        ? routes.mode(binding) === "all"
        : scope.access === "edit" && !scope.noFiles;
    if (!canChange) return respond("Настройки этого чата доступны только для просмотра.");
    const occupied = () =>
      rt.building ||
      rt.hasLiveTasks ||
      state.runtimes.running(id) ||
      state.runtimes.finishing.has(id) ||
      state.reviewing.has(rt.workdir) ||
      rt.session.pendingApprovals().length > 0 ||
      state.planner.reserved(id) ||
      state.log
        .channels()
        .queue(binding)
        .some((job) => job.session === id);
    if (raising && (rt.lock.locked || occupied())) return respond(busy);
    if (raising && !ticket?.confirmed) {
      const hint =
        choice === "full"
          ? "Luna сможет выполнять команды и изменять файлы за пределами проекта без запроса."
          : "Luna будет сама подтверждать обычные правки и команды.";
      return respond(`${title}\n${hint}\nРежим изменится на всех устройствах в этом чате.`, [
        this.button(key, choice, `Включить «${names[choice]}»`, true),
        { label: "Отмена", data: "/access" },
      ]);
    }
    const apply = () => {
      if (!valid() || rt.access() !== before || (ticket && ticket.until <= Date.now()))
        return respond(stale);
      if (raising && occupied()) return respond(busy);
      rt.setAccess(choice);
      state.status.refresh(id);
      return respond(`${title}\nРежим чата на всех устройствах — «${names[choice]}».`, [
        { label: "Изменить", data: "/access" },
      ]);
    };
    return raising ? rt.lock.run(async () => apply()) : apply();
  }
}
