import { join } from "node:path";
import { Policy, Rules, type SessionInfo, skillTool, userConfigDir } from "@luna/core";
import type { ProfileCard, ProfileRecord } from "@luna/protocol";
import { fallbackModels } from "../config/model-discovery.ts";
import { mergeProviders } from "../config/providers.ts";
import { assignable } from "../profiles/assignments.ts";
import { readBinding } from "../profiles/binding.ts";
import { componentKey, isMain } from "../profiles/inventory.ts";
import { builtins } from "../profiles/presets.ts";
import { profileCatalog, resolveProfile } from "../profiles/resolve.ts";
import { ProfileStore } from "../profiles/store.ts";
import { channelAccess } from "../server/automation/suggestions.ts";
import { acceptsHistory, hasHistory } from "../server/profiles.ts";
import type { SessionRuntime } from "../server/runtime.ts";
import { sessionThread } from "../server/session-threads.ts";
import { attachmentReadGuard } from "../server/sources.ts";
import { sensitiveText } from "./attachment.ts";
import { editMessage, hasInputs, question, type SubmitEdit } from "./chat-edits.ts";
import { changed, commandButtons, reviewKey, takeCommandTicket } from "./command-confirmation.ts";
import type { ChannelContext } from "./context.ts";
import { safeReply } from "./files.ts";
import { type Button, commandsButton, menu, sessionCommandNames, shortTitle } from "./menu.ts";
import { projectOptions, toggleExtension } from "./project-extensions.ts";

export type { SubmitEdit } from "./chat-edits.ts";

const denied =
  "Для изменений нужны права на правки и доступ к чатам проекта. Проверьте настройки Telegram в Luna.";
const busy = "Чат занят. Дождитесь завершения работы и повторите команду.";
const unavailable = "Действие недоступно. Проверьте настройки чата в Luna на компьютере.";

function current(ctx: ChannelContext) {
  if (!ctx.allowed() || ctx.state.runtimes.deleting.has(ctx.sessionId)) return;
  const scope = ctx.scopeFor(ctx.sessionId);
  if (
    ctx.scope.binding === ctx.binding &&
    scope?.binding === ctx.binding &&
    scope.version === ctx.scope.version &&
    (!ctx.scope.history || scope.history) &&
    (!ctx.scope.shared || scope.shared) &&
    scope.project === ctx.scope.project
  )
    return scope;
}

function writable(ctx: ChannelContext) {
  const scope = current(ctx);
  return (
    !!scope?.project &&
    !scope.noFiles &&
    !ctx.scope.noFiles &&
    scope.access === "edit" &&
    ctx.scope.access === "edit" &&
    !!(scope.shared || scope.history) &&
    !!(ctx.scope.shared || ctx.scope.history)
  );
}

function profileCanWrite(profile: ProfileRecord | undefined) {
  return !profile || profile.spec.capabilities.includes("write");
}

function reply(ctx: ChannelContext, text: string, buttons: Button[] = []) {
  if (current(ctx)) ctx.reply(safeReply(text), [...buttons, commandsButton, menu], ctx.sessionId);
}

function name(value: string) {
  return sensitiveText(value) || /[\\\p{Cc}]|:\/\//u.test(value) ? "" : shortTitle(value, "", 72);
}

function list(ctx: ChannelContext, title: string, values: string[]) {
  const names = [...new Set(values.map(name).filter(Boolean))];
  const page = ctx.arg ? Number(ctx.arg) : 1;
  const size = 10;
  const pages = Math.max(1, Math.ceil(names.length / size));
  if ((ctx.arg && !/^[1-9]\d{0,5}$/.test(ctx.arg)) || page > pages)
    return reply(ctx, `Откройте список заново командой ${ctx.command}.`);
  const lines = names.slice((page - 1) * size, page * size).map((s) => `• ${s}`);
  if (!lines.length) lines.push("Для этого чата список пуст.");
  if (page < pages) lines.push("", `Дальше — ${ctx.command} ${page + 1}`);
  reply(ctx, [title, ...lines].join("\n"));
}

function choicePage(arg: string) {
  if (!arg) return 1;
  const match = /^page ([1-9]\d{0,5})$/.exec(arg);
  return match ? Number(match[1]) : 0;
}

