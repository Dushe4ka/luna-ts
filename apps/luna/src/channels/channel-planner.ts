import { randomUUID } from "node:crypto";
import { type ScheduledTask, scheduleTime } from "@luna/protocol";
import { destination } from "../extensions/schedule.ts";
import {
  eventDetails,
  semanticNotice,
  sensitiveScheduleText,
} from "../extensions/schedule-event.ts";
import type { ServerState } from "../server/app.ts";
import type { ChannelScheduleAction } from "../server/planner.ts";
import { handleAutomation } from "./automations.ts";
import type { ChannelContext } from "./context.ts";
import { safeReply } from "./files.ts";
import { automationsButton, type Button, shortTitle } from "./menu.ts";

const PAGE_TEXT_LIMIT = 3300;
const TTL = 15 * 60_000;
const states = { draft: "Черновик", active: "Включено", paused: "На паузе", done: "Выполнено" };
const filters = {
  "/planner": null,
  "/pause": "active",
  "/resume": "paused",
  "/confirm": "draft",
} as const;
const back: Button = { label: "‹ Расписания", data: "/planner" };
const expired = "Список устарел или доступ изменился. Откройте расписания заново.";
type Action = ChannelScheduleAction | "detail" | "destination" | "delete?" | "run?";
interface Callback {
  owner: string;
  command: string;
  id: string;
  revision: number;
  key: string;
  action: Action;
  expires: number;
  allowed: () => boolean;
  menu?: object | undefined;
  gatewayDraft?: boolean;
}

// Ключи одноразовые, только в памяти сервера. Ни текста, ни путей в данных кнопки.
const pending = new WeakMap<ServerState, Map<string, Callback>>();
function owner(ctx: ChannelContext) {
  return JSON.stringify([ctx.binding, ctx.sessionId, ctx.scope.version, ctx.threadId, ctx.control]);
}
function callback(
  ctx: ChannelContext,
  task: ScheduledTask,
  key: string,
  action: Action,
  label: string,
  style?: Button["style"],
  menu?: object,
): Button {
  const command =
    action === "approve"
      ? "/confirm"
      : action === "pause" || action === "resume"
        ? `/${action}`
        : "/planner";
  let cache = pending.get(ctx.state);
  if (!cache) {
    cache = new Map();
    pending.set(ctx.state, cache);
  }
  const now = Date.now();
  while (cache.size) {
    const first = cache.entries().next().value;
    if (!first || (cache.size < 512 && first[1].expires > now)) break;
    cache.delete(first[0]);
  }
  const token = randomUUID().replaceAll("-", "");
  cache.set(token, {
    menu,
    owner: owner(ctx),
    command,
    id: task.id,
    revision: task.revision,
    key,
    action,
    expires: now + TTL,
    allowed: ctx.allowed,
  });
  return {
    label,
    data: `${command} ${token}`,
    row: action === "detail" ? "browse" : "actions",
    ...(style && { style }),
  };
}

function take(ctx: ChannelContext) {
  const cache = pending.get(ctx.state);
  const item = cache?.get(ctx.arg);
  if (!cache || !item || item.command !== ctx.command || item.owner !== owner(ctx)) return;
  cache.delete(ctx.arg);
  // После отмены нельзя подтвердить действие второй кнопкой из того же сообщения.
  if (item.menu) {
    for (const [token, other] of cache) if (other.menu === item.menu) cache.delete(token);
  }
  if (item.expires > Date.now() && item.allowed()) return item;
}

function when(task: ScheduledTask) {
  const { rule, zone } = task;
  if (rule.type === "event") return eventDetails(rule);
  if (task.draftDelayMs) return `через ${task.draftDelayMs / 1000} с после подтверждения`;
  const time =
    rule.type === "cron"
      ? rule.cron
      : rule.type === "once"
        ? `${rule.date} ${scheduleTime(rule, zone)}`
        : `${rule.days.map((d) => ["вс", "пн", "вт", "ср", "чт", "пт", "сб"][d]).join(", ")} ${rule.time}`;
  return `${time} (${zone})`;
}

export function scheduleLabel(task: ScheduledTask) {
  const where =
    task.delivery === "both"
      ? "Luna и Telegram"
      : task.delivery === "local"
        ? "Luna"
        : task.delivery === "journal"
          ? "Журнал"
          : "Telegram";
  if (task.rule.type === "event") {
    const kind = task.kind === "reminder" ? "Напоминание со сводкой" : "Поручение агенту";
    return `${task.title} · ${kind} · ${where}\n${when(task)}`;
  }
  const time =
    task.rule.type === "once" && task.draftDelayMs
      ? `через ${task.draftDelayMs / 1000} с (${task.zone})`
      : when(task);
  return `${task.title} · ${time} · ${where}`;
}

