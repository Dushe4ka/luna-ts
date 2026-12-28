import type { Database } from "bun:sqlite";
import type { Message, ToolCallBlock, ToolResultBlock, Usage } from "@luna/protocol";
import { emptyUsage } from "@luna/protocol";
import type { EffectRequest } from "./access.ts";
import { checkAccess, identity, type RunContext } from "./model.ts";
import { fingerprint } from "./model-cache.ts";
import { type Actor, AutomationReviews, type Grant, type Ticket } from "./review.ts";

export type { Ticket };
export type Decision = "approve" | "reject";
export interface Reference {
  runId: string;
  stepId: string;
  itemId: string;
  nodeId: string;
  profiles: string[];
}
export interface RunView {
  runId: string;
  status: "ready" | "rejected";
}
export interface Frame {
  ref: Reference;
  binding: string;
  plan?: string;
  revisions?: string[];
  memory?: string;
  choice?: { profile: string; usage: Usage };
  revision: number;
  history: Message[];
  calls: ToolCallBlock[];
  results: ToolResultBlock[];
  usage: Usage;
  pending?: { ticket: Ticket; effect: EffectRequest; grant?: Grant };
  running?: string;
  rejected?: boolean;
  answer?: string;
}
export interface ContinuationOptions {
  db: Database;
  actor: Actor;
  now: () => number;
  /** Re-load the root lease, grant and current parent policy for a pending step. */
  restore: (ref: Reference) => RunContext | null;
}

export class Continuations {
  private reviews: AutomationReviews;
  constructor(
    private opts: ContinuationOptions,
    validate: (frame: Frame, ctx: RunContext) => boolean,
  ) {
    opts.db.run(
      "CREATE TABLE IF NOT EXISTS automation_agent_frames(id TEXT PRIMARY KEY,revision INTEGER,data TEXT,review TEXT UNIQUE)",
    );
    this.reviews = new AutomationReviews(
      opts.db,
      (id) => {
        const frame = this.find(id);
        if (!frame?.pending) return null;
        const ctx = opts.restore(frame.ref);
        if (
          !ctx ||
          identity(ctx) !== frame.binding ||
          ctx.runId !== frame.ref.runId ||
          ctx.stepId !== frame.ref.stepId ||
          ctx.itemId !== frame.ref.itemId ||
          ctx.nodeId !== frame.ref.nodeId
        )
          return null;
        checkAccess(ctx, frame.pending.effect.digest);
        if (!validate(frame, ctx)) return null;
        return { ctx: ctx.access, effect: frame.pending.effect };
      },
      opts.now,
    );
  }
  private find(id: string) {
    const row = this.opts.db
      .query<{ data: string }, [string]>("SELECT data FROM automation_agent_frames WHERE review=?")
      .get(id);
    return row ? (JSON.parse(row.data) as Frame) : null;
  }
  load(ref: Reference, ctx: RunContext): Frame {
    const id = fingerprint(ref);
    const row = this.opts.db
      .query<{ data: string }, [string]>("SELECT data FROM automation_agent_frames WHERE id=?")
      .get(id);
    const binding = identity(ctx);
    if (row) {
      const frame: Frame = JSON.parse(row.data);
      if (frame.binding !== binding || frame.rejected || frame.running)
        throw Error(frame.running ? "unknown_effect" : "stale_step");
      return frame;
    }
    return { ref, binding, revision: 0, history: [], calls: [], results: [], usage: emptyUsage() };
  }
  save(frame: Frame) {
    const id = fingerprint(frame.ref);
    const next = frame.revision + 1;
    const data = JSON.stringify({ ...frame, revision: next });
    const review = frame.pending?.ticket.reviewId ?? null;
    const changed =
      frame.revision === 0
        ? this.opts.db
            .query("INSERT OR IGNORE INTO automation_agent_frames VALUES(?,?,?,?)")
            .run(id, next, data, review)
        : this.opts.db
            .query(
              "UPDATE automation_agent_frames SET revision=?,data=?,review=? WHERE id=? AND revision=?",
            )
            .run(next, data, review, id, frame.revision);
    if (changed.changes !== 1) throw Error("stale_step");
    frame.revision = next;
  }
  pause(frame: Frame, ctx: RunContext, effect: EffectRequest) {
    return this.opts.db
      .transaction(() => {
        const ticket = this.reviews.issue(
          ctx.access,
          effect,
          this.opts.actor,
          this.opts.now() + 86400000,
        );
        frame.pending = { ticket, effect };
        this.save(frame);
        return ticket;
      })
      .immediate();
  }
  resolveApproval(ticket: Ticket, decision: Decision): RunView {
    return this.opts.db
      .transaction((): RunView => {
        const frame = this.find(ticket.reviewId);
        if (!frame?.pending || frame.pending.grant || frame.rejected) throw Error("stale_approval");
        if (decision === "approve")
          frame.pending.grant = this.reviews.approve(ticket, this.opts.actor);
        else if (decision === "reject") {
          this.reviews.reject(ticket, this.opts.actor);
          frame.rejected = true;
        } else throw Error("invalid_decision");
        this.save(frame);
        return { runId: frame.ref.runId, status: frame.rejected ? "rejected" : "ready" };
      })
      .immediate();
  }
  start(frame: Frame, ctx: RunContext, effect: EffectRequest) {
    this.opts.db
      .transaction(() => {
        if (frame.pending) {
          const { grant } = frame.pending;
          if (!grant || this.reviews.consume(grant, ctx.access, effect) !== "allow")
            throw Error("stale_approval");
          delete frame.pending;
        }
        frame.running = effect.operationId;
        this.save(frame);
      })
      .immediate();
  }
}
