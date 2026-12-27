import { createHash, randomUUID } from "node:crypto";
import type { MessageQueue, QueueAction, QueueItem } from "@luna/protocol";
import type { ChatScope } from "./agent.ts";
import { sensitiveText } from "./attachment.ts";
import type { ChannelContext } from "./context.ts";
import { type Button, menu, queueButton, shortTitle } from "./menu.ts";
import { type Grant, historyKey } from "./routes.ts";

const stale = "Очередь или права изменились. Откройте /queue заново.";
const sources = { desktop: "Desktop", orb: "Orb", tui: "Терминал", telegram: "Telegram" };
type Action =
  | Exclude<QueueAction, { action: "send" | "edit" | "mode" }>
  | { action: "page"; id: number }
  | { action: "editing"; id: number };
type Ticket = { key: string; action: Action; stamp: string; expires: number; confirm?: boolean };

function key(binding: string, thread: number | undefined, grant: Grant) {
  return `${historyKey(binding, grant)}:${thread ?? 0}`;
}

function current(ctx: ChannelContext) {
  const { sessionId, binding, routes, threadId } = ctx;
  if (
    !ctx.allowed() ||
    ctx.scope.binding !== binding ||
    (!ctx.scope.shared && !ctx.scope.history) ||
    ctx.state.runtimes.deleting.has(sessionId)
  )
    return;
  const grant = routes.selected(binding)?.grant;
  const scope = ctx.scopeFor(sessionId);
  if (
    !grant?.chatVersion ||
    grant.session !== sessionId ||
    !scope ||
    scope.binding !== binding ||
    scope.version !== ctx.scope.version ||
    scope.project !== ctx.scope.project ||
    scope.access !== ctx.scope.access ||
    scope.noFiles !== ctx.scope.noFiles ||
    !(scope.shared
      ? grant.chatVersion === scope.version
      : scope.history && grant.version === scope.version) ||
    routes.control(binding) !== ctx.control
  )
    return;
  return key(binding, threadId, grant);
}

export function canManageQueue(scope: ChatScope) {
  return !scope.project || (scope.access === "edit" && !scope.noFiles);
}

// Не храним текст в кнопках. Чужая правка не должна попасть под старое «Сейчас».
function stamp(queue: MessageQueue, action: Action, contextKey: (id: string) => string) {
  if (action.action === "pause" || action.action === "resume")
    return JSON.stringify([queue.paused, queue.reason, contextKey(queue.sessionId)]);
  const items = "id" in action ? queue.items.filter((item) => item.id === action.id) : queue.items;
  if (!items.length) return "";
  const hash = createHash("sha256");
  for (const item of items) {
    hash.update(`${item.id}:${item.attachments}:${item.now}:${item.content.length}:`);
    hash.update(item.content);
  }
  return hash.digest("hex");
}

function preview(item: QueueItem) {
  const text = item.content;
  if (!text) return "Без текста";
  return sensitiveText(text)
    ? "Текст скрыт. Откройте его в Luna."
    : shortTitle(text, "Текст скрыт", 180);
}

export class ChannelQueue {
  private readonly tickets = new Map<string, Ticket>();

  constructor(private readonly contextKey: (id: string) => string) {}

  clear() {
    this.tickets.clear();
  }

  private save(id: string, ticket: Ticket) {
    if (this.tickets.size >= 192) {
      const first = this.tickets.keys().next().value;
      if (first) this.tickets.delete(first);
    }
    this.tickets.set(id, ticket);
  }

  private button(
    owner: string,
    queue: MessageQueue,
    action: Action,
    label: string,
    confirm = false,
  ): Button {
    const token = randomUUID().replaceAll("-", "");
    this.save(token, {
      key: owner,
      action,
      stamp: stamp(queue, action, this.contextKey),
      expires: Date.now() + 300_000,
      confirm,
    });
    return { label, data: `/queue ${token}` };
  }

