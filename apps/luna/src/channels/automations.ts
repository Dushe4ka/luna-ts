import { createHash } from "node:crypto";
import { AutomationItem, type AutomationVersion } from "@luna/protocol";
import { sensitiveScheduleText } from "../extensions/schedule-event.ts";
import type { ServerState } from "../server/app.ts";
import { automationChatRecipient } from "../server/automation/scope.ts";
import { automationInbox, automationSource } from "../server/automation/sources.ts";
import {
  channelAccess,
  findAll,
  preview,
  reviewOf,
  runPage,
  service,
  statistics,
} from "../server/automation/suggestions.ts";
import {
  subscriptionOwner,
  subscriptionScope,
  telegramSource,
} from "../server/automation/telegram-subscriptions.ts";
import type { ChannelPlannerContext } from "../server/planner-delivery.ts";
import {
  type ApprovalChoice,
  approvalEdit,
  approvalEntry,
  approvalMenu,
} from "./automation-approval.ts";
import { renderMap } from "./automation-map.ts";
import type { ChannelContext } from "./context.ts";
import { safeReply } from "./files.ts";
import { type Button, shortTitle } from "./menu.ts";
import type { TelegramEvent } from "./telegram.ts";

export type ChannelAction = { arg: string };
export type ChannelReply = {
  text: string;
  buttons: Button[];
  image?: Uint8Array;
  allowed: () => boolean;
};
type Action =
  | "approval"
  | "approvals"
  | "detail"
  | "continueRun"
  | "pauseRun"
  | "cancelRun"
  | "retry"
  | "chat"
  | "only"
  | "off"
  | "open"
  | "preview"
  | "map"
  | "history"
  | "run?"
  | "run"
  | "publish"
  | "pause"
  | "resume"
  | "archive?"
  | "archive"
  | "rollback";
