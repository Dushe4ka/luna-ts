import { z } from "zod";
import {
  AutomationAcceptedItem,
  AutomationConfig,
  AutomationId,
  AutomationInputs,
  AutomationRecipientRef,
} from "./automation-values.ts";

const version = z.int().positive();

// Пользовательские поля открыты для блоков каталога, но подключение и адресат
// задаются сервером. Вход шага не может заменить согласованного получателя.
const credential =
  /^(?:api[_-]?key|(?:bot|access|refresh)?[_-]?token|secret|password|authorization)$/i;
const address = /^(?:chat[_-]?id|recipient(?:[_-]?(?:id|ref))?|address|to)$/i;

function hasRestrictedField(value: unknown, delivery: boolean): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.entries(value).some(
      ([key, child]) =>
        credential.test(key) ||
        (delivery && address.test(key)) ||
        hasRestrictedField(child, delivery),
    )
  );
}

function isDelivery(type: string): boolean {
  return type === "notify" || type === "telegram" || type === "email";
}

export const AutomationNode = z
  .strictObject({
    nodeId: AutomationId,
    type: AutomationId,
    version,
    config: AutomationConfig,
    inputs: AutomationInputs,
    label: z.string().optional(),
  })
  .refine(
    ({ type, config: { recipient: _recipient, ...rest } }) =>
      !hasRestrictedField(rest, isDelivery(type)),
    { path: ["config"] },
  )
  .refine(({ type, inputs }) => !hasRestrictedField(inputs, isDelivery(type)), { path: ["inputs"] })
  .refine(
    ({ config }) =>
      !("recipient" in config) || AutomationRecipientRef.safeParse(config.recipient).success,
    { path: ["config", "recipient"] },
  );
export type AutomationNode = z.output<typeof AutomationNode>;

export const AutomationEdge = z.strictObject({
  from: z.strictObject({ nodeId: AutomationId, port: AutomationId.default("out") }),
  to: z.strictObject({ nodeId: AutomationId, port: AutomationId.default("in") }),
});
export type AutomationEdge = z.output<typeof AutomationEdge>;

export const AutomationGraph = z.strictObject({
  nodes: z.array(AutomationNode).max(256),
  edges: z.array(AutomationEdge).max(512),
});
export type AutomationGraph = z.output<typeof AutomationGraph>;

export const AutomationSettings = z.strictObject({
  zone: AutomationId.optional(),
  miss: z.enum(["skip", "once", "queue"]).optional(),
  maxConcurrent: z.int().positive().optional(),
  history: z.enum(["minimal", "balanced", "full"]).optional(),
  profileId: AutomationId.optional(),
});
export type AutomationSettings = z.output<typeof AutomationSettings>;

export const AutomationDependency = z.strictObject({
  blockId: AutomationId,
  version,
  digest: AutomationId,
});
export type AutomationDependency = z.output<typeof AutomationDependency>;

export const AutomationPermission = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.enum(["read", "write", "network", "tool", "profile", "model", "connection"]),
    resource: z.string().min(1),
  }),
  z
    .strictObject({
      kind: z.literal("notify"),
      recipient: AutomationRecipientRef,
      // Без обоих полей старое разрешение действует только внутри Luna.
      target: z.literal("telegram").optional(),
      bindingRevision: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .refine((p) => (p.target === "telegram") === (p.bindingRevision !== undefined)),
]);
export type AutomationPermission = z.output<typeof AutomationPermission>;

export const AutomationVersion = z.strictObject({
  schemaVersion: z.literal(1),
  graph: AutomationGraph,
  settings: AutomationSettings,
  dependencies: z.array(AutomationDependency),
  permissions: z.array(AutomationPermission),
});
export type AutomationVersion = z.output<typeof AutomationVersion>;

export const AutomationGrant = z.strictObject({
  id: AutomationId,
  automationId: AutomationId,
  version,
  revision: z.int().nonnegative(),
  ownerId: AutomationId,
  projectId: AutomationId,
  sessionId: AutomationId,
  mode: z.enum(["ask", "auto", "full"]),
  permissions: z.array(AutomationPermission),
});
export type AutomationGrant = z.output<typeof AutomationGrant>;

export const AutomationTrigger = z.strictObject({
  nodeId: AutomationId,
  type: z.enum([
    "manual",
    "interval",
    "schedule",
    "delay",
    "file",
    "table",
    "signal",
    "webhook",
    "form",
    "web",
    "rss",
    "telegram",
  ]),
});
export type AutomationTrigger = z.output<typeof AutomationTrigger>;

