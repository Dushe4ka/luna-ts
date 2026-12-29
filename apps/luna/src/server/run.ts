/**
 * Жизненный цикл процесса сервера: переиспользовать или запустить, остановить, подкоманда
 * `luna serve` (порт `PY/luna/server/run.py`).
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  type DetachedOptions,
  defaultLspPool,
  killTree,
  type LspPool,
  LunaError,
  processAlive,
  RateGate,
  SlotGate,
  spawnDetached,
  tryFileLock,
  userConfigDir,
  userStateDir,
  withFileLockAsync,
} from "@luna/core";
import { defaultConcurrency, loadConfig } from "../config/config.ts";
import { weeklyDistill } from "../extensions/autoprofiles.ts";
import { piPack } from "../extensions/pi-pack.ts";
import type { Host } from "../service/manager.ts";
import {
  compatible,
  managed,
  readService,
  ServiceError,
  sameProfile,
  serviceLaunch,
} from "../service/state.ts";
import { CANCEL_SIGNALS } from "../signals.ts";
import { dbPath } from "../store.ts";
import { createApp, shutdown } from "./app.ts";
import {
  keyFingerprints,
  presetKeyVars,
  readTokenFile,
  startSourceAuth,
  type TokenFile,
  tokenPath,
  writeTokenFile,
} from "./auth.ts";
import { type AutomationEnvironment, resolveEnvironment } from "./automation/environment.ts";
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
export type ServerInfo = TokenFile & {
  url: string;
  /** При подключении во время старта службы клиент не должен считать сервер своим. */
  managed?: boolean;
};

/**
 * Журнал stdout/stderr фонового сервера. Без него ошибка хода внутри сервера (провайдер,
 * необработанное исключение) не видна совсем: у отсоединённого процесса нет терминала.
 * Каталог и именование — как у `tokenPath`.
 */
export function logPath(env: Env): string {
  return join(dirname(tokenPath(env)), "server.log");
}

/**
 * Lock запуска (`server.lock` рядом с `server.json`): держится от чтения `server.json` до
 * появления файла нового сервера, так что два клиента одновременно не запустят два сервера.
 */
export function lockPath(env: Env): string {
  return join(dirname(tokenPath(env)), "server.lock");
}

/** Клиенты и менеджер сериализуют переходы. Сам дочерний serve не ждёт родителя. */
export function withServerLock<T>(env: Env, fn: () => Promise<T>): Promise<T> {
  return withFileLockAsync(lockPath(env), fn, {
    staleMs: Infinity,
    timeoutMs: 30000,
    onTimeout: () =>
      new LunaError("Luna уже запускает или останавливает сервер. Проверьте luna service status."),
  });
}

/** Владелец планировщика и каналов удерживает lock и во время shutdown. */
const ownerPath = (env: Env) => join(userConfigDir(env), "server.owner.lock");

function claimServer(env: Env) {
  return tryFileLock(ownerPath(env), { staleMs: Infinity });
}

