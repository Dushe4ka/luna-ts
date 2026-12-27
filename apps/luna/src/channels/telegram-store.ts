import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readTextBounded, tryFileLock, userConfigDir } from "@luna/core";
import { writePrivate } from "../config/files.ts";
import { protect, unprotect } from "../extensions/secret-win32.ts";

export type Delivery = "sent" | "failed" | "unknown";
type Owner = { id: number; account: string; binding: string; startMessage: number };
export type Bot = { token: string; id: number; bot: string; enabled: boolean; owner?: Owner };
type Env = Record<string, string | undefined>;

export const validId = (id: unknown): id is number =>
  typeof id === "number" && Number.isSafeInteger(id) && id > 0;
export const validToken = (s: unknown): s is string =>
  typeof s === "string" && s.length <= 256 && /^[1-9]\d{0,15}:[a-zA-Z0-9_-]+$/.test(s);
export const validName = (s: unknown): s is string =>
  typeof s === "string" && /^[a-zA-Z0-9_]{1,32}$/.test(s);

const windows = process.platform === "win32";
// Окно дедупликации ограничено и по возрасту, и по числу попыток.
const DELIVERY_TTL = 30 * 86_400_000;
const DELIVERY_LIMIT = 100_000;

function privatePath(path: string, directory = false): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    (!windows && (stat.mode & 0o077 || stat.uid !== process.getuid?.()))
  )
    throw new Error("Unsafe Telegram storage");
  return true;
}

function readBot(path: string): Bot {
  const raw = readTextBounded(path, 8192);
  const data = JSON.parse(windows ? unprotect(raw) : raw);
  const owner = data.owner;
  if (
    !validId(data.id) ||
    !validName(data.bot) ||
    !validToken(data.token) ||
    typeof data.enabled !== "boolean" ||
    (owner !== undefined &&
      (!validId(owner.id) ||
        (owner.startMessage !== 0 && !validId(owner.startMessage)) ||
        typeof owner.account !== "string" ||
        !/^(@[a-zA-Z0-9_]{1,32} · )?\d+$/.test(owner.account) ||
        owner.account.split(" · ").at(-1) !== String(owner.id) ||
        typeof owner.binding !== "string" ||
        !/^[a-f0-9]{48}$/.test(owner.binding)))
  )
    throw new Error("Invalid Telegram settings");
  return data;
}

export class TelegramBusy extends Error {}

function prepareJournal(db: Database): void {
  db.run("PRAGMA synchronous = FULL");
  db.transaction(() => {
    db.run("CREATE TABLE IF NOT EXISTS cursor(bot INTEGER PRIMARY KEY, next INTEGER, at INTEGER)");
    // Только идентификатор для отзыва, если файл с токеном станет нечитаемым.
    db.run(
      "CREATE TABLE IF NOT EXISTS active(id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL)",
    );
    const legacy =
      db.query("SELECT 1 FROM pragma_table_info('delivery') WHERE name='at'").get() === null &&
      db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery'").get() !== null;
    if (legacy) db.run("ALTER TABLE delivery RENAME TO legacy_delivery");
    db.run(`CREATE TABLE IF NOT EXISTS delivery(
      id INTEGER PRIMARY KEY, binding TEXT NOT NULL, digest TEXT NOT NULL,
      status TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(binding,digest)
    )`);
    const now = Date.now();
    if (legacy) {
      // Старые квитанции без даты получают полное окно, включая неизвестные исходы.
      db.query(`INSERT INTO delivery(binding,digest,status,at)
        SELECT binding,digest,status,? FROM legacy_delivery`).run(now);
      db.run("DROP TABLE legacy_delivery");
    }
    db.run("CREATE INDEX IF NOT EXISTS delivery_age ON delivery(at)");
    db.query("DELETE FROM delivery WHERE at <= ?").run(now - DELIVERY_TTL);
    db.query("DELETE FROM delivery WHERE id <= (SELECT max(id) FROM delivery) - ?").run(
      DELIVERY_LIMIT,
    );
  })();
}

/** В одном профиле один бот. Lock живёт до stop, чужой живой процесс его не теряет. */
export class TelegramStore {
  private constructor(
    private readonly file: string,
    private readonly db: Database,
    private readonly unlock: () => void,
    public saved: Bot | null,
    public damaged: boolean,
  ) {}

