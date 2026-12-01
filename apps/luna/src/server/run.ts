/**
 * Жизненный цикл процесса сервера: переиспользовать или запустить, остановить, подкоманда
 * `luna serve` (порт `PY/luna/server/run.py`).
 */
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  type DetachedOptions,
  killTree,
  openPrivateLog,
  processAlive,
  spawnDetached,
  userConfigDir,
} from "@luna/core";
import { createApp, shutdown } from "./app.ts";
import { readTokenFile, type TokenFile, tokenPath, writeTokenFile } from "./auth.ts";
import { makeSessionBuild } from "./runtime.ts";
import { makeTrustCheck } from "./trust.ts";

type Env = Record<string, string | undefined>;

/**
 * Переменная окружения, через которую запущенный `luna serve` получает токен. Аргументы
 * командной строки видит любой (`ps`), окружение — нет.
 */
export const TOKEN_ENV = "LUNA_SERVER_TOKEN";

/** Сколько ждать файла токена нового сервера (Python — 5 секунд). */
const SPAWN_TIMEOUT_MS = 5000;
/** Сколько `stopServer` ждёт выхода остановленного сервера. */
const STOP_TIMEOUT_MS = 5000;

/**
 * Простой соединения в секундах для `Bun.serve` (максимум Bun — 255; по умолчанию 10 — меньше
 * интервала ping SSE в 15 секунд, тихий поток хода обрывался бы посреди ответа).
 */
const IDLE_TIMEOUT_S = 255;

/** Данные запущенного сервера: содержимое `server.json` и его адрес. */
export type ServerInfo = TokenFile & { url: string };

/**
 * Журнал stdout/stderr фонового сервера. Без него ошибка хода внутри сервера (провайдер,
 * необработанное исключение) не видна совсем: у отсоединённого процесса нет терминала.
 * Каталог и именование — как у `tokenPath`.
 */
export function logPath(env: Env): string {
  return join(dirname(tokenPath(env)), "server.log");
}

/** Жив ли `pid` (Python `_default_is_alive`): WinAPI на Windows, `kill(pid, 0)` на POSIX. */
export const defaultIsAlive: (pid: number) => boolean = processAlive;

/** Свободный порт на `127.0.0.1` (Python `_free_port`). */
export function freePort(): number {
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    return socket.port;
  } finally {
    socket.stop(true);
  }
}

/** Путь модуля внутри бинарника `bun build --compile`: `/$bunfs/…` или `B:\~BUN\…`. */
export function isCompiled(path: string = import.meta.path): boolean {
  return /^(?:\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(path);
}

/** Корень репозитория в dev-режиме: `apps/luna/src/server` → четыре уровня вверх. */
const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");

/**
 * Отпечаток кода сервера (Python `_code_fingerprint`). Не номер версии: он не меняется при
 * каждой локальной правке, и фоновый сервер, запущенный дни назад, молча переиспользовался бы
 * со старым кодом. Собранный бинарник — время изменения самого исполняемого файла (больший из
 * mtime и ctime: распаковка с сохранённым mtime всё равно меняет ctime); dev-режим — самый
 * поздний mtime исходников `apps/*\/src` и `packages/*\/src` (сервер импортирует и ядро).
 */
export function codeFingerprint(): number {
  if (isCompiled()) {
    const st = statSync(process.execPath);
    return Math.max(st.mtimeMs, st.ctimeMs);
  }
  let latest = 0;
  const glob = new Bun.Glob("{apps,packages}/*/src/**/*.{ts,tsx}");
  for (const file of glob.scanSync({ cwd: REPO_ROOT })) {
    latest = Math.max(latest, statSync(join(REPO_ROOT, file)).mtimeMs);
  }
  return latest;
}

/**
 * Команда фонового сервера. Бинарник — он сам с `serve`; dev-режим — тот же bun со скриптом
 * `cli.ts` и `--no-env-file`: `.env` не подхватывается (cwd — каталог настроек Luna, не проект,
 * так что и `bunfig.toml` проекта не читается).
 */
export function serverCommand(port: number): string[] {
  const tail = ["serve", "--port", String(port)];
  if (isCompiled()) return [process.execPath, ...tail];
  return [process.execPath, "--no-env-file", join(import.meta.dir, "..", "cli.ts"), ...tail];
}

/** Поля `server.json`, по которым узнаётся наш сервер (файл мог испортиться). */
export interface ServerIdentity {
  port?: unknown;
  token?: unknown;
}

/**
 * Отвечает ли порт из `data` на `/health` с токеном из `data` (Python `_default_is_ours`).
 * `server.json` переживает перезагрузку и падение, а его pid к тому времени может принадлежать
 * любому процессу. Токен знает только наш сервер: успешный `/health` с ним — проверка личности,
 * без которой pid из файла не убивается. Через `node:http`, а не `fetch`: `fetch` Bun
 * отправил бы запрос (и токен) через `HTTP_PROXY` даже на `127.0.0.1`.
 */
export function defaultIsOurs(data: ServerIdentity): Promise<boolean> {
  const { port, token } = data;
  if (typeof port !== "number" || !Number.isInteger(port) || typeof token !== "string") {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path: "/health",
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          timeout: 2000,
          agent: false,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            finish(false);
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
            size += chunk.length;
            if (size >= 4096) {
              // как `response.read(4096)`: дальше не читается
              finish(isHealth(Buffer.concat(chunks).subarray(0, 4096)));
              res.destroy();
            }
          });
          res.on("end", () => finish(isHealth(Buffer.concat(chunks))));
          res.on("error", () => finish(false));
        },
      );
      req.on("timeout", () => {
        finish(false);
        req.destroy();
      });
      req.on("error", () => finish(false));
      req.end();
    } catch {
      finish(false); // порт вне диапазона и т. п.
    }
  });
}