/** Дождаться выхода даже у процесса службы, ещё не успевшего опубликовать server.json. */
export async function waitForOwnerExit(env: Env, timeoutMs = STOP_TIMEOUT_MS) {
  await withFileLockAsync(ownerPath(env), async () => {}, {
    timeoutMs,
    staleMs: Infinity,
    onTimeout: () => new ServiceError("Служба ещё работает. Повторите остановку."),
  });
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

import { isCompiled, lunaCommand } from "./executable.ts";

export { DEV_BUNFIG, isCompiled } from "./executable.ts";

/** Корень репозитория в dev-режиме: `apps/luna/src/server` → четыре уровня вверх. */
const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
/**
 * Отпечаток кода сервера (Python `_code_fingerprint`). Не номер версии: он не меняется при
 * каждой локальной правке, и фоновый сервер, запущенный дни назад, молча переиспользовался бы
 * со старым кодом. Собранный бинарник — время изменения самого исполняемого файла (больший из
 * mtime и ctime: распаковка с сохранённым mtime всё равно меняет ctime); dev-режим — хеш
 * самого позднего mtime исходников `apps/*\/src` и `packages/*\/src` (сервер импортирует и
 * ядро), их числа (удалённый файл) и mtime `bun.lock` (зависимости) — целое до 2^48.
 */
export function codeFingerprint(): number {
  if (isCompiled()) {
    const st = statSync(process.execPath);
    const stamp = Math.max(st.mtimeMs, st.ctimeMs);
    // Один бинарник поставляется с разными наборами ресурсов. Не переиспользуем сервер другой редакции.
    // Две поставки с одинаковым VERSION (0.1.16) могут различаться поддержкой каналов.
    return createHash("sha256")
      .update(`d9.1:${stamp}:${piPack?.service?.name ?? "public"}:${piPack?.root ?? ""}`)
      .digest()
      .readUIntBE(0, 6);
  }
  let latest = 0;
  let count = 0;
  const glob = new Bun.Glob("{apps,packages}/*/src/**/*.{ts,tsx}");
  for (const file of glob.scanSync({ cwd: REPO_ROOT })) {
    latest = Math.max(latest, statSync(join(REPO_ROOT, file)).mtimeMs);
    count += 1;
  }
  let lock = 0;
  try {
    lock = statSync(join(REPO_ROOT, "bun.lock")).mtimeMs;
  } catch {
    // нет lock-файла
  }
  const digest = createHash("sha256").update(`d9.1:${latest}:${count}:${lock}`).digest();
  return digest.readUIntBE(0, 6);
}

export function serverCommand(): string[] {
  return lunaCommand("serve");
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
 * отправил бы запрос (и токен) через `HTTP_PROXY` даже на `127.0.0.1`. `agent: false` — свой
 * агент без прокси: общий агент `node:http` при `NODE_USE_ENV_PROXY=1` тоже ушёл бы в прокси.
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

export interface EnsureRunningOptions extends Host {
  /** Сохранено для совместимости с клиентами D9.3. */
  onWarn?: (text: string) => void;
  isAlive?: (pid: number) => boolean;
  /**
   * Подмена запуска целиком (тесты, Python `_spawn`): должна сама записать файл токена с
   * переданным токеном и отпечатками запущенного сервера.
   */
  spawn?: (token: string) => void | Promise<void>;
  /** Подмена `spawnDetached` (тесты, Python — подмена `subprocess.Popen`). */
  launch?: (argv: readonly string[], opts: DetachedOptions) => { pid: number };
  fingerprint?: () => number;
  kill?: (pid: number) => void;
  isOurs?: (data: TokenFile) => boolean | Promise<boolean>;
  /** Сколько ждать файла токена нового сервера. */
  timeoutMs?: number;
  /** Выделенный путь согласованного обновления локального процесса из Desktop. */
  coordinateUpdate?: boolean;
  /** Занятый процесс сохраняется, кроме явно подтверждённой замены. */
  refuseBusyRestart?: boolean;
  /** Подмена опроса занятости чужого сервера (тесты); по умолчанию — HTTP-запросы к нему. */
  busyCheck?: (data: TokenFile) => Promise<ServerBusy>;
}

/** Занятость работающего сервера и его версия (из `/health`). */
export interface ServerBusy {
  busy: boolean;
  version: string;
  /**
   * Сервер не знает нужных маршрутов (старая версия ответила 4xx): идёт ли у него работа,
   * узнать нельзя совсем, и повтор не поможет. Такой сервер всё равно считается занятым.
   */
  unknownWork?: boolean;
}

/** Работающий сервер другого кода занят: перезапуск убил бы идущую работу. */
export class BusyOtherVersionError extends LunaError {
  constructor(
    readonly version: string,
    /** Занятость неизвестна (старый сервер без нужных маршрутов), см. {@link ServerBusy}. */
    readonly unknownWork = false,
  ) {
    super(`running Luna server (version ${version}) is busy; not restarting it`);
    this.name = "BusyOtherVersionError";
  }
}

/** Ответ {@link getJson}: `status` — `null`, если ответа нет (сеть, таймаут). */
interface JsonReply {
  status: number | null;
  /** Разобранное тело ответа 200; `undefined` — не JSON или не 200. */
  body: unknown;
}

/** GET с токеном через `node:http` (без прокси, как `defaultIsOurs`). */
function getJson(port: number, token: string, path: string): Promise<JsonReply> {
  return new Promise((resolve) => {
    const none: JsonReply = { status: null, body: undefined };
    try {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path,
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          timeout: 3000,
          agent: false,
        },
        (res) => {
          const status = res.statusCode ?? null;
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", () => resolve(none));
          res.on("end", () => {
            let body: unknown;
            try {
              if (status === 200) body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              body = undefined;
            }
            resolve({ status, body });
          });
        },
      );
      req.on("timeout", () => {
        resolve(none);
        req.destroy();
      });
      req.on("error", () => resolve(none));
      req.end();
    } catch {
      resolve(none);
    }
  });
}

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