function choicesPage(ctx: ChannelContext, title: string, names: string[], hint: string) {
  const page = choicePage(ctx.arg);
  const lines = names.slice((page - 1) * 12, page * 12).map((s) => `• ${s}`);
  if (page > 1) lines.push(`К началу — ${ctx.command}`);
  if (page * 12 < names.length) lines.push(`Дальше — ${ctx.command} page ${page + 1}`);
  return reply(ctx, [title, ...lines, "", hint].join("\n"));
}

function lead(runtime: SessionRuntime) {
  const profile = runtime.resolvedProfile();
  if (profile) return profile;
  const main = builtins().find(isMain);
  if (!main) throw Error("Missing main profile");
  return resolveProfile(main, runtime.profileContext());
}

function extensions(ctx: ChannelContext, runtime: SessionRuntime, expected?: string) {
  if (ctx.command === "/tools") {
    const bundle = runtime.currentBundle;
    if (!bundle || runtime.extensionsPending)
      return reply(ctx, "Список инструментов появится после запуска агента в этом чате.");
    const profile = runtime.resolvedProfile()?.card.record;
    const { agent } = bundle;
    const scope = current(ctx);
    if (!scope) return;
    // Тот же предел, что у channelScope. Не запускаем MCP ради просмотра.
    const read = new Set([
      "ls",
      "glob",
      "grep",
      "read_file",
      "read_attachment",
      "search_documents",
    ]);
    const schedules = new Set(["schedule_task", "list_schedules", "change_schedule"]);
    const tools = agent.toolNames.filter((key) => {
      const tool = agent.tool(key);
      if (!tool || agent.policy.rules.match(key, {}) === "deny") return false;
      if (runtime.state.plan && (tool.mutating || tool.requiresApproval || schedules.has(key)))
        return false;
      if (!scope.project)
        return key === "read_attachment" || key === "canvas" || schedules.has(key);
      return (scope.access === "edit" && !scope.noFiles) || read.has(key);
    });
    if (!runtime.state.plan && (!profile || isMain(profile) || agent.tool("publish_file"))) {
      if (
        scope.project &&
        !scope.noFiles &&
        tools.includes("read_file") &&
        agent.policy.rules.match("send_file", {}) !== "deny"
      )
        tools.push("send_file");
      if (agent.policy.rules.match("send_text_file", {}) !== "deny") tools.push("send_text_file");
    }
    if (
      tools.includes("schedule_task") &&
      (!profile || isMain(profile)) &&
      channelAccess(ctx)?.editable
    ) {
      for (const name of ["inspect_automation", "propose_automation"])
        if (agent.policy.rules.match(name, {}) !== "deny") tools.push(name);
    }
    return list(ctx, "Инструменты чата", tools.sort());
  }
  if (ctx.command === "/skills") {
    const rules = Rules.load([
      join(userConfigDir(runtime.env), "config.toml"),
      join(runtime.workdir, ".luna", "permissions.toml"),
    ]);
    const tool = skillTool(() => []);
    const policy = runtime.currentBundle?.agent.policy;
    const args = { name: "" };
    if (
      new Policy({ rules }).check(tool, args).action !== "allow" ||
      (policy && policy.check(tool, args).action !== "allow")
    )
      return reply(ctx, "Просмотр навыков ограничен правилами доступа.");
  }
  const selected = lead(runtime);
  const { card, plugins, config } = selected;
  if (ctx.command === "/plugins")
    return list(ctx, "Плагины", plugins?.items.map(({ card }) => card.name) ?? []);
  if (ctx.command === "/agents") {
    const context = runtime.profileContext(config);
    const catalog = profileCatalog(new ProfileStore(context.env).list(context.root), context);
    const agents = assignable(card, catalog, context).filter((a) => !a.issue);
    return list(ctx, "Исполнители профиля\n/agent — кто сейчас работает", [
      ...card.record.spec.delegates,
      ...agents.map((a) => a.name),
    ]);
  }
  const kind = ctx.command === "/mcp" ? "mcp" : "skill";
  if (toggleRequested(ctx))
    return toggleExtension(ctx, runtime, kind, selected, expected, (text, buttons) =>
      reply(ctx, text, buttons),
    );
  const names = card.available.filter((c) => c.kind === kind).map((c) => c.name);
  for (const { part } of plugins?.parts ?? []) if (part.kind === kind) names.push(part.name);
  const title = kind === "mcp" ? "Серверы MCP" : "Навыки";
  if (writable(ctx)) {
    const { hint, disabled } = projectOptions(ctx, runtime, kind, selected);
    if (hint) return list(ctx, `${title}\n${hint}`, [...names, ...disabled]);
  }
  list(ctx, title, names);
}

