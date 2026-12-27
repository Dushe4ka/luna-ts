import { join } from "node:path";
import { Rules, realpathLoose, userConfigDir } from "@luna/core";
import type { ExtensionItem } from "@luna/protocol";
import { applyExtension, extensionItems } from "../extensions/desktop.ts";
import { editSkill } from "../extensions/skill-editor.ts";
import { componentKey, inventory } from "../profiles/inventory.ts";
import type { ReviewedProfile } from "../profiles/resolve.ts";
import type { ServerState } from "../server/app.ts";
import type { SessionRuntime } from "../server/runtime.ts";
import { changed, commandButtons, reviewKey } from "./command-confirmation.ts";
import type { ChannelContext } from "./context.ts";
import { safeName } from "./files.ts";
import type { Button } from "./menu.ts";

const unavailable = "Переключить это расширение можно только в Luna на компьютере.";
type Kind = ExtensionItem["kind"];

// Включение произвольного MCP из mcp.json запустило бы новый процесс или подключение.
// Восстановить можно только ранее доступный сервер той же версии в том же чате.
const disabledServers = new WeakMap<ServerState, Map<string, string>>();

function items(ctx: ChannelContext, rt: SessionRuntime, kind: Kind, profile: ReviewedProfile) {
  if (
    !ctx.scope.project ||
    ctx.scope.project !== rt.workdir ||
    rt.binding() ||
    rt.state.plan ||
    rt.profileContext().root !== rt.workdir
  )
    return [];
  const tool = kind === "mcp" ? "manage_mcp" : "manage_skills";
  const rules = Rules.load([
    join(userConfigDir(rt.env), "config.toml"),
    join(rt.workdir, ".luna", "permissions.toml"),
  ]);
  if (
    rules.match(tool, {}) === "deny" ||
    rt.currentBundle?.agent.policy.rules.match(tool, {}) === "deny"
  )
    return [];
  return extensionItems(rt.workdir, rt.env).filter(
    (item) =>
      item.scope === "project" &&
      item.kind === kind &&
      !item.shadowed &&
      safeName(item.name) &&
      item.name.length <= 60 &&
      !profile.plugins?.parts.some(({ part }) => part.kind === kind && part.name === item.name) &&
      (!item.enabled ||
        profile.card.available.some(
          (c) => c.scope === "project" && c.kind === kind && c.name === item.name,
        )),
  );
}

function serverKey(ctx: ChannelContext, name: string) {
  return JSON.stringify([
    ctx.binding,
    ctx.control,
    ctx.scope.version,
    ctx.routes.selected(ctx.binding)?.grant.chatVersion,
    ctx.sessionId,
    name,
  ]);
}

export function projectOptions(
  ctx: ChannelContext,
  rt: SessionRuntime,
  kind: Kind,
  profile: ReviewedProfile,
) {
  const choices = items(ctx, rt, kind, profile).filter(
    (i) =>
      i.enabled || kind === "skill" || disabledServers.get(ctx.state)?.has(serverKey(ctx, i.name)),
  );
  return {
    disabled: choices.filter((i) => !i.enabled).map((i) => `${i.name} · выключено`),
    hint: choices.length
      ? `Для всего проекта — ${ctx.command} off имя или ${ctx.command} on имя.`
      : "",
  };
}

export async function toggleExtension(
  ctx: ChannelContext,
  rt: SessionRuntime,
  kind: Kind,
  profile: ReviewedProfile,
  expected: string | undefined,
  respond: (text: string, buttons?: Button[]) => void,
) {
  const match = /^(on|off) (.+)$/.exec(ctx.arg);
  const target = match?.[2];
  if (!target || !safeName(target)) return respond(unavailable);
  const choices = items(ctx, rt, kind, profile).filter((item) => item.name === target);
  const item = choices[0];
  if (choices.length !== 1 || !item) return respond(unavailable);
  const enabled = match?.[1] === "on";
  if (item.enabled === enabled)
    return respond(expected ? changed : enabled ? "Уже включено." : "Уже выключено.");
  const { state } = ctx;
  const root = realpathLoose(rt.workdir);
  const affected = state.runtimes.all().filter((other) => realpathLoose(other.workdir) === root);
  if (
    state.log
      .channels()
      .pendingWorkdirs()
      .some((dir) => realpathLoose(dir) === root) ||
    affected.some(
      (other) =>
        state.runtimes.running(other.id) ||
        state.runtimes.finishing.has(other.id) ||
        state.runtimes.deleting.has(other.id) ||
        state.planner.reserved(other.id) ||
        other.building ||
        other.hasLiveTasks ||
        (other !== rt && other.lock.locked) ||
        other.session.pendingApprovals().length,
    )
  )
    return respond("Проект занят. Повторите после завершения работы.");
  const context = rt.profileContext();
  const servers = disabledServers.get(state) ?? new Map<string, string>();
  const id = serverKey(ctx, target);
  let revision: string;
  if (kind === "skill") {
    revision = editSkill(rt.workdir, rt.env, {
      scope: "project",
      name: target,
      action: "read",
    }).revision;
  } else {
    const effective = inventory(context).revisions.get(
      componentKey({ scope: "project", kind, name: target }),
    );
    if (!item.revision || !effective) return respond(unavailable);
    revision = JSON.stringify([item.revision, effective, context.config.offline]);
    if (enabled && servers.get(id) !== revision) return respond(unavailable);
  }
  const key = reviewKey(ctx, rt, [profile.card.reviewId, kind, target, enabled, revision]);
  if (!key || (expected && key !== expected)) return respond(changed);
  const label = enabled ? "Включить" : "Выключить";
  if (!expected) {
    const message = [
      `${label} ${kind === "mcp" ? "сервер MCP" : "навык"} «${target}»?`,
      "Это изменит настройки всех чатов проекта на компьютере и в Telegram.",
    ];
    if (kind === "mcp" && enabled)
      message.push(
        "При следующем запуске Luna сможет подключиться к серверу и передавать ему данные.",
      );
    return respond(message.join("\n"), commandButtons(ctx, key, label));
  }
  await applyExtension(
    rt.workdir,
    rt.env,
    { action: "toggle", scope: "project", kind, name: target, enabled },
    context.config.offline,
  );
  if (kind === "mcp") {
    if (enabled) servers.delete(id);
    else {
      if (servers.size >= 128) servers.delete(servers.keys().next().value ?? "");
      servers.set(id, revision);
      disabledServers.set(state, servers);
    }
  }
  for (const other of affected) other.invalidateExtensions();
  respond(
    `«${target}» · ${enabled ? "включено" : "выключено"} для проекта. Изменение действует со следующего хода.`,
  );
}