type Ticket = {
  action: Action;
  telegramRevision?: string;
  approval?: ApprovalChoice;
  run?: { id: string; status: string };
  menu: object;
  owner: string;
  expires: number;
  allowed: () => boolean;
  id: string;
  stamp: string;
  page: number;
};
const cache = new WeakMap<ServerState, Map<string, Ticket>>();
const back = { label: "‹ Автоматизации", data: "/automations" };
const changed = "Выбор устарел или доступ изменился. Откройте список заново.";
function visible(text: string) {
  return (
    !sensitiveScheduleText(text) && !/[\\/\p{Cc}\p{Cf}]/u.test(text) && text === safeReply(text)
  );
}
// Не переносим локальные пути, содержимое блоков и скрытые адреса в Telegram.
// Пока исполнитель не проверяет привязку перед файловым эффектом, такие схемы открываются только локально.
function card(content: AutomationVersion, reviewTelegram = false) {
  if (content.dependencies.length || content.permissions.length || content.settings.profileId)
    return;
  const lines: string[] = [];
  for (const node of content.graph.nodes) {
    const { type, config } = node;
    if (Object.keys(node.inputs).length || node.version !== 1) return;
    if (type === "manual") lines.push("Вручную");
    else if (
      type === "notify" &&
      ((config.target ?? "chat") === "chat" || (reviewTelegram && config.target === "telegram")) &&
      typeof config.text === "string" &&
      visible(config.text)
    )
      lines.push(`${config.target === "telegram" ? "В Telegram" : "В чат Luna"} · ${config.text}`);
    else if (type === "interval" || type === "delay")
      lines.push(`${(type === "interval" ? "Каждые " : "Через ") + Number(config.seconds)} с`);
    else if (
      type === "schedule" &&
      config.rule &&
      typeof config.rule === "object" &&
      !Array.isArray(config.rule) &&
      "type" in config.rule &&
      config.rule.type !== "event" &&
      !sensitiveScheduleText(JSON.stringify(config.rule))
    )
      lines.push(`Расписание · ${JSON.stringify(config.rule)}`);
    else if (type === "signal" && typeof config.name === "string" && visible(config.name))
      lines.push(`Сигнал · ${config.name}`);
    else return;
  }
  const labels = content.graph.nodes.map((n) => n.nodeId);
  const links = content.graph.edges.map(
    (e) => `${labels.indexOf(e.from.nodeId) + 1} → ${labels.indexOf(e.to.nodeId) + 1}`,
  );
  const text = [
    JSON.stringify(content.settings) === "{}" ? "" : JSON.stringify(content.settings),
    ...lines.map((line, i) => `${i + 1}. ${line}`),
    links.join(", "),
  ]
    .filter(Boolean)
    .join("\n");
  if (text.length <= 1200 && !sensitiveScheduleText(text) && safeReply(text) === text) return text;
}
export async function handleAutomation(
  ctx: ChannelContext,
  { arg }: ChannelAction,
): Promise<ChannelReply> {
  const { sessionId, state } = ctx;
  const grant = channelAccess(ctx);
  const allowed = () => !!grant && channelAccess(ctx)?.key === grant.key;
  const reply = (text: string, buttons: Button[] = [back]): ChannelReply => ({
    text,
    buttons,
    allowed,
  });
  if (!grant) return reply("");
  const access = { state, sessionId, channel: ctx, grantKey: grant.key, allowed };
  const owner = JSON.stringify([sessionId, ctx.binding, grant.key, ctx.threadId]);
  const menu = {};
  const tickets = cache.get(state) ?? new Map<string, Ticket>();
  for (const [token, ticket] of tickets) if (ticket.expires <= Date.now()) tickets.delete(token);
  cache.set(state, tickets);
  try {
    const api = service(access);
    function button(
      id: string,
      stamp: string,
      action: Action,
      label: string,
      page = 0,
      run?: Ticket["run"],
      approval?: ApprovalChoice,
      telegramRevision?: string,
    ): Button {
      const token = crypto.randomUUID();
      const oldest = tickets.keys().next().value;
      if (tickets.size >= 512 && oldest) tickets.delete(oldest);
      tickets.set(token, {
        id,
        stamp,
        action,
        owner,
        menu,
        page,
        allowed,
        ...(run && { run }),
        ...(approval && { approval }),
        ...(telegramRevision && { telegramRevision }),
        expires: Date.now() + 120000,
      });
      return { label, data: `/automations ${token}` };
    }
    const telegram = { ctx, key: grant.key };
    const approvalButton = (choice: ApprovalChoice, label: string) =>
      button(choice.automationId, choice.requestId, "approval", label, 0, undefined, choice);
    function read(id: string) {
      const current = api.get(sessionId, id);
      const { definition: d, draft } = current;
      const permission = state.log.automations().grant(sessionId, id, d.currentVersion);
      if (d.currentVersion && !permission) throw Error("revoked");
      return {
        ...current,
        stamp: JSON.stringify([
          permission?.id,
          permission?.revision,
          d.revision,
          d.currentVersion,
          draft?.draftId,
          draft?.revision,
          d.state,
          state.log
            .channels()
            .workflowSubscriptions(owner, sessionId)
            .find((row) => row.automation === id)?.revision,
        ]),
      };
    }
    if (!arg || /^[1-9]\d{0,5}$/.test(arg)) {
      const page = Number(arg || 1);
      const items = findAll(access);
      const buttons = items
        .slice((page - 1) * 6, page * 6)
        .map(({ automationId: id, title }, i) =>
          button(
            id,
            read(id).stamp,
            "open",
            `${(page - 1) * 6 + i + 1}. ${visible(title) ? shortTitle(title, "Схема", 32) : "Схема"}`,
          ),
        );
      if (page > 1) buttons.push({ label: "‹ Назад", data: `/automations ${page - 1}` });
      if (items.length > page * 6)
        buttons.push({ label: "Дальше ›", data: `/automations ${page + 1}` });
      if (grant.editable && page === 1 && api.execution.approvals.telegramQueue(telegram, 1).length)
        buttons.unshift(button("", "", "approvals", "На согласовании"));
      return reply(
        `Автоматизации чата · ${items.length}\nЧтобы создать или изменить схему, опишите задачу в чате.`,
        [...buttons, { label: "‹ Расписания", data: "/planner" }],
      );
    }
    const input = approvalEdit(arg);
    const ticket = tickets.get(input?.token ?? arg);
    if (!ticket || ticket.owner !== owner || !!input !== (ticket.approval?.action === "fill"))
      return reply(changed);
    for (const [token, value] of tickets) if (value.menu === ticket.menu) tickets.delete(token);
    if (!ticket.allowed() || ticket.expires <= Date.now()) return reply(changed);
    const { id, action, stamp, page } = ticket;
    if (action === "approvals") {
      const requests = service(access, true).execution.approvals.telegramQueue(telegram);
      const buttons = requests
        .slice(page, page + 6)
        .map(({ request, title }, index) =>
          approvalButton(
            approvalEntry(request),
            shortTitle(
              `${page + index + 1}. ${title && visible(title) ? title : "Сценарий"} · ${visible(request.prompt) ? request.prompt : "Открыть на компьютере"}`,
              "Запрос",
            ),
          ),
        );
      if (page) buttons.push(button("", "", "approvals", "‹ Назад", page - 6));
      if (requests.length > page + 6)
        buttons.push(button("", "", "approvals", "Дальше ›", page + 6));
      return reply(`Запросы владельцу · ${requests.length}`, [...buttons, back]);
    }
    if (action === "approval" && ticket.approval) {
      const result = approvalMenu(
        service(access, true).execution.approvals,
        telegram,
        ticket.approval,
        input?.value,
        visible,
        approvalButton,
      );
      return reply(result.text, result.buttons);
    }
    const { definition: d, draft, published, stamp: current } = read(id);
    if (current !== stamp || d.state === "archived") return reply(changed);
    const content = draft?.content ?? published;
    if (!content) return reply(changed);
    const add = (a: Action, label: string, p = 0) => button(id, stamp, a, label, p);
    const title = draft?.title ?? d.title;
    const heading = `${visible(title) ? title : "Схема"} · v${d.currentVersion}${draft ? ` · черновик ${draft.revision}` : ""}`;
    const validation =
      draft && grant.editable && (action === "open" || action === "publish")
        ? api.validate(sessionId, draft.draftId, reviewOf(draft))
        : undefined;
    const delivery = validation?.telegram;
    const detail = card(content, !!delivery);
    const live = published && card(published);
    const open = add("open", "‹ К схеме");
    if (action === "map")
      return { ...reply(heading, [open]), image: await renderMap(content.graph) };
    if (ticket.run) {
      const run = api.execution.runs.run(ticket.run.id);
      if (
        !run ||
        run.sessionId !== sessionId ||
        run.automationId !== id ||
        run.status !== ticket.run.status ||
        (run.finishedAt !== null && run.finishedAt < Date.now() - 90 * 86400000)
      )
        return reply(changed);
      const { runId, version } = run;
      const store = state.log.automations();
      const authorization = store.grant(sessionId, id, version);
      if (
        !authorization ||
        authorization.id !== run.grantId ||
        authorization.revision !== run.grantRevision
      )
        return reply(changed);
      const runContent = store.version(sessionId, id, version)?.content;
      if (!runContent) return reply(changed);
      const failures = state.log.automationHistory().records({
        sessionId,
        automationId: id,
        runId,
        status: "failed",
        limit: 6,
        authorize: (r) => r.grantId === run.grantId && r.grantRevision === run.grantRevision,
      }).items;
      const buttons = [add("history", "‹ К истории", page)];
      const eligible = grant.editable && version === d.currentVersion && !!card(runContent);
      if (action === "detail") {
        if (eligible && run.finishedAt === null) {
          const paused = run.status === "paused";
          buttons.push(
            button(
              id,
              stamp,
              paused ? "continueRun" : "pauseRun",
              paused ? "Продолжить запуск" : "Пауза запуска",
              page,
              ticket.run,
            ),
            button(id, stamp, "cancelRun", "Отменить запуск", page, ticket.run),
          );
        }
        if (eligible && failures.length === 1 && failures[0]?.replay && failures[0]?.input)
          buttons.push(button(id, stamp, "retry", "Повторить сбойный шаг", page, ticket.run));
        return reply(
          [
            `Запуск v${version} · ${run.status}`,
            `Шагов · ${run.total} · Успешно · ${run.succeeded} · Ошибок · ${run.failed}`,
            ...failures.map(
              (f) =>
                `Шаг ${runContent.graph.nodes.findIndex((n) => n.nodeId === f.nodeId) + 1} · попытка ${f.attempt} · ${f.error && /^[a-z_]{1,48}$/.test(f.error) ? f.error : "Проверьте журнал в Luna"}`,
            ),
          ].join("\n"),
          buttons,
        );
      }
      if (!eligible) return reply(changed);
      const { AutomationDebug } = await import("../server/automation/debug.ts");
      const current = () => {
        const currentGrant = store.grant(sessionId, id, version);
        return (
          !!service(access, true) &&
          read(id).stamp === stamp &&
          api.execution.runs.run(runId)?.status === run.status &&
          currentGrant?.id === run.grantId &&
          currentGrant.revision === run.grantRevision
        );
      };
      const debug = new AutomationDebug({
        log: state.log,
        runs: api.execution.runs,
        runner: api.execution.runner,
        changed: () => {
          api.events.append(sessionId, id, "run");
          api.execution.wakeReady();
          api.execution.arm();
        },
      });
      try {
        const operation =
          action === "pauseRun"
            ? "pause"
            : action === "continueRun"
              ? "resume"
              : action === "cancelRun"
                ? "cancel"
                : "retry";
        const retry =
          operation === "retry" ? { items: [AutomationItem.parse(failures[0]?.input)] } : {};
        const result = debug.control(
          { runId, version, action: operation, ...retry },
          {
            sessionId,
            automationId: id,
            version,
            grantId: run.grantId,
            grantRevision: run.grantRevision,
            content: runContent,
            now: Date.now,
            active: current,
          },
        );
        return reply(`Состояние запуска · ${result.status}`, buttons);
      } finally {
        debug.stop();
      }
    }
    if (action === "history") {
      const { items: runs, next } = runPage(access, id, page);
      const stats = statistics(access, id);
      const lines = runs.map((r) => `v${r.version} · ${r.status}`);
      const buttons = runs.map((r, i) =>
        button(id, stamp, "detail", `Запуск ${i + 1} · v${r.version}`, page, {
          id: r.runId,
          status: r.status,
        }),
      );
      buttons.push(open);
      if (page) buttons.push(add("history", "‹ К началу"));
      if (next) buttons.push(add("history", "Дальше ›", next));
      return reply(
        [
          heading,
          `Успешно · ${stats.ok} из ${stats.runs} · Токены · ${stats.tokens} · Расход · ${stats.cost ?? "неизвестен"}`,
          `На странице · ${runs.length}`,
          ...lines,
        ].join("\n"),
        buttons,
      );
    }
    if (action === "preview") {
      const { validation: result, steps } = await preview(access, id);
      return reply(
        result.valid
          ? `Проба без реальных действий · шагов ${steps}.`
          : `Проверьте блоки · ${result.issues.map((i) => i.code).join(", ")}`,
        [open],
      );
    }
    const manual =
      live &&
      published?.graph.nodes.filter((n) => n.type === "manual").length === 1 &&
      published.graph.nodes.every((n) => n.type === "manual" || n.type === "notify");
    if (action === "open") {
      const buttons = [
        add("map", "Схема SVG"),
        add("preview", "Проверить"),
        add("history", "История"),
      ];
      const recipients = delivery?.recipients.every(visible)
        ? `Уведомления в Telegram · ${delivery.recipients.join(", ")}`
        : "";
      const body = [
        heading,
        recipients,
        draft && live ? `Действующая версия\n${live}` : "",
        draft ? "Предложение" : "",
        detail || "Подробности доступны на компьютере.",
        published && live && telegramSource(published)
          ? "Подписка передаёт новые сообщения и вложения из этой беседы выбранной версии. Команды исключены."
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      const canPublish =
        draft &&
        detail &&
        (!published || live) &&
        validation?.valid &&
        (delivery ? recipients && safeReply(body) === body : api.validation(content).valid);
      if (grant.editable) {
        if (canPublish)
          buttons.push(
            button(
              id,
              stamp,
              "publish",
              "Включить черновик",
              0,
              undefined,
              undefined,
              delivery?.revision,
            ),
          );
        if (published) {
          if (d.state === "active" && live && telegramSource(published)) {
            buttons.push(
              add("chat", "В чат и схему"),
              add("only", "Только в схему"),
              add("off", "Отключить подписку"),
            );
          }
          if (d.state === "active") buttons.push(add("pause", "Пауза"));
          if (d.state === "paused" && live) buttons.push(add("resume", "Продолжить"));
          if (manual) buttons.push(add("run?", "Запустить…"));
          if (d.currentVersion > 1 && !draft)
            buttons.push(add("rollback", `Вернуть v${d.currentVersion - 1} в черновик`));
          buttons.push(add("archive?", "Удалить…"));
        }
      }
      if (
        !canPublish &&
        (delivery ||
          (draft &&
            content.graph.nodes.some((n) => n.type === "notify" && n.config.target === "telegram")))
      ) {
        const hint =
          "Проверьте получателей Telegram и подтвердите публикацию вручную в Luna Desktop.";
        const message = `${body}\n${hint}`;
        return reply(safeReply(message) === message ? message : hint, [...buttons, back]);
      }
      return reply(body, [...buttons, back]);
    }
    service(access, true);
    if (action === "chat" || action === "only" || action === "off") {
      if (!published || !live || !telegramSource(published) || d.state !== "active")
        return reply(changed);
      state.log.channels().setWorkflowSubscription(owner, sessionId, id, d.currentVersion, action);
      return reply(
        action === "off"
          ? "Подписка отключена."
          : action === "only"
            ? "Новые сообщения пойдут только в схему."
            : "Новые сообщения пойдут в схему и чат.",
      );
    }
    if (action === "archive?")
      return reply(`${heading}\nПеренести в архив?`, [add("archive", "В архив"), open]);
    if (action === "run?" && manual)
      return reply(`${heading}\n${live}\nВыполнить реальные действия без изменения расписания?`, [
        add("run", "Запустить сейчас"),
        open,
      ]);
    const requestId = crypto.randomUUID();
    if (action === "publish" && draft && detail && (!published || live)) {
      const { telegramRevision } = ticket;
      if (!validation?.valid || telegramRevision !== delivery?.revision) return reply(changed);
      api.publish(sessionId, draft.draftId, {
        ...reviewOf(draft),
        requestId,
        confirmed: true,
        ...(telegramRevision && { telegramRevision }),
      });
      return reply("Схема включена.");
    }
    if (
      action === "pause" ||
      action === "archive" ||
      (action === "resume" && live) ||
      (action === "run" && manual) ||
      (action === "rollback" && !draft && d.currentVersion > 1)
    ) {
      api.action(sessionId, id, {
        action,
        requestId,
        expectedRevision: d.revision,
        ...(action === "rollback" ? { fromVersion: d.currentVersion - 1 } : {}),
      });
      return reply(
        {
          pause: "Приостановлено.",
          resume: "Включено.",
          archive: "В архиве.",
          run: "Запуск принят.",
          rollback: "Создан черновик прошлой версии.",
        }[action],
      );
    }
  } catch {
    return reply(changed);
  }
  return reply(changed);
}

export function subscriptions(ctx: ChannelPlannerContext) {
  const { sessionId, state } = ctx,
    grant = channelAccess(ctx);
  if (!grant?.editable || !state.automations) return;
  const owner = subscriptionOwner(ctx, grant.key);
  const targets = state.log
    .channels()
    .workflowSubscriptions(owner, sessionId)
    .flatMap((row) => {
      try {
        const source = subscriptionScope(state, sessionId, row.automation);
        if (!source) return [];
        const { definition, published } = state.automations?.get(source, row.automation) ?? {};
        const permission = state.log.automations().grant(source, row.automation, row.version);
        if (
          definition?.state !== "active" ||
          definition.currentVersion !== row.version ||
          !published ||
          !permission ||
          permission.ownerId !== "local" ||
          permission.projectId !== grant.channel.projectKey
        )
          return [];
        const node = telegramSource(published);
        if (!node) return [];
        if (source === sessionId) {
          if (!card(published)) return [];
        } else if (
          !grant.channel.shared ||
          !ctx.scope.project ||
          grant.channel.noFiles ||
          grant.channel.access !== "edit" ||
          state.runtimes.peek(sessionId)?.state.plan ||
          state.runtimes.peek(source)?.state.plan ||
          automationChatRecipient(state, source, node.config.recipient)?.id !== sessionId
        )
          return [];
        return [
          {
            ...row,
            node: node.nodeId,
            source,
            definitionRevision: definition.revision,
            grantId: permission.id,
            grantRevision: permission.revision,
          },
        ];
      } catch {
        return [];
      }
    });
  return { owner, targets };
}
export type Subscriptions = NonNullable<ReturnType<typeof subscriptions>>;

/** Чат выбирается при приёме. Каждая схема требует той же подписки до фиксации. */
export function remainingRecipients(ctx: ChannelPlannerContext, expected: Subscriptions) {
  const current = subscriptions(ctx);
  if (current?.owner !== expected.owner) return;
  const live = new Map(current.targets.map((row) => [row.automation, row]));
  const targets = expected.targets.filter((row) => {
    const actual = live.get(row.automation);
    return (
      actual?.revision === row.revision &&
      actual.version === row.version &&
      actual.node === row.node &&
      actual.mode === row.mode &&
      (row.source === undefined
        ? actual.source === ctx.sessionId
        : actual.source === row.source &&
          actual.definitionRevision === row.definitionRevision &&
          actual.grantId === row.grantId &&
          actual.grantRevision === row.grantRevision)
    );
  });
  const chat = expected.targets.some((row) => row.mode === "chat");
  if (chat || targets.length) return { chat, targets };
}

/** Внешняя транзакция включает задание чата и закрытие группы. */
export function acceptChannelInput(
  ctx: ChannelPlannerContext,
  expected: Subscriptions,
  event: TelegramEvent,
  ids: string[],
) {
  const recipients = remainingRecipients(ctx, expected);
  if (
    !recipients ||
    event.callback ||
    event.text.trim().startsWith("/") ||
    event.binding !== ctx.binding ||
    event.threadId !== ctx.threadId
  )
    throw Error("access_changed");
  const { sessionId, state } = ctx;
  const inbox = automationInbox(state.log);
  for (const row of recipients.targets) {
    const source = row.source ?? sessionId;
    const ref = automationSource(state.log, source, row.automation, row.node);
    const id = createHash("sha256")
      .update(JSON.stringify([expected.owner, row.automation, event.id]))
      .digest("hex");
    const item = {
      id,
      type: "signal",
      version: id,
      fields: {
        name: "telegram",
        eventId: id,
        text: sensitiveScheduleText(event.text) ? "[скрыто]" : event.text,
        files: ids.map((ref) => ({ kind: "file" as const, ref, version: 1 })),
      },
    };
    if (inbox.seen(ref, item)) continue;
    inbox.acceptPage(ref, {
      batchId: id,
      page: 0,
      items: [item],
      last: true,
      cursor: id,
      now: Date.now(),
    });
    inbox.drain(id);
    state.automations?.events.append(source, row.automation, "run");
  }
  if (recipients.targets.length) state.automations?.execution.wakeReady();
  return recipients.chat;
}