function isHealth(raw: Buffer): boolean {
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(raw));
    return (
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      (body as { ok?: unknown }).ok === true &&
      "protocol" in body
    );
  } catch {
    return false;
  }
}

export interface KillDeps {
  platform: NodeJS.Platform;
  signal: (pid: number, signal: NodeJS.Signals) => void;
  killTree: (pid: number) => void;
}

const KILL_DEPS: KillDeps = {
  platform: process.platform,
  signal: (pid, signal) => process.kill(pid, signal),
  killTree,
};

/**
 * Остановить наш (проверенный) сервер: SIGTERM на POSIX, всё дерево на Windows. Только
 * положительный pid: SIGTERM на 0 или -1 ушёл бы своей группе или всем процессам.
 */
export function defaultKill(pid: number, deps: KillDeps = KILL_DEPS): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (deps.platform === "win32") {
    deps.killTree(pid);
    return;
  }
  try {
    deps.signal(pid, "SIGTERM");
  } catch {
    // процесс уже завершился
  }
}

export interface EnsureRunningOptions {
  env: Env;
  /** Предупреждение пользователю (перезапуск устаревшего сервера). */
  onWarn?: (text: string) => void;
  isAlive?: (pid: number) => boolean;
  /** Подмена запуска целиком (тесты, Python `_spawn`): должна сама записать файл токена. */
  spawn?: (port: number, token: string) => void | Promise<void>;
  /** Подмена `spawnDetached` (тесты, Python — подмена `subprocess.Popen`). */
  launch?: (argv: readonly string[], opts: DetachedOptions) => { pid: number };
  fingerprint?: () => number;
  kill?: (pid: number) => void;
  isOurs?: (data: TokenFile) => boolean | Promise<boolean>;
  /** Сколько ждать файла токена нового сервера. */
  timeoutMs?: number;
}

const withUrl = (data: TokenFile): ServerInfo => ({
  ...data,
  url: `http://127.0.0.1:${data.port}`,
});

/**
 * Данные работающего сервера; нет живого — запустить. Живой сервер с другим отпечатком кода
 * (`codeFingerprint`) считается мёртвым — перезапускается, а не переиспользуется, чтобы
 * локальные правки действовали. Записанный pid убивается, только если `isOurs` подтвердил,
 * что записанный порт всё ещё отвечает с записанным токеном: pid устаревшего файла мог
 * достаться чужому процессу.
 */
export async function ensureRunning(opts: EnsureRunningOptions): Promise<ServerInfo> {
  const { env } = opts;
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const onWarn = opts.onWarn ?? ((text: string) => process.stderr.write(`${text}\n`));
  const fingerprint = (opts.fingerprint ?? codeFingerprint)();
  const existing = readTokenFile(env);
  if (existing !== null && isAlive(existing.pid)) {
    if (existing.fingerprint === fingerprint) return withUrl(existing);
    onWarn("Luna server code changed since it started — restarting the background server");
    if (await (opts.isOurs ?? defaultIsOurs)(existing)) (opts.kill ?? defaultKill)(existing.pid);
  }

  if (existing !== null) {
    // Устарел (мёртв или только что убит как устаревший): удалить, чтобы раннее чтение ниже
    // не вернуло данные сервера, которого больше нет.
    rmSync(tokenPath(env), { force: true });
  }

  const port = freePort();
  const token = randomBytes(16).toString("hex");
  if (opts.spawn) {
    await opts.spawn(port, token);
  } else {
    const path = logPath(env);
    // журнал может хранить подробности запросов: приватный с рождения
    closeSync(openPrivateLog(path));
    // Один сервер на все проекты: cwd — не папка запуска (её могут удалить, а в dev-режиме
    // bun прочёл бы её `bunfig.toml`), а каталог настроек Luna.
    const cwd = userConfigDir(env);
    mkdirSync(cwd, { recursive: true });
    (opts.launch ?? spawnDetached)(serverCommand(port), {
      cwd,
      // токен — никогда не в argv: его видит любой через `ps`
      env: { ...env, [TOKEN_ENV]: token },
      logPath: path,
    });
  }

  // Запуск асинхронный: новый процесс пишет файл токена, только когда уже слушает порт, так
  // что одно чтение здесь гонялось бы с ним. Ждём файла с нашим токеном.
  const deadline = Date.now() + (opts.timeoutMs ?? SPAWN_TIMEOUT_MS);
  let data = readTokenFile(env);
  while ((data === null || data.token !== token) && Date.now() < deadline) {
    await Bun.sleep(50);
    data = readTokenFile(env);
  }
  return withUrl(data ?? { port, token, pid: 0 });
}

