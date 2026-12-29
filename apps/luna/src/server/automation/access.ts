import type {
  AutomationGrant,
  AutomationPermission,
  ChannelControl,
  ScheduleBinding,
} from "@luna/protocol";
import { sameBinding } from "../planner-delivery.ts";
import type { AutomationEnvironment, Connection } from "./environment.ts";

export type Decision = "allow" | "ask" | "deny";

export interface AutomationChannel extends ScheduleBinding {
  control: ChannelControl;
  access: "read" | "edit";
  noFiles: boolean;
  shared: boolean;
}

/** Серверная часть снимка версии, привязки разрешены для конкретного узла. */
export interface AccessScope {
  origin: "local" | "telegram";
  profileId: string;
  channel?: AutomationChannel;
  connection?: Connection;
}

export type EffectRequest = {
  /** Устойчивый ключ вызова, включая запуск, объект и путь продолжения. */
  operationId: string;
  nodeId: string;
  /** Отпечаток проверенных параметров, входов и версии исполнителя. */
  digest: string;
  risky?: boolean;
} & (
  | { permission: AutomationPermission; review?: "protected" | "publish" | "change" | "unknown" }
  // Для согласования целого черновика без эффектов отдельное право не требуется.
  | { permission?: never; review: "publish" | "change" }
);

export interface AccessContext {
  grant: AutomationGrant;
  scope: AccessScope;
  current: AccessScope & Omit<AutomationGrant, "permissions"> & { revoked?: boolean };
  environment: AutomationEnvironment;
  /** По точной операции, включая доступность входа и проверку Workspace. */
  policy(effect: EffectRequest): {
    admin: Decision;
    owner: Decision;
    project: Decision;
    profile: Decision;
    node: Decision;
    tool: Decision;
    /** Есть явное правило доступа к этой операции даже в режиме ask. */
    explicit?: boolean;
  };
}

export function includesPermission(grant: AutomationGrant, permission: AutomationPermission) {
  return grant.permissions.some((p) =>
    p.kind === "notify"
      ? permission.kind === "notify" &&
        p.recipient.ref === permission.recipient.ref &&
        p.target === permission.target &&
        p.bindingRevision === permission.bindingRevision &&
        (p.target === "telegram" ? !!p.bindingRevision : p.bindingRevision === undefined)
      : p.kind === permission.kind && p.resource === permission.resource,
  );
}

function permitsConnection(ctx: AccessContext, p: AutomationPermission | undefined) {
  const saved = ctx.scope.connection;
  const actual = ctx.current.connection;
  if (!saved || !actual)
    return (
      !saved && !actual && p?.kind !== "connection" && p?.kind !== "network" && p?.kind !== "model"
    );
  return (
    saved.id === actual.id &&
    saved.revision === actual.revision &&
    saved.url === actual.url &&
    saved.purpose === actual.purpose &&
    saved.network === actual.network &&
    (p?.kind !== "connection" || p.resource === saved.id) &&
    (p?.kind !== "model" || actual.purpose === "model") &&
    includesPermission(ctx.grant, { kind: "connection", resource: actual.id }) &&
    ctx.environment.allows(actual)
  );
}

function permitsChannel(ctx: AccessContext, effect: EffectRequest) {
  const { channel } = ctx.scope;
  const actual = ctx.current.channel;
  if (
    effect.permission?.kind === "notify" &&
    effect.permission.target === "telegram" &&
    (ctx.environment.localOnly ||
      ctx.environment.publicNetwork === false ||
      !ctx.environment.telegram)
  )
    return false;
  if (!channel || !actual) return !channel && !actual && ctx.scope.origin === "local";
  if (
    !ctx.environment.telegram ||
    !sameBinding(channel, actual) ||
    channel.shared !== actual.shared ||
    !channel.historyVersion ||
    channel.version === "*"
  )
    return false;
  const kind = effect.permission?.kind;
  const edit =
    kind === "write" ||
    kind === "tool" ||
    effect.review === "publish" ||
    effect.review === "change";
  for (const binding of [channel, actual]) {
    if (!["session", "ask", "full"].includes(binding.control)) return false;
    if (binding.noFiles && (kind === "read" || edit)) return false;
    if (binding.access !== "edit" && edit) return false;
  }
  return true;
}

/** Перед каждым чтением, возобновлением, эффектом и выдачей результата. */
export function authorize(ctx: AccessContext, effect: EffectRequest): Decision {
  const { grant, scope, current } = ctx;
  const { permission } = effect;
  if (
    current.revoked ||
    current.id !== grant.id ||
    current.revision !== grant.revision ||
    current.automationId !== grant.automationId ||
    current.version !== grant.version ||
    current.ownerId !== grant.ownerId ||
    current.projectId !== grant.projectId ||
    current.sessionId !== grant.sessionId ||
    current.origin !== scope.origin ||
    current.profileId !== scope.profileId ||
    !effect.operationId ||
    !effect.nodeId ||
    !effect.digest ||
    (permission
      ? !includesPermission(grant, permission)
      : effect.review !== "publish" && effect.review !== "change") ||
    !permitsConnection(ctx, permission) ||
    !permitsChannel(ctx, effect)
  )
    return "deny";

  const policy = ctx.policy(effect);
  const limits = [
    policy.admin,
    policy.owner,
    policy.project,
    policy.profile,
    policy.node,
    policy.tool,
  ];
  if (limits.some((d) => d !== "allow" && d !== "ask")) return "deny";
  if (limits.includes("ask") || effect.review) return "ask";
  if (permission?.kind !== "write" && permission?.kind !== "tool") return "allow";
  if (scope.channel?.control === "ask" || current.channel?.control === "ask") return "ask";
  if ((current.mode === "ask" || grant.mode === "ask") && !policy.explicit) return "ask";
  if (effect.risky && (current.mode !== "full" || grant.mode !== "full")) return "ask";
  return "allow";
}