  async handle(ctx: ChannelContext, callback: boolean) {
    const owner = current(ctx);
    if (!owner) return ctx.reply("Выберите общий чат с доступом к истории в Luna.", [menu]);
    const { sessionId, state, arg } = ctx;
    const reply = (text: string, buttons: Button[] = [queueButton]) => {
      if (current(ctx) === owner) ctx.reply(text, [...buttons, menu], sessionId);
    };
    const title = ctx.routes.location(ctx.binding) ?? "Этот чат";
    let queue = state.messageQueue.snapshot(sessionId);
    if (queue.sessionId !== sessionId) return reply(stale);
    const canChange = canManageQueue(ctx.scope);
    const make = (action: Action, label: string, confirm = false) =>
      this.button(owner, queue, action, label, confirm);
    let index = 0;
    let note = "";
    if (arg) {
      const edit = callback ? null : /^edit ([1-9]\d{0,15})\s+([\s\S]+)$/.exec(arg);
      if (!edit && !callback) return reply("Выберите действие кнопкой в /queue.");
      const id = edit ? `edit:${owner}:${edit[1]}` : arg;
      const ticket = this.tickets.get(id);
      if (!ticket || ticket.key !== owner) return reply(stale);
      this.tickets.delete(id);
      const { action } = ticket;
      if (
        ticket.expires <= Date.now() ||
        !ticket.stamp ||
        stamp(queue, action, this.contextKey) !== ticket.stamp
      )
        return reply(stale);
      if ("id" in action) index = queue.items.findIndex((item) => item.id === action.id);
      if (action.action !== "page") {
        if (!canChange) return reply("Для управления очередью разрешите правки проекта в Luna.");
        if (action.action === "editing" && !edit) {
          this.save(`edit:${owner}:${action.id}`, { ...ticket, expires: Date.now() + 300_000 });
          return reply(
            `${title}\nПришлите новый текст в течение 5 минут. Вложения сохранятся.\n\n/queue edit ${action.id} Новый текст`,
          );
        }
        if ((action.action === "remove" || action.action === "clear") && !ticket.confirm) {
          const item = queue.items[index];
          const text =
            action.action === "remove" && item
              ? `Удалить сообщение из очереди?\n${preview(item)}`
              : `Удалить все сообщения из очереди этого чата (${queue.items.length})?`;
          return reply(`${title}\n${text}`, [
            {
              ...make(action, action.action === "clear" ? "Очистить очередь" : "Удалить", true),
              style: "danger",
            },
            { ...queueButton, label: "Отмена" },
          ]);
        }
        const change =
          action.action === "editing"
            ? { action: "edit" as const, id: action.id, content: edit?.[2] ?? "" }
            : action;
        try {
          queue = await state.messageQueue.act(
            sessionId,
            change,
            () =>
              current(ctx) === owner &&
              (change.action !== "resume" ||
                stamp(state.messageQueue.snapshot(sessionId), action, this.contextKey) ===
                  ticket.stamp),
          );
        } catch {
          return reply("Не удалось изменить очередь. Проверьте её состояние в /queue.");
        }
        if (queue.sessionId !== sessionId || current(ctx) !== owner) return;
        if (change.action === "now" || change.action === "resume")
          queue = state.messageQueue.snapshot(sessionId);
        if (change.action === "now") {
          note = "Сообщение отправлено на выполнение.";
          index = Math.max(
            0,
            queue.items.findIndex((item) => item.id === change.id),
          );
        }
        if (change.action === "edit") note = "Текст изменён.";
        if (change.action === "remove") note = "Сообщение удалено.";
      }
    }

    const { items, paused } = queue;
    const lines = [
      title,
      paused ? "Очередь на паузе" : items.length ? "Очередь сообщений" : "Очередь пуста",
    ];
    if (note) lines.push(note);
    if (paused && queue.reason && queue.reason !== "Очередь на паузе.")
      lines.push(shortTitle(queue.reason, "", 100));
    const buttons: Button[] = [];
    index = Math.min(index, items.length - 1);
    const item = items[index];
    if (item) {
      lines.push(
        "",
        `${index + 1} из ${items.length} · ${sources[item.source]}${item.attachments ? ` · Вложений: ${item.attachments}` : ""}`,
        preview(item),
      );
      if (item.now) lines.push("Отправка в приоритете.");
      const prev = items[index - 1],
        next = items[index + 1];
      if (prev)
        buttons.push({ ...make({ action: "page", id: prev.id }, "‹ Назад"), row: "paging" });
      if (next)
        buttons.push({ ...make({ action: "page", id: next.id }, "Дальше ›"), row: "paging" });
      if (canChange) {
        if (!item.now) {
          lines.push("«Сейчас» прервёт текущий ответ и отправит сообщение без изменений.");
          buttons.push({ ...make({ action: "now", id: item.id }, "Сейчас"), style: "primary" });
        }
        buttons.push(
          { ...make({ action: "editing", id: item.id }, "Изменить"), row: "actions" },
          { ...make({ action: "remove", id: item.id }, "Удалить"), row: "actions" },
        );
      }
    }
    if (canChange) {
      buttons.push({
        ...make({ action: paused ? "resume" : "pause" }, paused ? "Возобновить" : "Пауза"),
        row: "browse",
      });
      if (item) buttons.push({ ...make({ action: "clear" }, "Очистить"), row: "browse" });
    } else {
      lines.push("Доступно только чтение.");
    }
    reply(lines.join("\n"), buttons);
  }
}
