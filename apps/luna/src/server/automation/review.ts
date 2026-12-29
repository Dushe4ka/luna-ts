import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { initAutomationReviewSchema } from "@luna/core";
import type { AutomationPermission } from "@luna/protocol";
import { sameBinding } from "../planner-delivery.ts";
import {
  type AccessContext,
  type AutomationChannel,
  authorize,
  type Decision,
  type EffectRequest,
} from "./access.ts";

/** Проверенный сервером пользователь и канал, в котором показана кнопка. */
export interface Actor {
  ownerId: string;
  projectId: string;
  sessionId: string;
  source: "desktop" | "tui" | "telegram";
  channel?: AutomationChannel;
}

export interface Ticket {
  reviewId: string;
  revision: number;
}

/** Разовое разрешение готового шага. Не заменяет права версии AutomationGrant. */
export interface Grant extends Ticket {
  grantId: string;
  expiresAt: number;
}

export interface ReviewOperation {
  ctx: AccessContext;
  effect: EffectRequest;
}

export interface Revocation {
  /** Обе записи в БД выполняются в транзакции отзыва. */
  hideSamples(grantId: string): void;
  cancelDeliveries(grantId: string): void;
  /** Только после фиксации внешней транзакции. */
  cancelActive(grantId: string): void;
}

