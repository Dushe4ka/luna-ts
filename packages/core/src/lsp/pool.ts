/**
 * Пул языковых серверов (R9): один сервер на пару (корень, язык) на процесс. Простой без
 * запросов закрывает сервер; упавший перезапускается следующим вызовом, но после
 * `maxCrashes` падений за `crashWindowMs` вызовы отказывают до конца окна. При выходе
 * процесса Luna все серверы убиваются синхронно (иначе язык-сервер — своя группа процессов —
 * остался бы сиротой).
 */
import { LunaError } from "../errors.ts";
import type { AbsPath } from "../platform/paths.ts";
import type { PipedProcess } from "../platform/process.ts";
import { LspClient, type LspClientOptions } from "./client.ts";

export interface LspPoolOptions {
  /** Простой до закрытия сервера, мс (по умолчанию 600 000). */
  idleMs?: number;
  /** Окно подсчёта падений, мс (по умолчанию 300 000). */
  crashWindowMs?: number;
  /** Сколько падений в окне выключает сервер до конца окна (по умолчанию 3). */
  maxCrashes?: number;
  /** Запуск клиента (тесты подменяют); по умолчанию {@link LspClient.start}. */
  start?: (opts: LspClientOptions) => Promise<LspClient>;
  initTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export const LSP_IDLE_MS = 600_000;
export const LSP_CRASH_WINDOW_MS = 300_000;
export const LSP_MAX_CRASHES = 3;

interface Entry {
  /** Старт сервера; конкурентные вызовы с тем же ключом ждут его же. */
  starting: Promise<LspClient>;
  /** Запущенный клиент (после успешного старта). */
  client?: LspClient;
  timer?: ReturnType<typeof setTimeout>;
  /** Процесс сервера с момента запуска (`onSpawn`), чтобы `killAll` убил и стартующий. */
  proc?: PipedProcess;
}

export class LspPool {
  private readonly entries = new Map<string, Entry>();
  /** Время падений по ключу (мс), только внутри окна. */
  private readonly crashes = new Map<string, number[]>();
  private readonly idleMs: number;
  private readonly crashWindowMs: number;
  private readonly maxCrashes: number;
  private readonly startClient: (opts: LspClientOptions) => Promise<LspClient>;
  private readonly timeouts: Pick<LspClientOptions, "initTimeoutMs" | "requestTimeoutMs">;

  constructor(opts: LspPoolOptions = {}) {
    this.idleMs = opts.idleMs ?? LSP_IDLE_MS;
    this.crashWindowMs = opts.crashWindowMs ?? LSP_CRASH_WINDOW_MS;
    this.maxCrashes = opts.maxCrashes ?? LSP_MAX_CRASHES;
    this.startClient = opts.start ?? ((o) => LspClient.start(o));
    this.timeouts = {};
    if (opts.initTimeoutMs !== undefined) this.timeouts.initTimeoutMs = opts.initTimeoutMs;
    if (opts.requestTimeoutMs !== undefined) this.timeouts.requestTimeoutMs = opts.requestTimeoutMs;
  }

  /** Сколько серверов (запущенных и запускаемых) в пуле. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Живой клиент для (`root`, `language`): из пула или новый. Мёртвый клиент из пула
   * закрывается (процесс убивается) и считается падением. Каждый вызов перезапускает таймер
   * простоя.
   */
  async client(
    root: AbsPath,
    language: string,
    argv: readonly string[],
    env: Record<string, string | undefined>,
  ): Promise<LspClient> {
    const key = `${root}\0${language}`;
    let entry = this.entries.get(key);
    if (entry?.client !== undefined && !entry.client.alive) {
      const dead = entry.client;
      this.drop(key, entry);
      this.recordCrash(key);
      // падение или закрытое соединение при живом процессе — процесс не должен пережить пул
      await dead.close().catch(() => {});
      entry = this.entries.get(key); // пока ждали, другой вызов мог начать новый старт
    }
    if (entry === undefined) {
      this.checkCrashes(key);
      entry = this.launch(key, { argv, root, env, ...this.timeouts });
    }
    const client = await entry.starting;
    // таймер простоя — от готового клиента: долгий старт не съедает время простоя
    this.touch(key, entry);
    return client;
  }

  /** Закрыть все серверы (`shutdown` → `exit` → kill). */
  async closeAll(): Promise<void> {
    const entries = [...this.entries.values()];
    for (const entry of entries) clearTimeout(entry.timer);
    this.entries.clear();
    await Promise.all(
      entries.map(async (entry) => {
        try {
          await (await entry.starting).close();
        } catch {
          // не запустился — закрывать нечего
        }
      }),
    );
  }

  /** Убить все серверы синхронно (выход процесса Luna). */
  killAll(): void {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      if (entry.client !== undefined) {
        entry.client.kill();
      } else {
        // ещё стартует: процесс убивается сразу (в `exit` асинхронного «потом» не будет)
        entry.proc?.kill();
        entry.starting.then((c) => c.kill()).catch(() => {});
      }
    }
  }

  private launch(key: string, opts: LspClientOptions): Entry {
    // `onSpawn` зовётся синхронно внутри `startClient`, поэтому запись создаётся заранее
    const entry = {} as Entry;
    try {
      entry.starting = this.startClient({
        ...opts,
        onSpawn: (proc) => {
          entry.proc = proc;
        },
      });
    } catch (err) {
      entry.starting = Promise.reject(err);
    }
    entry.starting.catch(() => {}); // отказ отдаётся вызывающим; здесь — только учёт
    entry.starting.then(
      (client) => {
        if (this.entries.get(key) === entry) entry.client = client;
        else client.kill(); // пул закрыли, пока сервер стартовал
      },
      () => {
        if (this.entries.get(key) === entry) this.drop(key, entry);
        this.recordCrash(key);
      },
    );
    this.entries.set(key, entry);
    return entry;
  }

  private touch(key: string, entry: Entry): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.entries.get(key) !== entry) return;
      this.drop(key, entry);
      entry.starting.then((c) => c.close()).catch(() => {});
    }, this.idleMs);
    entry.timer.unref?.();
  }

  private drop(key: string, entry: Entry): void {
    clearTimeout(entry.timer);
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }

  private recent(key: string): number[] {
    const since = Date.now() - this.crashWindowMs;
    const times = (this.crashes.get(key) ?? []).filter((t) => t > since);
    if (times.length > 0) this.crashes.set(key, times);
    else this.crashes.delete(key);
    return times;
  }

  private recordCrash(key: string): void {
    this.crashes.set(key, [...this.recent(key), Date.now()]);
  }

  private checkCrashes(key: string): void {
    if (this.recent(key).length >= this.maxCrashes) {
      throw new LunaError("the language server keeps crashing");
    }
  }
}

let shared: LspPool | undefined;

/** Пул процесса: один на процесс; при первом вызове ставит `exit`-обработчик (`killAll`). */
export function defaultLspPool(): LspPool {
  if (shared === undefined) {
    const pool = new LspPool();
    shared = pool;
    process.once("exit", () => pool.killAll());
  }
  return shared;
}
