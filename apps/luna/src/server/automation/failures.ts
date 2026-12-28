import type { EffectReceipt } from "@luna/core";
import type { AutomationItem } from "@luna/protocol";
import type { ModelJob, TypedOutput } from "./model.ts";

// Только фиксированные описания. Диагностика провайдера, содержимое и абсолютный путь
// не должны уходить ни в журнал, ни в запрос помощнику.
const descriptions = {
  transient: "Временный сбой. Попробуйте позже.",
  offline: "Нет соединения с разрешённым ресурсом.",
  denied: "Операция запрещена.",
  revoked: "Доступ изменился. Проверьте разрешения.",
  login: "Войдите в подключение и проверьте адресата.",
  profile: "Профиль недоступен.",
  unknown_effect: "Исход действия неизвестен. Сверьте квитанцию до повтора.",
  version_conflict: "Версия файла изменилась. Подтвердите замену входа.",
  missing: "Нужен исходный файл или новое сообщение.",
  invalid_input: "Проверьте входные данные шага.",
  unsupported: "Формат не поддерживается.",
  corrupt: "Документ повреждён или не соответствует формату.",
  password_required: "Документ защищён паролем.",
  no_text: "В документе нет читаемого текста.",
  ocr_disabled: "Нет читаемого текста. Локальное распознавание выключено.",
  ocr_unavailable: "Локальное распознавание недоступно.",
  low_confidence: "Проверьте результат распознавания.",
  amount_missing: "Поле «Сумма» не заполнено.",
  amount_ambiguous: "Значения суммы противоречат друг другу.",
  currency: "Уточните валюту суммы в рублях.",
  limit: "Превышен лимит обработки.",
  cancelled: "Действие отменено.",
  failed: "Не удалось выполнить действие.",
};
export type FailureCode = keyof typeof descriptions;
export class LocalError extends Error {
  constructor(readonly code: FailureCode) {
    super(descriptions[code]);
  }
}
export interface Failure {
  code: FailureCode;
  message: string;
  nodeId: string;
  itemId: string;
  version?: AutomationItem["version"];
  files?: AutomationItem["files"];
  /** Общее число физических попыток, включая повторы внутри провайдера. */
  attempt: number;
  safe: boolean;
  retryAfterMs?: number;
}

const aliases = new Map<string, FailureCode>([
  ["ENOENT", "missing"],
  ["EEXIST", "version_conflict"],
  ["changed", "version_conflict"],
  ["EACCES", "denied"],
  ["EPERM", "denied"],
  ["outside_workspace", "denied"],
  ["invalid_path", "denied"],
  ["access_denied", "denied"],
  ["grant_revoked", "revoked"],
  ["route_changed", "revoked"],
  ["context_limit", "limit"],
  ["invalid_page", "invalid_input"],
  ["invalid_pack", "ocr_unavailable"],
  ["untrusted", "ocr_unavailable"],
  ["incompatible", "ocr_unavailable"],
  ["auth", "login"],
  ["disabled", "ocr_disabled"],
  ["interrupted", "cancelled"],
  ["AbortError", "cancelled"],
  ["busy", "transient"],
  ["EBUSY", "transient"],
  ["EAGAIN", "transient"],
  ["timeout", "transient"],
  ["ETIMEDOUT", "transient"],
  ["ECONNRESET", "transient"],
  ["TimeoutError", "transient"],
  ["rate_limit", "transient"],
  ["server", "transient"],
  ["network", "offline"],
  ["ENETUNREACH", "offline"],
  ["ENETDOWN", "offline"],
  ["EHOSTUNREACH", "offline"],
]);

export function classifyFailure(
  error: unknown,
  ctx: {
    input: AutomationItem;
    nodeId: string;
    /** Номер первой физической попытки в вызове адаптера. */
    attempt: number;
    providerAttempts?: number;
    safe: boolean;
    retryAfterMs?: number;
  },
): Failure {
  const cause = error as {
    code?: unknown;
    kind?: unknown;
    name?: unknown;
    retryAfter?: unknown;
  } | null;
  // Некоторые серверные адаптеры используют Error с коротким кодом.
  // Произвольный текст исключения в Failure не попадает.
  const key =
    cause?.code ??
    cause?.kind ??
    (error instanceof Error && error.name === "Error" ? error.message : cause?.name);
  let code: FailureCode = "failed";
  if (typeof key === "string")
    code = Object.hasOwn(descriptions, key) ? (key as FailureCode) : (aliases.get(key) ?? "failed");
  const retryAfterMs =
    ctx.retryAfterMs ??
    (typeof cause?.retryAfter === "number" ? Math.ceil(cause.retryAfter * 1000) : undefined);
  return {
    code,
    message: descriptions[code],
    itemId: ctx.input.id,
    nodeId: ctx.nodeId,
    version: ctx.input.version,
    files: ctx.input.files,
    safe: ctx.safe,
    attempt: ctx.attempt + Math.max(1, ctx.providerAttempts ?? 1) - 1,
    ...(retryAfterMs !== undefined && retryAfterMs >= 0 ? { retryAfterMs } : {}),
  };
}

