// Надзор за локальным сервером Luna: запускает `luna server ensure --json`, следит за здоровьем.
// Правило R1: рантайм-импорта `electron` здесь нет — всё подставляется снаружи (index.ts).
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { ServerConnection, ServerState } from "../shared/bridge.ts";
import { readJson, writeJson } from "./jsonfile.ts";

/** Читаемый поток дочернего процесса (минимум, нужный надзору). */
interface StreamLike {
  on(event: "data", cb: (chunk: Buffer | string) => void): unknown;
}

/** Дочерний процесс (минимум от `ChildProcess`). */
export interface ChildLike {
  stdout: StreamLike | null;
  stderr: StreamLike | null;
  on(event: "close", cb: (code: number | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  kill(): unknown;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; windowsHide: boolean },
) => ChildLike;

type FetchFn = (url: string, init?: RequestInit) => Promise<{ ok: boolean }>;

/** Таймеры подменяются в тестах (быстро и детерминированно). */
export interface Timers {
  setInterval(cb: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ServerSupervisorOptions {
  binary: string[];
  /**
   * Полное окружение дочернего процесса (`process.env` + добавки): спавн с `env` заменяет
   * окружение целиком, поэтому вызывающий обязан передать его целиком, а не одни добавки.
   */
  env: NodeJS.ProcessEnv;
  spawn?: SpawnFn;
  onState: (s: ServerState) => void;
  logPath: string;
  fetch?: FetchFn;
  timers?: Timers;
  /** Период проверки `/health`, мс. */
  healthIntervalMs?: number;
  /** Сколько ждать `luna server ensure`, мс. */
  startTimeoutMs?: number;
}

const HEALTH_INTERVAL_MS = 5000;
/** Сколько ждать ответа `/health`: зависший сервер считается потерянным. */
const HEALTH_TIMEOUT_MS = 3000;
const START_TIMEOUT_MS = 30_000;

/** Результат запуска подкоманды: stdout целиком и код выхода (`null` — не запустилась). */
interface RunResult {
  stdout: string;
  code: number | null;
  error?: string;
}

export class ServerSupervisor {
  private readonly opts: ServerSupervisorOptions;
  private readonly spawnFn: SpawnFn;
  private readonly fetchFn: FetchFn;
  private readonly timers: Timers;
  private connection: ServerConnection | null = null;
  private started = false;
  private timer: unknown = null;
  private background = false;
  /** Был перезапуск, после которого ещё не было ни одной успешной проверки. */
  private restarted = false;
  private checking = false;
  /** Идущий `luna server ensure` (см. {@link start}). */
  private inflight: Promise<ServerConnection | null> | null = null;
  /** Последнее сообщённое состояние (`replace` — только из `busy-other`). */
  private lastKind: ServerState["kind"] | null = null;
  /** Журнал фонового сервера из последнего ответа `ensure` (поле `log`). */
  private serverLog: string | null = null;

  constructor(opts: ServerSupervisorOptions) {
    this.opts = opts;
    this.spawnFn = opts.spawn ?? ((cmd, args, o) => nodeSpawn(cmd, args, o) as ChildLike);
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timers = opts.timers ?? {
      setInterval: (cb, ms) => setInterval(cb, ms),
      clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    };
  }

  /** Только встроенный CLI локальной сборки. Не используем сервер или поиск по PATH. */
  async addLunaToPath(resources: string | null, platform = process.platform): Promise<void> {
    if (
      platform !== "win32" ||
      !resources ||
      this.opts.binary.length !== 1 ||
      this.opts.binary[0] !== join(resources, "luna", "luna.exe")
    ) {
      throw new Error("Нужна сборка Luna для Windows");
    }
    const result = await this.run(["path", "add"]);
    if (result.code !== 0) throw new Error("Не удалось добавить luna в PATH");
  }

  /** CLI возвращает путь к server.log рядом с server.json и файлом подтверждения main. */
  pluginSourceKeyPath(): string | null {
    return this.connection && this.serverLog && isAbsolute(this.serverLog)
      ? join(dirname(this.serverLog), "server-source.key")
      : null;
  }

  // Передаём уведомления отдельному серверу только на время отсутствия Desktop.
  // Идентификатор привязан к конкретному запуску. Токен не записываем повторно.
  private handoff() {
    if (!this.connection || !this.serverLog || !isAbsolute(this.serverLog)) return null;
    const path = join(dirname(this.serverLog), "desktop-server.json");
    const instance = createHash("sha256").update(this.connection.token).digest("hex");
    return { path, instance };
  }

  detach(): boolean {
    this.stopHealthLoop();
    const entry = this.handoff();
    if (!entry) return false;
    writeJson(entry.path, { instance: entry.instance, owned: this.started });
    return readJson(entry.path).instance === entry.instance;
  }

  private reattach() {
    const entry = this.handoff();
    if (!entry) return;
    const handoff = readJson(entry.path);
    if (handoff.instance !== entry.instance) return;
    // Чужой сервер CLI даже после повторного открытия не останавливаем.
    this.started ||= handoff.owned === true;
    try {
      rmSync(entry.path, { force: true });
    } catch {
      // Основной канал уведомлений останется доступен через Desktop.
    }
  }

  /** Текущее подключение (уже выставлено к моменту `onState(ready)`); `null` — сервера нет. */
  current(): ServerConnection | null {
    return this.connection;
  }

  /**
   * Запустить (или найти) сервер. `null` — сервера нет (состояние уже сообщено).
   * Одновременно идёт не больше одного `luna server ensure`: повторный вызов (перезапуск из
   * проверки здоровья, «Повторить») ждёт уже идущий.
   */
  start(): Promise<ServerConnection | null> {
    return this.once([]);
  }

  private once(extra: string[]): Promise<ServerConnection | null> {
    this.inflight ??= this.ensure(extra).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /**
   * «Повторить» (и первый запуск окна): свежий бюджет в один автоперезапуск, запуск и —
   * при успехе — проверка здоровья.
   */
  async retry(): Promise<ServerConnection | null> {
    this.restarted = false;
    const conn = await this.start();
    if (conn !== null) this.healthLoop();
    return conn;
  }

  /**
   * «Остановить другую версию»: `luna server ensure --json --replace` — перезапуск сервера
   * другой версии, даже занятого. Только из состояния `busy-other` (пользователь подтвердил
   * на этом экране); в любом другом — `null` без запуска.
   */
  async replace(): Promise<ServerConnection | null> {
    if (this.lastKind !== "busy-other" || this.inflight !== null) return null;
    this.restarted = false;
    const conn = await this.once(["--replace"]);
    if (conn !== null) this.healthLoop();
    return conn;
  }

  private emit(state: ServerState): void {
    this.lastKind = state.kind;
    this.opts.onState(state);
  }

  /** Состояние `failed`; журнал сервера — если известен и не совпадает с журналом запуска. */
  private failed(message: string): ServerState {
    const { logPath } = this.opts;
    const serverLog = this.serverLog;
    return serverLog !== null && serverLog !== logPath
      ? { kind: "failed", message, logPath, serverLog }
      : { kind: "failed", message, logPath };
  }

  private async ensure(extra: string[]): Promise<ServerConnection | null> {
    this.emit({ kind: "starting" });
    const result = await this.run(["server", "ensure", "--json", ...extra]);
    const json = parseLastJson(result.stdout);
    if (typeof json?.log === "string" && json.log !== "") this.serverLog = json.log;
    if (json?.ok === true && typeof json.url === "string" && typeof json.token === "string") {
      this.connection = {
        url: json.url,
        token: json.token,
        version: typeof json.version === "string" ? json.version : "",
      };
      this.started = json.started === true;
      this.reattach();
      this.emit({ kind: "ready", url: json.url });
      return this.connection;
    }
    this.connection = null;
    if (json?.ok === false && json.error === "busy_other_version") {
      const version = typeof json.version === "string" ? json.version : "";
      this.emit({
        kind: "busy-other",
        // `unknown` — версию узнать не удалось: экран пишет без неё
        version: version === "unknown" ? "" : version,
        ...(json.work === "unknown" ? { unknownWork: true } : {}),
      });
      return null;
    }
    const message =
      (typeof json?.error === "string" && json.error) ||
      result.error ||
      `luna server ensure завершился с кодом ${result.code ?? "?"}`;
    this.emit(this.failed(message));
    return null;
  }

  /** В фоне уведомления приходят по SSE. Отдельная проверка нужна только на случай сбоя. */
  setBackground(hidden: boolean): void {
    if (this.background === hidden) return;
    this.background = hidden;
    if (this.timer !== null) {
      this.stopHealthLoop();
      this.healthLoop();
    }
  }

  /** Раз в 5 с проверять `/health`; пропажа — один перезапуск, второй сбой подряд — `failed`. */
  healthLoop(): void {
    if (this.timer !== null) return;
    this.timer = this.timers.setInterval(
      () => void this.healthTick(),
      this.opts.healthIntervalMs ?? (this.background ? 60_000 : HEALTH_INTERVAL_MS),
    );
  }

  /** Остановить периодическую проверку. */
  stopHealthLoop(): void {
    if (this.timer === null) return;
    this.timers.clearInterval(this.timer);
    this.timer = null;
  }

  /** Одна проверка здоровья (публично для тестов). */
  async healthTick(): Promise<void> {
    const conn = this.connection;
    if (conn === null || this.checking) return;
    this.checking = true;
    try {
      if (await this.healthy(conn)) {
        this.restarted = false;
        return;
      }
      if (this.restarted) {
        this.stopHealthLoop();
        this.connection = null;
        this.emit(this.failed("Сервер Luna перестал отвечать"));
        return;
      }
      this.restarted = true;
      this.emit({ kind: "lost", retrying: true });
      if ((await this.start()) === null) this.stopHealthLoop();
    } finally {
      this.checking = false;
    }
  }

  /**
   * Остановить сервер при выходе, но только свой (`started`) и только если работы нет
   * (`running()` вернул false): чужой или занятый сервер остаётся жить.
   */
  async stopIfOurs(running: () => Promise<boolean>): Promise<void> {
    this.stopHealthLoop();
    if (!this.started) return;
    if (await running()) return;
    await this.run(["server", "stop"]);
    this.started = false;
    this.connection = null;
  }

  private async healthy(conn: ServerConnection): Promise<boolean> {
    let timer: unknown = null;
    try {
      const timeout = new Promise<boolean>((resolve) => {
        timer = this.timers.setTimeout(() => resolve(false), HEALTH_TIMEOUT_MS);
      });
      const check = this.fetchFn(`${conn.url}/health`, {
        headers: { Authorization: `Bearer ${conn.token}` },
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      }).then((resp) => resp.ok);
      return await Promise.race([check, timeout]);
    } catch {
      return false;
    } finally {
      if (timer !== null) this.timers.clearTimeout(timer);
    }
  }

  /** Запустить `binary + args`; stderr — в журнал, stdout (в нём токен) в журнал не идёт. */
  private run(args: string[]): Promise<RunResult> {
    const [command, ...head] = this.opts.binary;
    return new Promise((resolve) => {
      let stdout = "";
      let done = false;
      let timeout: unknown = null;
      const finish = (result: RunResult) => {
        if (done) return;
        done = true;
        if (timeout !== null) this.timers.clearTimeout(timeout);
        resolve({ ...result, stdout });
      };
      let child: ChildLike;
      try {
        child = this.spawnFn(command ?? "", [...head, ...args], {
          env: this.opts.env,
          windowsHide: true,
        });
      } catch (err) {
        this.log(`spawn: ${errText(err)}\n`);
        finish({ stdout, code: null, error: errText(err) });
        return;
      }
      child.stdout?.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk) => this.log(chunk.toString()));
      child.on("error", (err) => {
        this.log(`spawn: ${err.message}\n`);
        finish({ stdout, code: null, error: err.message });
      });
      child.on("close", (code) => finish({ stdout, code }));
      timeout = this.timers.setTimeout(() => {
        this.log("luna server: таймаут запуска\n");
        child.kill();
        finish({ stdout, code: null, error: "Сервер не ответил вовремя" });
      }, this.opts.startTimeoutMs ?? START_TIMEOUT_MS);
    });
  }

  private log(text: string): void {
    try {
      appendFileSync(this.opts.logPath, text);
    } catch {
      // журнал недоступен — не мешаем запуску
    }
  }
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Последняя строка stdout, похожая на JSON-объект. */
function parseLastJson(text: string): Record<string, unknown> | null {
  const lines = text.split("\n").map((l) => l.trim());
  for (const line of lines.reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === "object" && value !== null) return value as Record<string, unknown>;
    } catch {
      // не JSON — ищем дальше
    }
  }
  return null;
}

/**
 * Команда запуска Luna: упакованное приложение — бинарник рядом (`<resources>/luna/luna`),
 * разработка — `bun apps/luna/src/cli.ts` из репозитория.
 */
export function binaryFor(
  isPackaged: boolean,
  resourcesPath: string,
  repoRoot: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (isPackaged) {
    return [join(resourcesPath, "luna", platform === "win32" ? "luna.exe" : "luna")];
  }
  return ["bun", join(repoRoot, "apps", "luna", "src", "cli.ts")];
}