/** Маршрута нет: сервер ответил 4xx (старая версия без `/agents` и т. п.). */
const routeMissing = (r: JsonReply): boolean =>
  r.status !== null && r.status >= 400 && r.status < 500;

/** Опросить не удалось: нет ответа, 5xx или тело 200 не JSON. */
const queryFailed = (r: JsonReply): boolean => r.status !== 200 || r.body === undefined;

/**
 * Идёт ли у сервера работа: сессия `running`/`waiting`/`queued` в `/sessions?all=1`, живой
 * фоновый запуск или задача в `/agents`. Опросить не удалось (сеть, таймаут, 5xx) — считается
 * занятым (не убивать вслепую). Маршрута нет (4xx старой версии) — тоже занят, но с
 * `unknownWork`: узнать нельзя вовсе, решает пользователь (`luna server ensure --replace`).
 * Версия — поле `version` из `/health`.
 */
export async function defaultBusyCheck(data: TokenFile): Promise<ServerBusy> {
  const [health, sessions, agents] = await Promise.all([
    getJson(data.port, data.token, "/health"),
    getJson(data.port, data.token, "/sessions?all=1"),
    getJson(data.port, data.token, "/agents"),
  ]);
  const rawVersion = asRecord(health.body).version;
  const version = typeof rawVersion === "string" ? rawVersion : "unknown";
  if (routeMissing(sessions) || routeMissing(agents)) {
    return { busy: true, version, unknownWork: true };
  }
  if (queryFailed(sessions) || queryFailed(agents)) return { busy: true, version };
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(asRecord) : []);
  const rows = list(asRecord(sessions.body).sessions);
  const runs = list(asRecord(agents.body).runs);
  const tasks = list(asRecord(agents.body).tasks);
  const busy =
    rows.some(
      (r) => r.running === true || ["running", "waiting", "queued"].includes(`${r.status}`),
    ) ||
    runs.some((r) => r.finished === null || r.finished === undefined) ||
    tasks.some((t) => t.finished === null || t.finished === undefined);
  return { busy, version };
}

const withUrl = (data: TokenFile): ServerInfo => ({
  ...data,
  url: `http://127.0.0.1:${data.port}`,
});

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function waitExit(pid: number, isAlive: (pid: number) => boolean, ms: number) {
  const deadline = Date.now() + ms;
  while (isAlive(pid) && Date.now() < deadline) await Bun.sleep(100);
  if (isAlive(pid)) throw new LunaError("Сервер Luna ещё не остановился. Повторите позже.");
}

/** Несовместимый процесс остаётся владельцем БД до согласованной остановки. */
export class ServerConflictError extends ServiceError {
  override name = "ServerConflictError";
  readonly status = 409;
  constructor() {
    super(
      "Конфликт профиля, кода или политики сервера Luna. Завершите работу прежнего сервера и перезапустите его.",
    );
  }
}

function verifyServer(
  data: TokenFile,
  env: Env,
  fingerprint: number,
  requested: AutomationEnvironment,
): ServerInfo {
  // За время проверки /health или запуска могли смениться и политика, и владелец.
  const expected = resolveEnvironment({ env });
  if (
    !isDeepStrictEqual(data, readTokenFile(env)) ||
    requested.profileFingerprint !== expected.profileFingerprint ||
    requested.policyFingerprint !== expected.policyFingerprint ||
    data.fingerprint !== fingerprint ||
    data.dbPath !== dbPath(env) ||
    data.stateDir !== userStateDir(env) ||
    data.profileFingerprint !== expected.profileFingerprint ||
    data.policyFingerprint !== expected.policyFingerprint
  )
    throw new ServerConflictError();
  return withUrl(data);
}

/** Под блокировкой запуска проверяем владельца и его снимок до передачи клиенту. */
export async function ensureRunning(opts: EnsureRunningOptions): Promise<ServerInfo> {
  return withServerLock(opts.env, () => ensureLocked(opts));
}