/** Для кнопки id.revision перепроверяем ровно тот текст, который показал шлюз. */
export function scheduleDraft(task: ScheduledTask) {
  return [scheduleLabel(task), semanticNotice(task), task.text].filter(Boolean).join("\n");
}

function summary(task: ScheduledTask) {
  return [
    task.title,
    task.project,
    task.kind === "reminder" ? "Напоминание" : "Поручение",
    task.running ? "Выполняется" : states[task.state],
    when(task),
    destination[task.delivery ?? "local"],
  ].join(" · ");
}

export function visibleSchedule(text: string) {
  // Кавычки в описании не должны скрыть начало чувствительного поля от проверки.
  return (
    !sensitiveScheduleText(text) &&
    !sensitiveScheduleText(text.replace(/[«»]/gu, "\n")) &&
    safeReply(text) === text
  );
}

/** Оставляем место для заголовка в пределах 3400 символов safeReply. Не делим карточки. */
export function schedulePages<T extends { line: string }>(rows: T[], limit: number) {
  const pages: T[][] = [];
  let page: T[] = [];
  let length = 0;
  for (const row of rows) {
    if (page.length && (page.length >= limit || length + row.line.length > PAGE_TEXT_LIMIT)) {
      pages.push(page);
      page = [];
      length = 0;
    }
    page.push(row);
    length += row.line.length + 2;
  }
  pages.push(page);
  return pages;
}

export function schedulePaging(command: string, page: number, count: number) {
  const buttons: Button[] = [];
  if (page > 1) buttons.push({ label: "‹ Назад", data: `${command} ${page - 1}`, row: "paging" });
  if (page < count)
    buttons.push({ label: "Далее ›", data: `${command} ${page + 1}`, row: "paging" });
  return buttons;
}

function list(ctx: ChannelContext, page: number, filter: ScheduledTask["state"] | null) {
  const { state } = ctx;
  const rows = [];
  const accessByChat = new Map<string, boolean>();
  for (const task of state.log.planner().list().tasks) {
    if ((filter && task.state !== filter) || (ctx.threadId && task.sessionId !== ctx.sessionId))
      continue;
    if (!accessByChat.has(task.sessionId))
      accessByChat.set(task.sessionId, !!ctx.scopeFor(task.sessionId));
    if (!accessByChat.get(task.sessionId)) continue;
    const access = state.planner.channelAccess(ctx, task);
    if (!access) continue;
    const position: number = rows.length + 1;
    const prefix = `${position}. `;
    const text = [summary(task), semanticNotice(task)].filter(Boolean).join("\n");
    const safe = prefix.length + text.length <= PAGE_TEXT_LIMIT && visibleSchedule(text);
    const line = `${prefix}${safe ? text : "Откройте задачу в Luna на компьютере."}`;
    rows.push({ task, key: access.key, position, safe, line });
  }
  const pages = schedulePages(rows, 6);
  const current = pages[page - 1];
  if (!current) return ctx.reply(expired, [back]);
  const lines = [
    `Расписания · ${rows.length}${pages.length > 1 ? ` · ${page}/${pages.length}` : ""}`,
  ];
  const buttons: Button[] = [];
  for (const { task, key, position, safe, line } of current) {
    lines.push(line);
    if (safe)
      buttons.push(
        callback(ctx, task, key, "detail", `${position}. ${shortTitle(task.title, "Задача", 30)}`),
      );
  }
  if (!rows.length) lines.push("Нет доступных расписаний.");
  buttons.push(...schedulePaging(ctx.command, page, pages.length));
  if (!filter && state.automations && state.environment.telegram) buttons.push(automationsButton);
  if (filter) buttons.push(back);
  if (ctx.allowed()) ctx.reply(lines.join("\n\n"), buttons);
}

const results: Record<ChannelScheduleAction, string> = {
  approve: "Расписание подтверждено.",
  pause: "Расписание приостановлено.",
  resume: "Расписание возобновлено.",
  run: "Задача запущена.",
  delete: "Расписание удалено.",
  local: "Результат придёт в чат Luna.",
  telegram: "Результат придёт в Telegram.",
  both: "Результат придёт в Luna и Telegram.",
  journal: "Результат сохранится в журнале.",
};

