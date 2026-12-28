import type { Database } from "bun:sqlite";
import type { AutomationSettings, ScheduleRule } from "@luna/protocol";

/** id — стабильная ссылка на источник версии, продолжение или аренду конкретного поколения. */
export interface Wake {
  id: string;
  kind: "schedule" | "wait" | "retry" | "group" | "delivery" | "lease";
  at: number;
}

export interface WakePlan {
  localDelivery?: boolean;
  rule:
    | Exclude<ScheduleRule, { type: "once" | "event" }>
    | { type: "interval"; seconds: number }
    | null;
  zone: string;
  miss: NonNullable<AutomationSettings["miss"]>;
  queueLimit: number;
}

interface Row extends Wake {
  plan: string | null;
  through: number | null;
  remaining: number | null;
}

const INDEPENDENT =
  "(kind IN ('lease','delivery') OR (kind='schedule' AND json_extract(plan,'$.localDelivery')=1))";
const ACTIVE = "paused = 0";

/** Очередь EventLog. Тело шага, разрешения и результаты остаются в хранилищах владельцев. */
export class AutomationWaits {
  constructor(private readonly db: Database) {
    this.write(() => {
      db.run(`CREATE TABLE IF NOT EXISTS automation_wakes(
        kind TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
        plan TEXT, through INTEGER, remaining INTEGER, schemaVersion INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(kind,id))`);
      db.run(`CREATE INDEX IF NOT EXISTS automation_wake_unknown_v1
        ON automation_wakes(id) WHERE schemaVersion<>1`);
      if (db.query("SELECT 1 FROM automation_wakes WHERE schemaVersion<>1 LIMIT 1").get())
        throw new Error("Неизвестная версия очереди пробуждений.");
      db.run(`CREATE INDEX IF NOT EXISTS automation_wake_due
        ON automation_wakes(at,id,kind) WHERE ${ACTIVE}`);
      db.run(`CREATE INDEX IF NOT EXISTS automation_wake_independent_v2
        ON automation_wakes(at,id,kind) WHERE ${ACTIVE} AND ${INDEPENDENT}`);
      db.run(`CREATE INDEX IF NOT EXISTS automation_wake_ready
        ON automation_wakes((through IS NOT NULL),at,id,kind) WHERE ${ACTIVE}`);
    });
  }

  write<T>(change: () => T): T {
    return this.db.transaction(change).immediate();
  }

  /** Повторная запись заменяет срок, но не снимает паузу. */
  enqueue(wake: Wake, plan?: WakePlan): void {
    if (!wake.id || !Number.isSafeInteger(wake.at) || (wake.kind === "schedule") !== !!plan)
      throw new Error("Проверьте идентификатор, срок и тип пробуждения.");
    this.db
      .query(`INSERT INTO automation_wakes(kind,id,at,plan) VALUES(?,?,?,?)
      ON CONFLICT(kind,id) DO UPDATE SET at=excluded.at,plan=excluded.plan,
      through=NULL,remaining=NULL`)
      .run(wake.kind, wake.id, wake.at, plan ? JSON.stringify(plan) : null);
  }

  pause(id: string, kind: Exclude<Wake["kind"], "lease"> = "schedule"): void {
    this.db.query("UPDATE automation_wakes SET paused=1 WHERE kind=? AND id=?").run(kind, id);
  }

  /** Окончание паузы фиксируем отдельно от ожидания свободного слота. Уже начатую очередь сохраняем. */
  resume(id: string, now: number, kind: Exclude<Wake["kind"], "lease"> = "schedule"): void {
    this.db
      .query(`UPDATE automation_wakes SET paused=0,
      through=CASE WHEN kind='schedule' AND at<?1 THEN coalesce(through,?1) ELSE through END
      WHERE kind=?2 AND id=?3 AND paused=1`)
      .run(now, kind, id);
  }

  cancel(id: string, kind: Wake["kind"]): void {
    this.db.query("DELETE FROM automation_wakes WHERE kind=? AND id=?").run(kind, id);
  }

  nextAt(available: boolean): number | null {
    const filter = available ? ACTIVE : `${ACTIVE} AND ${INDEPENDENT}`;
    return (
      this.db
        .query<{ at: number }, []>(`SELECT at FROM automation_wakes
      WHERE ${filter} ORDER BY at LIMIT 1`)
        .get()?.at ?? null
    );
  }

  /** Выбор и сдвиг курсора вызываются только внутри одной write вместе с приёмом продолжений. */
  due(now: number, available: boolean, liveAfter: number) {
    const select = `SELECT * FROM automation_wakes WHERE ${ACTIVE} AND at<=?`;
    let row = this.db
      .query<Row, [number]>(`${select} AND ${INDEPENDENT} ORDER BY at,id,kind LIMIT 1`)
      .get(now);
    if (available && !row) {
      row =
        this.db
          .query<Row, [number, number]>(`${select} AND at>? AND through IS NULL
        ORDER BY at,id,kind LIMIT 1`)
          .get(now, liveAfter) ??
        this.db
          .query<Row, [number]>(`${select} ORDER BY through IS NOT NULL,at,id,kind LIMIT 1`)
          .get(now);
    }
    if (!row) return null;
    const { plan, through, remaining, id, kind, at } = row;
    const wake = { id, kind, at };
    return { wake, plan: plan ? (JSON.parse(plan) as WakePlan) : null, through, remaining };
  }

  advance(id: string, at: number, through: number | null, remaining: number | null): void {
    this.db
      .query(`UPDATE automation_wakes SET at=?,through=?,remaining=?
      WHERE kind='schedule' AND id=?`)
      .run(at, through, remaining, id);
  }
}