function toggleRequested(ctx: ChannelContext) {
  return (ctx.command === "/skills" || ctx.command === "/mcp") && /^(on|off)(?: |$)/.test(ctx.arg);
}

// Нельзя вернуть более широкие права через выбор другого ведущего, даже в full.
function subset(card: ProfileCard, previous: ProfileCard) {
  const spec = card.record.spec;
  const prior = previous.record.spec;
  return (
    !card.blocked.length &&
    !card.missing.length &&
    spec.capabilities.every((c) => prior.capabilities.includes(c)) &&
    spec.delegates.every((d) => prior.delegates.includes(d)) &&
    spec.plugins.every((p) => prior.plugins.includes(p)) &&
    card.available.every((c) =>
      previous.available.some((p) => componentKey(p) === componentKey(c)),
    ) &&
    (isMain(previous.record) ||
      (!isMain(card.record) &&
        (spec.assignments ?? []).every((a) =>
          prior.assignments?.some((p) => p.id === a.id && p.scope === a.scope),
        )))
  );
}

async function profile(ctx: ChannelContext, runtime: SessionRuntime, expected?: string) {
  const before = lead(runtime);
  const context = runtime.profileContext();
  const choices = profileCatalog(
    new ProfileStore(context.env).list(context.root),
    context,
  ).cards.filter((card) => subset(card, before.card));
  const active = name(before.card.record.spec.name) || "Профиль чата";
  if (choicePage(ctx.arg)) {
    const counts = new Map<string, number>();
    for (const { record } of choices) {
      const key = record.spec.name.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const lines = choices
      .map(({ record }) => {
        const label = name(record.spec.name);
        if (!label) return "";
        const key = name(`${record.ref.scope}:${record.ref.id}`);
        return key && (label !== record.spec.name || counts.get(label.toLowerCase()) !== 1)
          ? `${label} · ${key}`
          : label;
      })
      .filter(Boolean);
    const hint =
      writable(ctx) && profileCanWrite(before.card.record)
        ? "Чтобы сменить профиль, отправьте /profile и его название."
        : "Доступен только просмотр.";
    return choicesPage(ctx, `Профиль · ${active}`, lines, hint);
  }
  const key = ctx.arg.toLowerCase();
  const matches = choices.filter(({ record: { spec, ref } }) =>
    [spec.name, ref.id, `${ref.scope}:${ref.id}`].some((s) => s.toLowerCase() === key),
  );
  const choice = matches[0];
  if (!choice || matches.length !== 1) return reply(ctx, "Выберите доступный профиль из /profile.");
  const next = resolveProfile(choice.record, context);
  if (next.card.reviewId !== choice.reviewId) return reply(ctx, changed);
  const permission =
    runtime.hasPendingContext || hasHistory(ctx.state, runtime.id)
      ? acceptsHistory(runtime, context, runtime.binding(), next)
      : true;
  if (!permission)
    return reply(ctx, "Этому профилю нельзя передать историю. Начните новый чат через /new.");
  const newRecipients = !next.recipientIds.every((id) => before.recipientIds.includes(id));
  const confirm = permission === "confirm" || newRecipients;
  if (confirm || expected) {
    const key = reviewKey(ctx, runtime, [
      before.card.reviewId,
      next.card.reviewId,
      permission,
      newRecipients,
    ]);
    if (!confirm || !key || (expected && key !== expected)) return reply(ctx, changed);
    if (!expected) {
      const target = name(choice.record.spec.name);
      const recipients = [
        ...new Set(
          next.card.recipients.map(({ provider, model }) =>
            name(provider) === provider && name(model) === model ? `${provider} · ${model}` : "",
          ),
        ),
      ];
      if (
        !target ||
        !recipients.length ||
        recipients.includes("") ||
        recipients.join("\n").length > 1200
      )
        return reply(ctx, unavailable);
      const warning =
        permission === "confirm"
          ? "В старом чате нет сведений об учётной записи. Разрешить текущей учётной записи обработку истории чата?"
          : "Следующие сообщения смогут получить другие модели. Сменить профиль этого чата?";
      return reply(
        ctx,
        [`Профиль «${target}»`, ...recipients, "", warning].join("\n"),
        commandButtons(ctx, key, "Сменить профиль"),
      );
    }
  }
  if (!writable(ctx)) return;
  const { record, reviewId } = next.card;
  await runtime.bindProfile({ version: 1, record, reviewId }, next.recipientIds);
  ctx.state.status.refresh(runtime.id, true);
  reply(ctx, `Профиль чата — ${name(record.spec.name) || "выбранный профиль"}.`);
}

async function model(ctx: ChannelContext, runtime: SessionRuntime) {
  const cfg = runtime.config();
  const registry = mergeProviders(cfg.customProviders);
  const spec = Object.hasOwn(registry, cfg.provider) && registry[cfg.provider];
  if (!spec) return reply(ctx, unavailable);
  const active = cfg.model || spec.defaultModel;
  const title = `Модель · ${name(active ?? "") || "по умолчанию"}\nПровайдер · ${name(cfg.provider) || "из настроек чата"}`;
  if (runtime.binding())
    return reply(ctx, `${title}\n\nМодель задана профилем чата. Откройте /profile.`);
  const models = fallbackModels(cfg.provider, spec, active).filter((m) => name(m) === m);
  if (choicePage(ctx.arg)) {
    const hint = writable(ctx)
      ? "Для смены модели в этом чате отправьте /model и её название."
      : "Доступен только просмотр.";
    return choicesPage(ctx, title, models, hint);
  }
  const target = ctx.arg.startsWith(`${cfg.provider} `)
    ? ctx.arg.slice(cfg.provider.length + 1)
    : ctx.arg;
  if (!models.includes(target)) return reply(ctx, "Выберите модель текущего провайдера из /model.");
  if (!writable(ctx)) return;
  if (target !== active) await runtime.switchModel(target);
  ctx.state.status.refresh(runtime.id, true);
  reply(ctx, `Модель этого чата — ${target}.`);
}

function branchButton(ctx: ChannelContext, info: SessionInfo, label: string): Button[] {
  const scope = ctx.scopeFor(info.id);
  if (
    ctx.threadId ||
    !scope ||
    scope.binding !== ctx.binding ||
    scope.project !== ctx.scope.project ||
    !/^[\da-f]{16}$/i.test(info.id) ||
    !/^[\da-f]{32}$/i.test(scope.version.replaceAll("-", ""))
  )
    return [];
  return [
    {
      label: name(label) || "Ветка",
      data: `/chat ${scope.version.replaceAll("-", "")}.${info.id}`,
    },
  ];
}

function branches(ctx: ChannelContext, info: SessionInfo) {
  if (ctx.threadId)
    return reply(
      ctx,
      "Тема закреплена за одним чатом. Откройте /branches в основном диалоге бота.",
    );
  const { log } = ctx.state;
  const revisions = /^versions(?: ([1-9]\d{0,5}))?$/.exec(ctx.arg);
  if (ctx.arg && !revisions && !/^[1-9]\d{0,5}$/.test(ctx.arg))
    return reply(ctx, "Откройте список заново командой /branches.");
  const page = Number((revisions ? revisions[1] : ctx.arg) || 1);
  const size = 8;
  const thread = sessionThread(info);
  // У редакции parent_id указывает на прошлую версию этого же чата.
  const parentId = thread ? thread.parentId : info.parentId;
  const parent = parentId && log.info(parentId);
  const buttons = page === 1 && parent ? branchButton(ctx, parent, "Исходный чат") : [];
  const chatId = thread?.chatId ?? info.id;
  const versions = new Set([chatId, info.id]);
  const chats = log.list(info.workdir, -1);
  const forks = chats
    .filter((item) => item.meta.kind === "fork")
    .map((child) => ({ child, link: sessionThread(child) }));
  for (const { child, link } of forks) {
    if (link?.chatId === chatId) versions.add(child.id);
  }
  if (revisions) {
    const links = chats
      .filter((item) => item.id !== info.id && versions.has(item.id))
      .flatMap((item) =>
        branchButton(ctx, item, item.id === chatId ? "Исходная версия" : ctx.routes.title(item)),
      );
    const lines = [links.length ? "Другие версии чата" : "Других доступных версий нет."];
    if (page > 1) lines.push("К началу — /branches versions");
    if (links.length > page * size) lines.push(`Дальше — /branches versions ${page + 1}`);
    return reply(
      ctx,
      lines.join("\n"),
      links.slice((page - 1) * size, page * size).map((button, i) => ({
        ...button,
        label: `${(page - 1) * size + i + 1} · ${button.label}`,
      })),
    );
  }
  // Журнал выдаёт свежие версии первыми. У правки и оригинала время может совпасть.
  const choices = new Map<string, { id: string; updated: number; button: Button }>();
  for (const { child, link } of forks) {
    const source = link ? link.parentId : child.parentId;
    if (!source || !versions.has(source) || versions.has(child.id)) continue;
    const key = link?.chatId ?? child.id;
    const prior = choices.get(key);
    if (prior && (child.updated !== prior.updated || link?.editParentId !== prior.id)) continue;
    const [button] = branchButton(ctx, child, ctx.routes.title(child));
    if (button) choices.set(key, { id: child.id, updated: child.updated, button });
  }
  for (const { button } of [...choices.values()].slice((page - 1) * size, page * size))
    buttons.push(button);
  const lines = [
    buttons.length ? "Ветки чата" : page > 1 ? "Больше веток нет." : "У этого чата пока нет веток.",
  ];
  if (page > 1) lines.push("К началу — /branches");
  if (choices.size > page * size) lines.push(`Дальше — /branches ${page + 1}`);
  if (versions.size > 1) lines.push("/branches versions — другие версии чата.");
  if (writable(ctx) && profileCanWrite(readBinding(info.meta)?.record)) {
    lines.push("/fork — ветка от последнего ответа, /fork #2 — от предыдущего.");
    lines.push("/edit — изменить вопрос в новой версии.");
  }
  reply(ctx, lines.join("\n"), buttons);
}

async function fork(ctx: ChannelContext, runtime: SessionRuntime, info: SessionInfo) {
  if (ctx.threadId)
    return reply(ctx, "Чтобы создать ветку, откройте этот чат в основном диалоге бота.");
  if (info.workdir !== ctx.scope.project || ctx.scope.noFiles)
    return reply(ctx, "Откройте чат проекта с перепиской и повторите /fork.");
  const { log } = ctx.state;
  const target = question(ctx, ctx.arg);
  if (!target) return reply(ctx, "Для создания ветки нужен завершённый ответ в этом чате.");
  const forkTurnId = target.turnId;
  const records = runtime.session.records();
  const end = records.findLast((r) => r.type === "turn_done" && r.payload.turn_id === forkTurnId);
  if (!end) return reply(ctx, unavailable);
  const title = target.text || `Ветка · ${ctx.routes.title(info)}`;
  if (name(title) !== title)
    return reply(ctx, "Укажите короткое название ветки без путей и секретов.");
  if (hasInputs(records, end.seq)) {
    const check = await attachmentReadGuard(ctx.state, info.id);
    if (!check?.()) return reply(ctx, denied);
  }
  if (!writable(ctx)) return reply(ctx, denied);
  const base = sessionThread(info);
  const child = await runtime.fork(end.seq, (branch) => {
    log.setMeta(branch.id, {
      thread: { rootId: base?.rootId ?? info.id, chatId: branch.id, parentId: info.id, forkTurnId },
    });
    log.setTitle(branch.id, title);
  });
  ctx.state.status.refresh(child.id, true);
  const saved = log.info(child.id);
  if (saved) reply(ctx, `Создана ветка «${title}».`, branchButton(ctx, saved, "Открыть ветку"));
}

export async function channelCommand(
  ctx: ChannelContext,
  submitEdit?: SubmitEdit,
): Promise<boolean> {
  return executeCommand(ctx, submitEdit);
}

export function confirmCommand(ctx: ChannelContext) {
  if (ctx.command !== "/approve" && ctx.command !== "/reject") return;
  const ticket = takeCommandTicket(ctx);
  if (ticket === undefined) return;
  if (!ticket || ctx.command === "/reject") {
    reply(ctx, ticket ? "Изменение отменено." : changed);
    return Promise.resolve(true);
  }
  return executeCommand(
    {
      ...ctx,
      command: ticket.command,
      arg: ticket.arg,
      allowed: () => ctx.allowed() && ticket.allowed() && ticket.expires > Date.now(),
    },
    undefined,
    ticket.expected,
  );
}

async function executeCommand(
  ctx: ChannelContext,
  submitEdit?: SubmitEdit,
  expected?: string,
): Promise<boolean> {
  // Общий dispatch также принимает команды проекта и меняет настройки машины.
  if (
    !sessionCommandNames.has(ctx.command) ||
    (ctx.control !== "ask" && ctx.control !== "full" && ctx.control !== "session")
  )
    return false;
  try {
    const { command, arg, sessionId: id, state } = ctx;
    const scope = current(ctx);
    const info = scope && state.log.info(id);
    if (!scope || !info) return true;
    const change =
      toggleRequested(ctx) ||
      command === "/fork" ||
      command === "/edit" ||
      ((command === "/model" || command === "/profile") && !choicePage(arg));
    if (change && !writable(ctx)) reply(ctx, denied);
    else if (!scope.shared && !scope.history)
      reply(ctx, "Для этой команды включите доступ к чатам проекта в Luna.");
    else if (command === "/branches") branches(ctx, info);
    else {
      const rt = await state.runtimes.get(id, info.workdir);
      if (!current(ctx)) return true;
      const occupied = () =>
        state.runtimes.peek(id) !== rt ||
        (command === "/profile" && state.messageQueue.hasPending(id)) ||
        state.planner.reserved(id) ||
        state.runtimes.running(id) ||
        state.runtimes.finishing.has(id) ||
        state.reviewing.has(rt.workdir) ||
        rt.building ||
        rt.hasLiveTasks ||
        rt.session.pendingApprovals().length > 0;
      if (change && (rt.lock.locked || occupied())) reply(ctx, busy);
      else if (change)
        await rt.lock.run(async () => {
          if (!writable(ctx)) return;
          if (occupied()) return reply(ctx, busy);
          if (!profileCanWrite(rt.resolvedProfile()?.card.record)) return reply(ctx, denied);
          if (toggleRequested(ctx)) return extensions(ctx, rt, expected);
          if (command === "/model") return model(ctx, rt);
          if (command === "/profile") return profile(ctx, rt, expected);
          if (command === "/edit")
            return editMessage(
              ctx,
              rt,
              info,
              submitEdit,
              () =>
                writable(ctx) && !occupied() && profileCanWrite(rt.resolvedProfile()?.card.record),
              (text, buttons) => reply(ctx, text, buttons),
            );
          return fork(ctx, rt, info);
        });
      else if (command === "/model") await model(ctx, rt);
      else if (command === "/profile") await profile(ctx, rt);
      else if (command === "/usage") {
        const usage = rt.session.usage();
        const cost = rt.session.cost();
        reply(
          ctx,
          `Токены чата\nВход · ${usage.input}\nВыход · ${usage.output}${cost ? `\nСтоимость · $${cost.toFixed(4)}` : ""}`,
        );
      } else if (command === "/context") {
        reply(
          ctx,
          `Контекст чата\nЗакреплено файлов · ${rt.state.pinned.paths.length}\nРежим плана · ${rt.state.plan ? "включён" : "выключен"}`,
        );
      } else await extensions(ctx, rt);
    }
  } catch {
    reply(ctx, unavailable);
  }
  return true;
}