export interface FailurePolicy {
  strategy?: "smart" | "stop" | "skip" | "retry" | "branch" | "ask" | "ai";
  strict?: boolean;
  hasBranch?: boolean;
  depth?: number;
  /** Остаток отдельной квоты выходных токенов диагностики. */
  aiRemaining?: number;
  remainingMs?: number;
  /** Номер ожидания сети. Ожидание само по себе не является вызовом провайдера. */
  waits?: number;
  jitter?: () => number;
}

export type Transition = { failure: Failure } & (
  | { kind: "stop" | "skip" | "ask" | "failed" | "reconcile" | "cancelled" }
  | { kind: "retry" | "wait"; delayMs: number }
  | { kind: "branch"; depth: number }
  | { kind: "ai"; depth: number; maxTokens: number }
);

/** Решение для планировщика. Слот освобождается на время ожидания, спящих Promise нет. */
export function decideFailure(failure: Failure, policy: FailurePolicy = {}): Transition {
  const { code, attempt, safe } = failure;
  const { strategy = "smart", depth = 0 } = policy;
  const terminal: Transition = { kind: policy.strict ? "stop" : "failed", failure };
  if (code === "unknown_effect") return { kind: "reconcile", failure };
  if (code === "cancelled") return { kind: "cancelled", failure };
  if (strategy === "stop") return { kind: "stop", failure };
  if (code === "denied") return terminal;
  if (["revoked", "login", "profile", "version_conflict"].includes(code))
    return { kind: "ask", failure };
  if (strategy === "skip" || strategy === "ask") return { kind: strategy, failure };
  if (depth >= 3 || !Number.isSafeInteger(depth) || depth < 0) return terminal;
  if (strategy === "ai") {
    const maxTokens = policy.aiRemaining ?? 0;
    return Number.isSafeInteger(maxTokens) && maxTokens > 0
      ? { kind: "ai", depth: depth + 1, failure, maxTokens }
      : { kind: "ask", failure };
  }
  const branch: Transition = policy.hasBranch
    ? { kind: "branch", depth: depth + 1, failure }
    : terminal;
  if (strategy === "branch") return branch;
  if (
    ["amount_missing", "amount_ambiguous", "currency", "low_confidence", "missing"].includes(code)
  )
    return { kind: "ask", failure };
  if (
    safe &&
    (code === "transient" || code === "offline" || (strategy === "retry" && code === "failed")) &&
    Number.isInteger(attempt) &&
    attempt >= 1 &&
    attempt < 3
  ) {
    const offline = code === "offline";
    const base = offline ? Math.min(60000, 1000 * 2 ** (policy.waits ?? 0)) : 1000 * attempt;
    const delayMs = Math.max(
      failure.retryAfterMs ?? 0,
      Math.ceil(base * (1 + 0.15 * (policy.jitter ?? Math.random)())),
    );
    if (Number.isSafeInteger(delayMs) && delayMs > 0 && delayMs < (policy.remainingMs ?? Infinity))
      return { kind: offline ? "wait" : "retry", delayMs, failure };
  }
  return branch;
}

export type AssistanceRequest = ModelJob & {
  kind: "diagnose";
  diagnosis: { enabled: true; maxTokens: number };
};

/** Передайте job => infer(job, modelContext). Адаптер 16 резервирует квоту.
 * Передаём только диагностику, без документа и пути. Доступно лишь предложение. */
export async function requestAssistance(
  transition: Transition,
  infer: (job: AssistanceRequest) => Promise<Pick<TypedOutput, "status" | "rows">>,
) {
  if (transition.kind !== "ai") return;
  const { code, itemId, version, nodeId, attempt } = transition.failure;
  const { status, rows } = await infer({
    kind: "diagnose",
    instruction: "Объясни причину сбоя и предложи исправление для проверки пользователем.",
    diagnosis: { enabled: true, maxTokens: transition.maxTokens },
    items: [
      {
        id: itemId,
        version: version ?? attempt,
        value: { nodeId, code, description: descriptions[code], attempt, depth: transition.depth },
      },
    ],
  });
  const row = rows[0];
  if (
    status !== "proposal" ||
    rows.length !== 1 ||
    row?.id !== itemId ||
    !row.reason.trim() ||
    !row.value ||
    typeof row.value !== "object" ||
    !("proposal" in row.value) ||
    typeof row.value.proposal !== "string" ||
    !row.value.proposal.trim()
  )
    throw new LocalError("invalid_input");
  return { explanation: row.reason, draft: row.value.proposal };
}

/** Только неуспешные объекты. Версии старых входов не затираются при явной замене. */
export function planRetry(options: {
  runId: string;
  failed: readonly Failure[];
  selected: readonly string[];
  replacements?: ReadonlyMap<string, AutomationItem>;
  summary?: EffectReceipt["state"];
  additionalSummary?: boolean;
}) {
  const selected = new Set(options.selected);
  const items = [];
  for (const failure of options.failed) {
    if (
      failure.code === "unknown_effect" ||
      failure.code === "cancelled" ||
      !selected.delete(failure.itemId)
    )
      continue;
    const replacement = options.replacements?.get(failure.itemId);
    if (replacement && replacement.id !== failure.itemId) throw new LocalError("invalid_input");
    items.push({ failure, replacement });
  }
  const sendSummary =
    items.length > 0 &&
    (options.summary === undefined ||
      options.summary === "rejected" ||
      (options.summary === "confirmed" && options.additionalSummary === true));
  return { parentRunId: options.runId, items, sendSummary };
}