const run = z.strictObject({
  id: AutomationId,
  automationId: AutomationId,
  version,
  trigger: AutomationTrigger,
  startedAt: z.int(),
  delivery: z.enum(["prepared", "submitted", "confirmed", "rejected", "unknown"]).optional(),
});
export const AutomationRun = z.discriminatedUnion("status", [
  run.extend({ status: z.enum(["ready", "running", "paused", "uncertain"]) }),
  run.extend({ status: z.literal("waiting"), reason: AutomationId, wakeAt: z.int().optional() }),
  run.extend({
    status: z.enum(["ok", "partial", "failed", "skipped", "cancelled"]),
    finishedAt: z.int(),
  }),
]);
export type AutomationRun = z.output<typeof AutomationRun>;

export const AutomationParseCode = z.enum([
  "invalid_item",
  "invalid_version",
  "unsupported_version",
  "invalid_port",
  "unknown_field",
]);
export type AutomationParseCode = z.output<typeof AutomationParseCode>;

/** Только ошибка проверки может указывать на конкретный узел черновика. */
export const AutomationError = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal(404), code: z.literal("not_found") }),
  z.strictObject({
    status: z.literal(409),
    code: z.enum([
      "revision_conflict",
      "request_conflict",
      "unsupported_version",
      "invalid_ticket",
      "invalid_grant",
      "already_used",
    ]),
  }),
  z.strictObject({
    status: z.literal(422),
    code: z.enum([
      ...AutomationParseCode.options,
      "invalid_request",
      "graph_limit",
      "duplicate_node",
      "duplicate_edge",
      "missing_node",
      "missing_trigger",
      "unavailable_block",
      "unreachable",
      "cycle",
      "implicit_join",
      "invalid_join",
      "invalid_loop",
      "invalid_loop_control",
      "missing_input",
      "unexpected_input",
      "optional_input",
      "unavailable_input",
      "missing_field",
      "invalid_default",
      "invalid_type",
      "ambiguous",
      "syntax",
      "type",
      "limit",
    ]),
    nodeId: AutomationId.optional(),
    field: z.string().optional(),
  }),
]);
export type AutomationError = z.output<typeof AutomationError>;

export class AutomationParseError extends Error {
  override readonly name = "AutomationParseError";
  readonly status = 422;

  constructor(
    readonly code: AutomationParseCode,
    readonly field: string,
    readonly nodeId?: string,
  ) {
    super(code);
  }

  toJSON(): AutomationError {
    return { status: this.status, code: this.code, field: this.field, nodeId: this.nodeId };
  }
}

// Для диагностики переносим только координаты, без содержимого входа и ошибок Zod.
function nodeAt(raw: unknown, path: PropertyKey[]): string | undefined {
  if (path[0] !== "graph") return;
  const length = path[1] === "edges" ? 4 : 3;
  let current = raw;
  for (const key of path.slice(0, length)) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, key)) return;
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  if (current && typeof current === "object" && "nodeId" in current) {
    return AutomationId.safeParse(current.nodeId).data;
  }
}

/** Принимает полный объект. В ошибку не переносим содержимое и имена полей данных. */
export function parseAcceptedItem(raw: unknown): AutomationAcceptedItem {
  const parsed = AutomationAcceptedItem.safeParse(raw);
  if (parsed.success) return parsed.data;
  const field = parsed.error.issues[0]?.path[0];
  throw new AutomationParseError("invalid_item", typeof field === "string" ? field : "$");
}

/** Проверяет формат. Доступность именованных портов проверяет компилятор по каталогу. */
export function parseVersion(raw: unknown): AutomationVersion {
  if (
    raw &&
    typeof raw === "object" &&
    "schemaVersion" in raw &&
    Number.isSafeInteger(raw.schemaVersion) &&
    raw.schemaVersion !== 1
  ) {
    throw new AutomationParseError("unsupported_version", "schemaVersion");
  }
  const parsed = AutomationVersion.safeParse(raw);
  if (parsed.success) return parsed.data;

  const issue = parsed.error.issues[0];
  const path = issue?.path ?? [];
  const field = path.map(String);
  if (issue?.code === "unrecognized_keys" && issue.keys[0]) field.push(issue.keys[0]);
  const code =
    issue?.code === "unrecognized_keys"
      ? "unknown_field"
      : path[1] === "edges" && path[4] === "port"
        ? "invalid_port"
        : "invalid_version";
  const location = field.filter((key) => /^[\p{L}\p{N}_-]{1,256}$/u.test(key)).join(".");
  throw new AutomationParseError(code, location || "$", nodeAt(raw, path));
}