async function ensureLocked(opts: EnsureRunningOptions): Promise<ServerInfo> {
  const { env } = opts;
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const kill = opts.kill ?? defaultKill;
  const service = readService(env);
  const fingerprint = (opts.fingerprint ?? codeFingerprint)();
  const requested = resolveEnvironment({ env });
  if (managed(service)) {
    if (service.mode === "stopped")
      throw new ServiceError("Служба остановлена. Выполните luna service start.");
    if (!sameProfile(service, env)) throw new ServerConflictError();
    // Клиент (включая Desktop --replace) никогда не подменяет службу своим процессом.
    const { currentService } = await import("../service/index.ts");
    const server = await currentService(opts);
    if (!compatible(service, server.fingerprint)) throw new ServerConflictError();
    return { ...verifyServer(server, env, fingerprint, requested), managed: true };
  }
  const existing = readTokenFile(env);
  if (existing !== null && isAlive(existing.pid)) {
    if (await (opts.isOurs ?? defaultIsOurs)(existing)) {
      if (
        existing.fingerprint === fingerprint ||
        !opts.coordinateUpdate ||
        existing.fingerprint === undefined
      )
        return verifyServer(existing, env, fingerprint, requested);
      // Только явный режим обновления CLI и тот же профиль/политика. Старому
      // процессу не передаём работу. После асинхронных проверок перечитываем владельца.
      verifyServer(existing, env, existing.fingerprint, requested);
      if (opts.refuseBusyRestart !== false) {
        const busy = await (opts.busyCheck ?? defaultBusyCheck)(existing);
        if (busy.busy) throw new BusyOtherVersionError(busy.version, busy.unknownWork === true);
      }
      if (!(await (opts.isOurs ?? defaultIsOurs)(existing))) throw new ServerConflictError();
      verifyServer(existing, env, existing.fingerprint, requested);
      opts.onWarn?.("Обновляю фоновый сервер Luna");
      kill(existing.pid);
      await waitExit(existing.pid, isAlive, STOP_TIMEOUT_MS);
      if (isAlive(existing.pid)) throw new ServerConflictError();
    }
    // не наш (pid достался чужому процессу) — не трогаем, запускаем свой
  }

  // Не удалять server.json, пока другой serve запускается или временно не отвечает.
  const release = claimServer(env);
  if (!release)
    throw new LunaError("Сервер Luna уже запускается или не отвечает. Повторите позже.");
  try {
    const current = readTokenFile(env);
    if (current !== null && !isDeepStrictEqual(existing, current)) throw new ServerConflictError();
    if (current !== null) {
      // Устарел (мёртв или только что остановлен): удалить, чтобы раннее чтение ниже не вернуло
      // данные сервера, которого больше нет.
      rmSync(tokenPath(env), { force: true });
    }
  } finally {
    release();
  }

  const token = randomBytes(16).toString("hex");
  const log = logPath(env);
  let child: { pid: number } | null = null;
  let failure: Error | null = null;
  if (opts.spawn) {
    await opts.spawn(token);
  } else {
    // Один сервер на все проекты: cwd — не папка запуска (её могут удалить, а в dev-режиме
    // bun прочёл бы её `.env`/`bunfig.toml`), а каталог настроек Luna.
    const cwd = userConfigDir(env);
    mkdirSync(cwd, { recursive: true });
    try {
      child = (opts.launch ?? spawnDetached)(serverCommand(), {
        cwd,
        // токен — никогда не в argv: его видит любой через `ps`
        env: { ...env, [TOKEN_ENV]: token },
        logPath: log,
        onError: (err) => {
          failure = err;
        },
      });
    } catch (err) {
      // причина (ENOENT и т. п.) приходит событием чуть позже
      for (let i = 0; i < 20 && failure === null; i++) await Bun.sleep(10);
      const why = (failure as Error | null)?.message ?? message(err);
      throw new LunaError(`Luna server failed to start: ${why} (log: ${log})`);
    }
  }

  // Запуск асинхронный: новый процесс пишет файл токена, только когда уже слушает порт. Ждём
  // файла с нашим токеном; процесс умер раньше или не успел — ошибка, а не мёртвые данные.
  const deadline = Date.now() + (opts.timeoutMs ?? SPAWN_TIMEOUT_MS);
  for (;;) {
    const data = readTokenFile(env);
    if (data !== null && data.token === token)
      return verifyServer(data, env, fingerprint, requested);
    const failed = failure as Error | null;
    if (failed !== null) {
      throw new LunaError(`Luna server failed to start: ${failed.message} (log: ${log})`);
    }
    if (child !== null && !isAlive(child.pid)) {
      throw new LunaError(`Luna server exited during startup (log: ${log})`);
    }
    if (Date.now() >= deadline) {
      // свой, только что запущенный процесс: не дать ему позже подняться сиротой
      if (child !== null) kill(child.pid);
      const seconds = (opts.timeoutMs ?? SPAWN_TIMEOUT_MS) / 1000;
      throw new LunaError(`Luna server did not start within ${seconds} s (log: ${log})`);
    }
    await Bun.sleep(50);
  }
}