  static open(env: Env, create: boolean): TelegramStore | null {
    if (!env.XDG_CONFIG_HOME && !env.HOME && !(windows && (env.USERPROFILE || env.APPDATA)))
      throw new Error("Missing profile");
    const dir = join(userConfigDir(env), "telegram");
    if (!isAbsolute(dir)) throw new Error("Missing profile");
    if (!privatePath(dir, true)) {
      if (!create) return null;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      privatePath(dir, true);
    }
    const file = join(dir, "credentials.json");
    if (!create && !privatePath(file)) return null;
    const unlock = tryFileLock(join(dir, "transport.lock"), { staleMs: Infinity });
    if (!unlock) throw new TelegramBusy();
    let db: Database | undefined;
    try {
      const present = privatePath(file);
      let saved: Bot | null = null;
      if (present) {
        try {
          saved = readBot(file);
        } catch (error) {
          // Разрешаем явное восстановление содержимого, сохраняя проверки прав и блокировки.
          if ((error as NodeJS.ErrnoException).syscall) throw error;
        }
      }
      const path = join(dir, "delivery.db");
      if (!privatePath(path)) writeFileSync(path, "", { flag: "wx", mode: 0o600 });
      db = new Database(path, { readwrite: true });
      prepareJournal(db);
      const store = new TelegramStore(file, db, unlock, saved, present && !saved);
      if (!store.damaged) db.transaction(() => store.track(saved?.owner?.binding))();
      return store;
    } catch (error) {
      db?.close();
      unlock();
      throw error;
    }
  }

  private tracked(): string | undefined {
    return this.db.query<{ binding: string }, []>("SELECT binding FROM active WHERE id=1").get()
      ?.binding;
  }

  private track(binding: string | undefined): void {
    if (binding === this.tracked()) return;
    this.db.query("DELETE FROM delivery WHERE binding <> ?").run(binding ?? "");
    if (binding) this.db.query("INSERT OR REPLACE INTO active VALUES(1,?)").run(binding);
    else this.db.run("DELETE FROM active");
  }

  save(bot: Bot | null): string | undefined {
    const previous = this.saved?.owner?.binding ?? this.tracked();
    privatePath(this.file);
    // Проверяем возможность записи журнала до замены файла. Ошибка файла откатит журнал.
    this.db
      .transaction(() => {
        this.track(bot?.owner?.binding);
        if (bot) {
          const raw = JSON.stringify(bot);
          writePrivate(this.file, windows ? protect(raw) : raw);
        } else rmSync(this.file, { force: true });
      })
      .exclusive();
    this.saved = bot;
    this.damaged = false;
    return previous;
  }

  offset(id: number): number {
    // После недели тишины Telegram может выбрать случайный начальный update_id.
    return (
      this.db
        .query<{ next: number }, [number, number]>(
          "SELECT next FROM cursor WHERE bot = ? AND at > ?",
        )
        .get(id, Date.now() - 7 * 86_400_000)?.next ?? 0
    );
  }

  advance(id: number, next: number): void {
    this.db.query("INSERT OR REPLACE INTO cursor VALUES (?, ?, ?)").run(id, next, Date.now());
  }

  /** До первого сетевого байта сохраняем unknown. Перезапуск не повторяет попытку вслепую. */
  reserve(binding: string, key: string): void {
    const now = Date.now();
    this.db.transaction(() => {
      this.db.query("DELETE FROM delivery WHERE at <= ?").run(now - DELIVERY_TTL);
      const { lastInsertRowid } = this.db
        .query("INSERT INTO delivery(binding,digest,status,at) VALUES (?,?,'unknown',?)")
        .run(binding, digestOf(key), now);
      // Первичный ключ даёт границу без пересчёта таблицы при каждой отправке.
      if (lastInsertRowid > DELIVERY_LIMIT)
        this.db
          .query("DELETE FROM delivery WHERE id <= ?")
          .run(Number(lastInsertRowid) - DELIVERY_LIMIT);
    })();
  }

  result(binding: string, key: string): Delivery | undefined {
    return this.db
      .query<{ status: Delivery }, [string, string, number]>(
        "SELECT status FROM delivery WHERE binding = ? AND digest = ? AND at > ?",
      )
      .get(binding, digestOf(key), Date.now() - DELIVERY_TTL)?.status;
  }

  settle(binding: string, key: string, status: Delivery): void {
    this.db
      .query("UPDATE delivery SET status = ? WHERE binding = ? AND digest = ?")
      .run(status, binding, digestOf(key));
  }

  close(): void {
    try {
      this.db.close();
    } finally {
      this.unlock();
    }
  }
}

const digestOf = (key: string) => createHash("sha256").update(key).digest("hex");