export interface StopServerOptions {
  env: Env;
  isAlive?: (pid: number) => boolean;
  isOurs?: (data: TokenFile) => boolean | Promise<boolean>;
  kill?: (pid: number) => void;
  timeoutMs?: number;
}

/**
 * Остановить фоновый сервер из `server.json`; `true` — остановлен. Нужен перед `luna update`
 * на Windows, где работающий сервер держит файлы. pid убивается, только если `isOurs`
 * подтвердил, что это наш сервер; затем до `timeoutMs` ждём его выхода.
 */
export async function stopServer(opts: StopServerOptions): Promise<boolean> {
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const existing = readTokenFile(opts.env);
  const pid: unknown = existing?.pid;
  if (existing === null || typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (!isAlive(pid) || !(await (opts.isOurs ?? defaultIsOurs)(existing))) return false;
  (opts.kill ?? defaultKill)(pid);
  const deadline = Date.now() + (opts.timeoutMs ?? STOP_TIMEOUT_MS);
  while (isAlive(pid) && Date.now() < deadline) await Bun.sleep(100);
  rmSync(tokenPath(opts.env), { force: true });
  return true;
}

/** Слушающий HTTP-сервер (`Bun.serve`). */
export interface Listening {
  readonly port: number | undefined;
  stop(): Promise<void>;
}

export interface ServeDeps {
  /** Окружение процесса (обычно `process.env`): из него изымается `LUNA_SERVER_TOKEN`. */
  env: Env;
  err: (text: string) => void;
  /** Поднять HTTP-сервер (тесты, Python — подмена `uvicorn.run`). */
  listen?: (
    fetch: (req: Request) => Response | Promise<Response>,
    opts: { hostname: string; port: number },
  ) => Listening;
  /** Ждать, пока сервер не пора останавливать (по умолчанию — SIGTERM/SIGINT). */
  wait?: () => Promise<void>;
}

const SERVE_USAGE = "usage: luna serve [--port PORT] [--token TOKEN]";

function defaultListen(
  fetch: (req: Request) => Response | Promise<Response>,
  opts: { hostname: string; port: number },
): Listening {
  const server = Bun.serve({ ...opts, fetch, idleTimeout: IDLE_TIMEOUT_S });
  return { port: server.port, stop: () => server.stop(true) };
}

function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    const stop = () => {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      resolve();
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  });
}

/**
 * `luna serve`: сервер на переднем плане, только на `127.0.0.1`. Токен — `--token`, иначе
 * `$LUNA_SERVER_TOKEN` (изымается из окружения, чтобы его не унаследовали execute и хуки),
 * иначе случайный. Файл токена пишется, когда порт уже слушается: его появление и значит,
 * что сервер готов.
 */
export async function runServe(argv: string[], deps: ServeDeps): Promise<number> {
  let values: { port?: string | undefined; token?: string | undefined };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { port: { type: "string" }, token: { type: "string" } },
    }));
  } catch (err) {
    deps.err(`${SERVE_USAGE}\n${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  let port = 0;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port > 65535) {
      deps.err(
        `${SERVE_USAGE}\nluna serve: error: argument --port: invalid int value: '${values.port}'\n`,
      );
      return 2;
    }
  }
  const envToken = deps.env[TOKEN_ENV];
  delete deps.env[TOKEN_ENV];
  const token = values.token || envToken || randomBytes(16).toString("hex");

  const app = createApp({
    token,
    env: deps.env,
    build: makeSessionBuild({ env: deps.env }),
    trustCheck: makeTrustCheck(deps.env),
  });
  // без `--port` — свободный порт от самой ОС (порт 0), без гонки `freePort`
  const server = (deps.listen ?? defaultListen)(app.fetch, { hostname: "127.0.0.1", port });
  try {
    writeTokenFile(
      { port: server.port ?? port, token, pid: process.pid, fingerprint: codeFingerprint() },
      deps.env,
    );
    await (deps.wait ?? untilSignal)();
  } finally {
    try {
      await shutdown(app);
    } finally {
      await server.stop();
    }
  }
  return 0;
}