const hash = (values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");

function channelKey(channel?: AutomationChannel) {
  if (!channel) return null;
  return [
    channel.id,
    channel.version,
    channel.projectKey,
    channel.historyVersion,
    channel.threadId,
    channel.shared,
    channel.control,
    channel.access,
    channel.noFiles,
  ];
}

function actorKey(ctx: AccessContext, actor: Actor) {
  const { ownerId, projectId, sessionId, source, channel } = actor;
  if (
    ownerId !== ctx.grant.ownerId ||
    projectId !== ctx.grant.projectId ||
    sessionId !== ctx.grant.sessionId
  )
    throw unavailable();
  if (source === "telegram") {
    if (
      !channel ||
      !sameBinding(channel, ctx.current.channel ?? null) ||
      channel.control === "limited" ||
      channel.access !== "edit" ||
      channel.noFiles ||
      channel.control !== ctx.current.channel?.control ||
      channel.access !== ctx.current.channel.access ||
      channel.noFiles !== ctx.current.channel.noFiles ||
      channel.shared !== ctx.current.channel.shared
    )
      throw unavailable();
  } else if (channel || (source !== "desktop" && source !== "tui")) throw unavailable();
  return hash([ownerId, projectId, sessionId, source, channelKey(channel)]);
}

function permissionKey(p: AutomationPermission) {
  if (p.kind === "notify" && p.target === "telegram")
    return [p.kind, p.recipient.ref, p.target, p.bindingRevision];
  return [p.kind, p.kind === "notify" ? p.recipient.ref : p.resource];
}

/** В БД нет тела вызова, адреса, ключей и документа. Поля в стабильном порядке. */
function operationKey(
  { grant, scope, current, environment }: AccessContext,
  effect: EffectRequest,
) {
  const { permission: p } = effect;
  const c = scope.connection;
  return hash([
    grant.id,
    grant.automationId,
    grant.version,
    grant.revision,
    grant.ownerId,
    grant.projectId,
    grant.sessionId,
    grant.mode,
    grant.permissions.map(permissionKey),
    current.mode,
    scope.origin,
    scope.profileId,
    channelKey(scope.channel),
    channelKey(current.channel),
    c && [c.id, c.revision, c.network, c.purpose, c.url],
    environment.profileFingerprint,
    environment.policyFingerprint,
    effect.operationId,
    effect.nodeId,
    effect.digest,
    p && permissionKey(p),
    effect.review,
    effect.risky,
  ]);
}

const unavailable = () => new Error("Подтверждение недоступно или устарело.");

/** Использует соединение журнала. lookup заново читает шаг, версию и права без сети. */
export class AutomationReviews {
  constructor(
    private readonly db: Database,
    private readonly lookup: (reviewId: string) => ReviewOperation | null,
    private readonly now: () => number = Date.now,
  ) {
    initAutomationReviewSchema(db);
    if (db.query("SELECT 1 FROM automation_reviews WHERE schema_version <> 1 LIMIT 1").get())
      throw new Error("Неизвестный формат подтверждений автоматизаций.");
    db.run("CREATE TEMP TABLE IF NOT EXISTS automation_cancellations(id TEXT PRIMARY KEY)");
  }

  /** Создание вместе с ожидающим шагом в одной транзакции вызывающей стороны. */
  issue(ctx: AccessContext, effect: EffectRequest, actor: Actor, expiresAt: number): Ticket {
    if (
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= this.now() ||
      authorize(ctx, effect) !== "ask"
    )
      throw unavailable();
    const reviewId = randomUUID();
    const result = this.db
      .query(`INSERT INTO automation_reviews
      (review_id,grant_id,session_id,call_key,operation,actor,expires_at,revision,status)
      VALUES (?,?,?,?,?,?,?,1,'pending') ON CONFLICT(grant_id,call_key) DO NOTHING`)
      .run(
        reviewId,
        ctx.grant.id,
        ctx.grant.sessionId,
        hash([effect.operationId]),
        operationKey(ctx, effect),
        actorKey(ctx, actor),
        expiresAt,
      );
    if (result.changes !== 1) throw unavailable();
    return { reviewId, revision: 1 };
  }

  approve(ticket: Ticket, actor: Actor): Grant {
    return this.resolve(ticket, actor, "approved");
  }

  reject(ticket: Ticket, actor: Actor): void {
    this.resolve(ticket, actor, "rejected");
  }

  private resolve(ticket: Ticket, actor: Actor, status: "approved" | "rejected"): Grant {
    return this.db
      .transaction(() => {
        const pending = this.lookup(ticket.reviewId);
        if (!pending || authorize(pending.ctx, pending.effect) === "deny") throw unavailable();
        const { ctx, effect } = pending;
        const result = this.db
          .query<
            Grant,
            [string, string, number, string, string, number]
          >(`UPDATE automation_reviews SET status=?,revision=revision+1
            WHERE schema_version=1 AND review_id=? AND revision=? AND status='pending'
            AND operation=? AND actor=? AND expires_at>?
            RETURNING review_id AS reviewId,revision,grant_id AS grantId,expires_at AS expiresAt`)
          .get(
            status,
            ticket.reviewId,
            ticket.revision,
            operationKey(ctx, effect),
            actorKey(ctx, actor),
            this.now(),
          );
        if (!result) throw unavailable();
        return result;
      })
      .immediate();
  }

  /** Вызывать внутри транзакции перехода шага в готовность, до передачи адаптеру. */
  consume(once: Grant, ctx: AccessContext, effect: EffectRequest): Decision {
    return this.db
      .transaction(() => {
        if (once.grantId !== ctx.grant.id || authorize(ctx, effect) === "deny") return "deny";
        const pending = this.lookup(once.reviewId);
        const key = operationKey(ctx, effect);
        if (
          !pending ||
          authorize(pending.ctx, pending.effect) === "deny" ||
          key !== operationKey(pending.ctx, pending.effect)
        )
          return "deny";
        const result = this.db
          .query(`UPDATE automation_reviews SET status='consumed',revision=revision+1
            WHERE schema_version=1 AND review_id=? AND revision=? AND status='approved'
            AND operation=? AND expires_at=? AND expires_at>?`)
          .run(once.reviewId, once.revision, key, once.expiresAt, this.now());
        return result.changes === 1 ? "allow" : "deny";
      })
      .immediate();
  }

  revoke(grantId: string, hooks: Revocation): void {
    const deferred = this.db.inTransaction ? randomUUID() : null;
    this.db
      .transaction(() => {
        this.db
          .query(`UPDATE automation_reviews SET status='revoked',revision=revision+1
            WHERE schema_version=1 AND grant_id=? AND status IN ('pending','approved')`)
          .run(grantId);
        hooks.cancelDeliveries(grantId);
        hooks.hideSamples(grantId);
        if (deferred)
          this.db.run("INSERT INTO temp.automation_cancellations VALUES (?)", [deferred]);
      })
      .immediate();
    if (!deferred) {
      hooks.cancelActive(grantId);
      return;
    }
    // Вложенная transaction освобождает лишь SAVEPOINT. После выхода из синхронной
    // внешней transaction останется метка именно этой попытки, только если был COMMIT.
    queueMicrotask(() => this.cancelAfterCommit(deferred, () => hooks.cancelActive(grantId)));
  }

  private cancelAfterCommit(id: string, cancel: () => void): void {
    try {
      // Явный BEGIN в отличие от db.transaction может пережить текущий такт.
      if (this.db.inTransaction) {
        setTimeout(() => this.cancelAfterCommit(id, cancel), 10).unref();
        return;
      }
      const removed = this.db.query("DELETE FROM temp.automation_cancellations WHERE id=?").run(id);
      if (!removed.changes) return;
    } catch (error) {
      // Соединение могли закрыть либо откатить вместе с созданием временной таблицы.
      if (
        error instanceof Error &&
        /Database has closed|no such table: temp\.automation_cancellations/.test(error.message)
      )
        return;
      throw error;
    }
    cancel();
  }
}