export interface StopServerOptions extends Host {
  busyCheck?: (data: TokenFile) => Promise<ServerBusy>;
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
  return withServerLock(opts.env, async () => {
    const entry = readService(opts.env);
    if (managed(entry)) {
      const { stopManagedLocked } = await import("../service/index.ts");
      return stopManagedLocked(opts, entry, false);
    }
    return stopUnmanagedLocked(opts);
  });
}

/** Вызывается под server.lock, в том числе при переходе со старого сервера на службу. */
export async function stopUnmanagedLocked(opts: StopServerOptions): Promise<boolean> {
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const existing = readTokenFile(opts.env);
  const pid: unknown = existing?.pid;
  if (existing === null || typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (!isAlive(pid) || !(await (opts.isOurs ?? defaultIsOurs)(existing))) return false;
  (opts.kill ?? defaultKill)(pid);
  await waitExit(pid, isAlive, opts.timeoutMs ?? STOP_TIMEOUT_MS);
  if (readTokenFile(opts.env)?.token === existing.token)
    rmSync(tokenPath(opts.env), { force: true });
  return true;
}

/** Слушающий HTTP-сервер (`Bun.serve`). */
export interface Listening {
  readonly port: number | undefined;
  /**
   * `force` — закрыть и открытые соединения; без него — только перестать принимать новые
   * (промис тогда ждёт конца открытых, его не ждут).
   */
  stop(force?: boolean): Promise<void>;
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
  isAlive?: (pid: number) => boolean;
  isOurs?: (data: TokenFile) => boolean | Promise<boolean>;
  /** Пул языковых серверов, закрываемый при остановке (тесты); по умолчанию — пул процесса. */
  lspPool?: LspPool;
}

/** Предел одновременных запросов по пользовательскому конфигу; битый конфиг — 2 (меньший из пределов: безопаснее для своего сервера модели). */
function userConcurrency(env: ServeDeps["env"]): number {
  try {
    return defaultConcurrency(loadConfig({ env, cwd: userConfigDir(env) }));
  } catch {
    return 2;
  }
}

/**
 * Недельный анализ при старте сервера (Python `lifespan`). Настройки — только
 * пользовательские: сервер не привязан к папке, а `.luna.toml` текущего каталога мог бы
 * направить журнал сборок на чужой провайдер. Ошибка конфига — предупреждение, не падение.
 */
async function weeklyAtStart(
  env: ServeDeps["env"],
  gate: RateGate,
  slots: SlotGate,
  signal: AbortSignal,
) {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig({ env, cwd: userConfigDir(env) });
  } catch (err) {
    console.warn(`weekly distill skipped: ${message(err)}`);
    return;
  }
  await weeklyDistill(config, env, gate, { signal, slots });
}

const SERVE_USAGE = "usage: luna serve [--port PORT] [--token TOKEN]";

function defaultListen(
  fetch: (req: Request) => Response | Promise<Response>,
  opts: { hostname: string; port: number },
): Listening {
  const server = Bun.serve({ ...opts, fetch, idleTimeout: IDLE_TIMEOUT_S });
  return { port: server.port, stop: (force) => server.stop(force === true) };
}

/**
 * Дождаться SIGINT / SIGTERM / SIGHUP ({@link CANCEL_SIGNALS}). SIGHUP — закрытый терминал:
 * без него сервер умирал бы без штатной остановки (языковые серверы остались бы сиротами).
 */
export function untilSignal(): Promise<void> {
  return new Promise((resolve) => {
    const stop = () => {
      for (const signal of CANCEL_SIGNALS) process.off(signal, stop);
      resolve();
    };
    for (const signal of CANCEL_SIGNALS) process.on(signal, stop);
  });
}

/**
 * `luna serve`: сервер на переднем плане, только на `127.0.0.1`. Токен — `--token`, иначе
 * `$LUNA_SERVER_TOKEN` (изымается из окружения, чтобы его не унаследовали execute и хуки),
 * иначе случайный. Без `--port` порт выбирает ОС. Файл токена пишется, когда порт уже
 * слушается: его появление и значит, что сервер готов. Рядом с живым нашим сервером из
 * `server.json` второй не запускается.
 */