async function open(ctx: ChannelContext, item: Callback) {
  const { state } = ctx;
  const task = state.log.planner().get(item.id);
  const access = task && state.planner.channelAccess(ctx, task);
  if (!task || !access || access.key !== item.key || task.revision !== item.revision)
    return ctx.reply(expired, [back]);
  const text = item.gatewayDraft
    ? scheduleDraft(task)
    : [summary(task), semanticNotice(task), task.text].filter(Boolean).join("\n\n");
  const onComputer = () =>
    ctx.reply("Проверьте полный текст и подтвердите действие в Luna на компьютере.", [back]);
  if (!visibleSchedule(text)) return onComputer();
  const buttons: Button[] = [];
  const menu = {};
  const add = (action: Action, label: string, style?: Button["style"]) =>
    buttons.push(callback(ctx, task, item.key, action, label, style, menu));
  const reply = (title: string) => {
    const body = `${title}\n\n${text}`;
    if (!visibleSchedule(body)) return onComputer();
    ctx.reply(body, [...buttons, back], task.sessionId);
  };
  const { action } = item;
  if (action === "detail") {
    if (!access.editable || task.running)
      return reply(task.running ? "Задача выполняется." : "Только просмотр.");
    const hostOnly =
      ctx.control === "ask" &&
      task.origin !== "telegram" &&
      task.kind !== "reminder" &&
      task.access !== "ask";
    if (!hostOnly && task.state === "draft") add("approve", "Подтвердить", "success");
    if (task.state === "active") add("pause", "Пауза");
    if (!hostOnly && task.state === "paused") add("resume", "Возобновить");
    if (!hostOnly && (task.state === "active" || task.state === "paused"))
      add("run?", "Запустить сейчас");
    if (task.state !== "done") add("destination", "Куда отправлять");
    add("delete?", "Удалить", "danger");
    if (hostOnly && task.state !== "done")
      return reply(
        "У поручения больше прав, чем у Telegram. Управляйте запуском в Luna на компьютере.",
      );
    return reply(task.origin === "telegram" ? "Из Telegram" : "Из Luna");
  }
  if (!access.editable || task.running) return ctx.reply(expired, [back]);
  if (action === "destination") {
    for (const delivery of ["telegram", "local", "both", "journal"] as const)
      if (task.delivery !== delivery && !(task.kind === "reminder" && delivery === "journal"))
        add(delivery, destination[delivery]);
    return reply("Куда отправлять результат?");
  }
  if (action === "delete?" || action === "run?") {
    if (action === "delete?") add("delete", "Удалить", "danger");
    else add("run", "Запустить", "primary");
    add("detail", "Отмена");
    return reply(action === "delete?" ? "Удалить расписание?" : "Запустить задачу сейчас?");
  }
  await state.planner.channelChange(ctx, task.id, task.revision, item.key, action);
  if (ctx.allowed() && ctx.scopeFor(task.sessionId))
    ctx.reply(results[action], [back], task.sessionId);
}

export async function plannerCommand(
  ctx: ChannelContext,
  sendMap?: (image: Uint8Array, allowed: () => boolean) => void,
): Promise<boolean> {
  if (ctx.command === "/automations" && ctx.state.automations && ctx.state.environment.telegram) {
    const result = await handleAutomation(ctx, { arg: ctx.arg });
    if (result.allowed()) {
      if (result.image) sendMap?.(result.image, result.allowed);
      ctx.reply(safeReply(result.text), result.buttons, ctx.sessionId);
    }
    return true;
  }
  if (
    (ctx.control !== "ask" && ctx.control !== "full" && ctx.control !== "session") ||
    !Object.hasOwn(filters, ctx.command)
  )
    return false;
  try {
    if (!ctx.allowed()) return true;
    const filter = filters[ctx.command as keyof typeof filters];
    if (!ctx.arg || /^[1-9]\d{0,6}$/.test(ctx.arg)) {
      list(ctx, Number(ctx.arg || 1), filter);
      return true;
    }
    let item = take(ctx);
    // Кнопки черновиков из уже отправленного ответа шлюза используют id.revision.
    // Они не дают произвольного доступа к локальным задачам или другому чату.
    if (!item && filter && /^[\da-f-]{36}\.\d+$/.test(ctx.arg)) {
      const task = ctx.state.log.planner().get(ctx.arg.split(".")[0] ?? "");
      if (
        task?.origin === "telegram" &&
        task.sessionId === ctx.sessionId &&
        task.state === filter &&
        task.binding?.threadId === ctx.threadId &&
        ctx.arg === `${task.id}.${task.revision}`
      ) {
        const access = ctx.state.planner.channelAccess(ctx, task);
        if (access)
          item = {
            owner: owner(ctx),
            command: ctx.command,
            id: task.id,
            revision: task.revision,
            key: access.key,
            action: filter === "draft" ? "approve" : "detail",
            gatewayDraft: filter === "draft",
            expires: 0,
            allowed: ctx.allowed,
          };
      }
    }
    if (item) await open(ctx, item);
    else ctx.reply(expired, [back]);
  } catch {
    if (ctx.allowed()) ctx.reply(expired, [back]);
  }
  return true;
}
