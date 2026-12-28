import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { totalTokens, Usage } from "@luna/protocol";
import { cost, type ModelInfo } from "../models/catalog.ts";

interface Cap {
  tokens?: number;
  usd?: number;
}
export interface SpendRequest {
  connection: string;
  automationId: string | null;
  runId: string;
  nodeId: string;
  /** Stable per logical model call, including across worker restarts. */
  attemptKey: string;
  input: number;
  output: number;
  info: ModelInfo;
  zone?: string;
  limits: Partial<Record<"block" | "run" | "day" | "month", Cap>> & {
    minute?: number;
    hour?: number;
  };
}
export interface Reservation {
  id: string;
}
export interface Delay {
  reason: "price" | "block" | "run" | "day" | "month" | "minute" | "hour" | "attempts" | "retry";
  until: number | null;
}

function boundary(now: number, zone: string, period: "day" | "month") {
  const fmt = new Intl.DateTimeFormat("en", {
    timeZone: zone,
    year: "numeric",
    month: "numeric",
    ...(period === "day" ? { day: "numeric" } : {}),
  });
  const label = fmt.format(now);
  let lo = now,
    hi = now + (period === "day" ? 3 : 35) * 86400000;
  while (hi - lo > 1) {
    const mid = Math.floor((hi + lo) / 2);
    if (fmt.format(mid) === label) lo = mid;
    else hi = mid;
  }
  return hi;
}

export class AutomationBudgets {
  constructor(private db: Database) {
    db.exec(`
 CREATE TABLE IF NOT EXISTS automation_spend(
 id TEXT PRIMARY KEY, connection TEXT, automation TEXT, run TEXT, node TEXT, attempt TEXT,
 stamp INTEGER, tokens INTEGER, usd REAL, pricing TEXT, settled INTEGER DEFAULT 0);
 CREATE INDEX IF NOT EXISTS spend_connection ON automation_spend(connection,stamp);
 CREATE INDEX IF NOT EXISTS spend_period ON automation_spend(automation,stamp);
 CREATE INDEX IF NOT EXISTS spend_run ON automation_spend(automation,run,node,attempt);
 CREATE TABLE IF NOT EXISTS automation_period(automation TEXT,period TEXT,start INTEGER,end INTEGER,PRIMARY KEY(automation,period));
 CREATE TABLE IF NOT EXISTS automation_backoff(connection TEXT PRIMARY KEY,deadline INTEGER);`);
  }

  penalize(connection: string, deadline: number) {
    this.db
      .query(
        "INSERT INTO automation_backoff VALUES(?,?) ON CONFLICT DO UPDATE SET deadline=max(deadline,excluded.deadline)",
      )
      .run(connection, deadline);
  }

  reserve(req: SpendRequest, now: number): Reservation | Delay {
    return this.db
      .transaction((): Reservation | Delay => {
        const {
          connection,
          automationId: a,
          runId: r,
          nodeId: n,
          attemptKey: k,
          input,
          output,
          limits,
          info,
        } = req;
        const { inputPrice: i, outputPrice: o, cacheReadPrice, cacheWritePrice } = info;
        if (
          !connection ||
          !k ||
          ![input, output, now].every(Number.isSafeInteger) ||
          input < 0 ||
          output < 1 ||
          [i, o, cacheReadPrice, cacheWritePrice].some(
            (v) => v !== null && (!Number.isFinite(v) || v < 0),
          )
        )
          throw Error("invalid_budget");
        const tokens = input + output;
        const usd =
          i === null || o === null
            ? null
            : (input * Math.max(i, cacheReadPrice ?? i, cacheWritePrice ?? i) + output * o) / 1e6;
        const retry = this.db
          .query<{ deadline: number }, [string]>(
            "SELECT deadline FROM automation_backoff WHERE connection=?",
          )
          .get(connection);
        if (retry && retry.deadline > now) return { reason: "retry", until: retry.deadline };
        if (a !== null) {
          if (!a || !r || !n) throw Error("invalid_scope");
          if (
            this.db
              .query(
                "SELECT 1 FROM automation_spend WHERE automation=? AND run=? AND node=? AND attempt=? LIMIT 1 OFFSET 2",
              )
              .get(a, r, n, k)
          )
            return { reason: "attempts", until: null };
          for (const reason of ["block", "run", "day", "month"] as const) {
            let where = "automation=?",
              until: number | null = null;
            const args: (string | number)[] = [a];
            if (reason === "day" || reason === "month") {
              const row = this.db
                .query<{ start: number; end: number }, [string, string]>(
                  "SELECT start,end FROM automation_period WHERE automation=? AND period=?",
                )
                .get(a, reason);
              let start = row?.start ?? now;
              until = row?.end ?? 0;
              if (!row || until <= now) {
                start = row?.end ?? now;
                until = boundary(now, req.zone ?? "UTC", reason);
                this.db
                  .query("INSERT OR REPLACE INTO automation_period VALUES(?,?,?,?)")
                  .run(a, reason, start, until);
              }
              where += " AND stamp>=?";
              args.push(start);
            } else {
              where += " AND run=?";
              args.push(r);
              if (reason === "block") {
                where += " AND node=?";
                args.push(n);
              }
            }
            const cap = limits[reason];
            if (!cap) continue;
            if (Object.values(cap).some((v) => !Number.isFinite(v) || v < 0))
              throw Error("invalid_cap");
            const used = this.db
              .query<{ t: number; u: number; unknown: number }, (string | number)[]>(
                `SELECT coalesce(sum(tokens),0) t,coalesce(sum(usd),0) u,count(*)-count(usd) unknown FROM automation_spend WHERE ${where}`,
              )
              .get(...args);
            if (!used) throw Error("missing_budget");
            if (cap.usd !== undefined && (usd === null || used.unknown))
              return { reason: "price", until: null };
            if (
              used.t + tokens > (cap.tokens ?? Infinity) ||
              used.u + (usd ?? 0) > (cap.usd ?? Infinity)
            )
              return { reason, until };
          }
        }
        for (const reason of ["minute", "hour"] as const) {
          const limit = limits[reason];
          if (limit === undefined) continue;
          if (!Number.isSafeInteger(limit) || limit < 1) return { reason, until: null };
          const width = reason === "minute" ? 60000 : 3600000;
          const row = this.db
            .query<{ stamp: number }, [string, number, number]>(
              "SELECT stamp FROM automation_spend WHERE connection=? AND stamp>? ORDER BY stamp DESC LIMIT 1 OFFSET ?",
            )
            .get(connection, now - width, limit - 1);
          if (row) return { reason, until: row.stamp + width };
        }
        const id = randomUUID();
        this.db
          .query("INSERT INTO automation_spend VALUES(?,?,?,?,?,?,?,?,?,?,0)")
          .run(
            id,
            connection,
            a,
            r,
            n,
            k,
            now,
            tokens,
            usd,
            JSON.stringify({ inputPrice: i, outputPrice: o, cacheReadPrice, cacheWritePrice }),
          );
        return { id };
      })
      .immediate();
  }

  settle(id: string, actual: Usage | null): void {
    if (!actual) return;
    const usage = Usage.parse(actual);
    const row = this.db
      .query<{ pricing: string }, [string]>(
        "SELECT pricing FROM automation_spend WHERE id=? AND settled=0",
      )
      .get(id);
    if (row)
      this.db
        .query("UPDATE automation_spend SET settled=1,tokens=?,usd=? WHERE id=? AND settled=0")
        .run(totalTokens(usage), cost(usage, JSON.parse(row.pricing)), id);
  }
}