export async function runServe(argv: string[], deps: ServeDeps): Promise<number> {
  let values: {
    port?: string | undefined;
    token?: string | undefined;
    service?: string | undefined;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { port: { type: "string" }, token: { type: "string" }, service: { type: "string" } },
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
  const supervised = values.service !== undefined;
  try {
    if (values.service !== undefined) {
      if (!serviceLaunch(deps.env, values.service)) return 0;
    } else if (managed(readService(deps.env))) {
      throw new ServiceError("Сервером управляет служба. Выполните luna service start.");
    }
  } catch (err) {
    deps.err(
      `luna serve: ${err instanceof ServiceError ? err.message : "Проверьте настройки службы."}\n`,
    );
    return 1;
  }
  const token = (!supervised && (values.token || envToken)) || randomBytes(16).toString("hex");
  const release = claimServer(deps.env);
  if (!release) {
    deps.err("luna serve: a Luna server is already running for this profile\n");
    return 1;
  }
  try {
    // Остановка из менеджера могла опередить захват lock запускающимся процессом.
    if (supervised && readService(deps.env)?.mode !== "enabled") return 0;
    return await serveOwned(deps, token, port, supervised);
  } finally {
    release();
  }
}

async function serveOwned(
  deps: ServeDeps,
  token: string,
  port: number,
  supervised: boolean,
): Promise<number> {
  const existing = readTokenFile(deps.env);
  if (
    existing !== null &&
    existing.pid !== process.pid &&
    (deps.isAlive ?? defaultIsAlive)(existing.pid) &&
    (await (deps.isOurs ?? defaultIsOurs)(existing))
  ) {
    deps.err(
      `luna serve: a Luna server is already running (pid ${existing.pid}, port ${existing.port})\n`,
    );
    return 1;
  }

  const environment = resolveEnvironment({ env: deps.env });
  // один gate процесса на все сессии и на анализ автопрофилей: без бакета, общая пауза
  // после 429
  const gate = new RateGate(null);
  // один предел одновременных запросов к модели на процесс; размер — из ПОЛЬЗОВАТЕЛЬСКОГО
  // конфига (проект его не поднимает), пересчёт при смене настроек — `PATCH /settings`
  const slots = new SlotGate(userConcurrency(deps.env));
  const app = createApp({
    token,
    environment,
    env: deps.env,
    slots,
    channels: { gate },
    build: makeSessionBuild({ env: deps.env, gate, slots }),
    trustCheck: makeTrustCheck(deps.env),
    // Вход пользователя в ОС сам по себе не должен инициировать запрос к модели.
    ...(!supervised && {
      weekly: (signal: AbortSignal) => weeklyAtStart(deps.env, gate, slots, signal),
    }),
  });
  let server: Listening;
  try {
    server = (deps.listen ?? defaultListen)(app.fetch, { hostname: "127.0.0.1", port });
  } catch (err) {
    await shutdown(app);
    deps.err(`luna serve: cannot listen on 127.0.0.1:${port}: ${message(err)}\n`);
    return 1;
  }
  let stopSourceAuth: (() => void) | undefined;
  try {
    stopSourceAuth = startSourceAuth(app.state, server.port ?? port);
    // Только владелец очереди восстанавливает привязки до первого пробуждения D9.
    if (environment.telegram) app.state.channels.start();
    app.state.planner.start(app.state);
    writeTokenFile(
      {
        port: server.port ?? port,
        token,
        pid: process.pid,
        fingerprint: codeFingerprint(),
        profileFingerprint: environment.profileFingerprint,
        policyFingerprint: environment.policyFingerprint,
        // клиент с другим ключом в окружении узнает, что сервер ходит с прежним
        keys: keyFingerprints(deps.env, presetKeyVars()),
        // клиент с другой базой или каталогом состояния узнает, что сервер пишет не туда
        dbPath: dbPath(deps.env),
        stateDir: userStateDir(deps.env),
      },
      deps.env,
    );
    await (deps.wait ?? untilSignal)();
  } finally {
    stopSourceAuth?.();
    // сначала — ни одного нового соединения (и хода), затем отмена запусков и закрытие
    // runtime'ов, затем закрыть оставшиеся соединения (потоки SSE)
    server.stop(false).catch(() => {});
    try {
      await shutdown(app);
    } finally {
      try {
        await server.stop(true);
      } finally {
        // языковые серверы — свои группы процессов: закрываются явно, а не сиротами
        await (deps.lspPool ?? defaultLspPool()).closeAll();
      }
    }
  }
  return 0;
}
