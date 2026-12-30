/** Единый интерфейс для установщика, CLI, диагностики и TUI. */
import { rmSync } from "node:fs";
import { isFile, userStateDir } from "@luna/core";
import { piEdition } from "../extensions/pi-pack.ts";
import { readTokenFile, type TokenFile, tokenPath } from "../server/auth.ts";
import {
  codeFingerprint,
  defaultBusyCheck,
  defaultIsAlive,
  defaultIsOurs,
  type EnsureRunningOptions,
  stopUnmanagedLocked,
  waitExit,
  waitForOwnerExit,
  withServerLock,
} from "../server/run.ts";
import { dbPath } from "../store.ts";
import { VERSION } from "../version.ts";
import { type ManagerStatus, ServiceManager } from "./manager.ts";
import {
  compatible,
  managed,
  type Registration,
  readService,
  ServiceError,
  type ServiceState,
  sameProfile,
  serviceEnvironment,
  writeService,
} from "./state.ts";

type Options = Pick<
  EnsureRunningOptions,
  | "env"
  | "platform"
  | "uid"
  | "run"
  | "isAlive"
  | "isOurs"
  | "busyCheck"
  | "kill"
  | "timeoutMs"
  | "fingerprint"
>;
interface CommandOptions extends Options {
  out: (text: string) => void;
  err: (text: string) => void;
}

const USAGE = "luna service {install [--auto | --linger],status,start,stop,uninstall} [--json]";
const REPAIR = "Проверьте путь к Luna и профиль, затем выполните luna service install.";
const STOPPED = "Служба остановлена. Выполните luna service start.";
const safeError = (err: unknown) =>
  err instanceof ServiceError
    ? err.message
    : "Не удалось управлять службой Luna. Проверьте права на профиль и состояние службы в ОС.";

async function live(opts: Options): Promise<TokenFile | null> {
  const data = readTokenFile(opts.env);
  if (
    !data ||
    !Number.isSafeInteger(data.pid) ||
    data.pid <= 0 ||
    !(opts.isAlive ?? defaultIsAlive)(data.pid) ||
    !(await (opts.isOurs ?? defaultIsOurs)(data))
  )
    return null;
  return data;
}

async function ready(opts: Options): Promise<TokenFile> {
  const until = Date.now() + (opts.timeoutMs ?? 5000);
  for (;;) {
    const data = await live(opts);
    if (data) return data;
    if (Date.now() >= until) break;
    await Bun.sleep(100);
  }
  throw new ServiceError("Служба не ответила вовремя. Выполните luna service status.");
}

/** Горячий путь требует только локальную проверку с токеном. Внешний stop тоже уважаем. */
export async function currentService(opts: Options): Promise<TokenFile> {
  const current = await live(opts);
  if (current) return current;
  const manager = new ServiceManager(opts);
  const status = await manager.inspect();
  if (!status.available) throw new ServiceError(manager.hint);
  if (!status.installed) throw new ServiceError(REPAIR);
  if (status.active === false || !status.enabled) throw new ServiceError(STOPPED);
  return ready(opts);
}

async function idle(opts: Options, data: TokenFile) {
  if ((await (opts.busyCheck ?? defaultBusyCheck)(data)).busy) {
    throw new ServiceError(
      "Есть активные задачи или занятость неизвестна. Дождитесь завершения и повторите команду.",
    );
  }
  if (readTokenFile(opts.env)?.token !== data.token) {
    throw new ServiceError("Сервер сменился. Повторите команду.");
  }
}

/** Вызывается только под server.lock. Остановка через ОС не запускает restart-on-failure. */
export async function stopManagedLocked(
  opts: Options,
  entry: Registration,
  remove: boolean,
): Promise<boolean> {
  const manager = new ServiceManager(opts);
  const [status, current] = await Promise.all([manager.inspect(), live(opts)]);
  if (entry.platform !== manager.platform || !status.available)
    throw new ServiceError(manager.hint);
  const pid = readTokenFile(opts.env)?.pid;
  if (current) await idle(opts, current);
  else if (
    status.active ||
    (status.active === null && pid && (opts.isAlive ?? defaultIsAlive)(pid))
  ) {
    throw new ServiceError(
      "Служба ещё запускается или не отвечает. Проверьте luna service status.",
    );
  }
  writeService(opts.env, { ...entry, mode: "stopped" });
  try {
    await manager.stop(status, remove, !!current);
  } catch (err) {
    if (current && (opts.isAlive ?? defaultIsAlive)(current.pid)) writeService(opts.env, entry);
    throw err;
  }
  // Между проверкой и /End могла появиться первая запись server.json.
  await waitForOwnerExit(opts.env, opts.timeoutMs);
  const stopped = current ?? readTokenFile(opts.env);
  if (stopped) {
    await waitExit(stopped.pid, opts.isAlive ?? defaultIsAlive, opts.timeoutMs ?? 5000);
    if (readTokenFile(opts.env)?.token === stopped.token)
      rmSync(tokenPath(opts.env), { force: true });
  }
  if (await live(opts)) throw new ServiceError("Сервер ещё работает. Повторите остановку.");
  if (remove) writeService(opts.env, { mode: "disabled" });
  return stopped !== null;
}

function registration(opts: Options, manager: ServiceManager): Registration {
  return {
    mode: "enabled",
    platform: manager.platform,
    executable: process.execPath,
    fingerprint: (opts.fingerprint ?? codeFingerprint)(),
    version: VERSION,
    edition: piEdition(),
    env: serviceEnvironment(opts.env, manager.platform, process.execPath),
  };
}

async function install(
  opts: Options,
  previous: ServiceState,
  start: boolean,
  auto: boolean,
  linger: boolean,
) {
  if (start && !managed(previous))
    throw new ServiceError("Служба не установлена. Выполните luna service install.");
  const manager = new ServiceManager(opts);
  const entry = registration(opts, manager);
  const [status, current] = await Promise.all([manager.inspect(), live(opts)]);
  if (!status.available) throw new ServiceError(manager.hint);
  if (!status.installed && (status.enabled || status.active)) {
    throw new ServiceError("Имя службы уже занято. Проверьте регистрацию в ОС.");
  }
  if (linger && manager.platform !== "linux")
    throw new ServiceError("--linger доступен только на Linux.");
  if (managed(previous)) {
    const moved = previous.executable !== entry.executable;
    // Desktop и консоль могут быть разными копиями Luna. Рабочая служба остаётся
    // привязана к своему бинарнику, пока владелец явно не выполнит install.
    if (
      moved &&
      auto &&
      previous.platform === entry.platform &&
      isFile(previous.executable) &&
      status.enabled &&
      sameProfile(previous, opts.env) &&
      current &&
      compatible(previous, current.fingerprint)
    )
      return;
    if (
      previous.platform !== entry.platform ||
      ((auto || start) && (moved || !sameProfile(previous, opts.env)))
    ) {
      throw new ServiceError(REPAIR);
    }
    if (auto && status.installed && (!status.enabled || (status.active === false && !current))) {
      throw new ServiceError(STOPPED);
    }
    if (start || auto) entry.env = previous.env;
    else {
      // Смена режима D9.4 из другой оболочки не снимает ограничения установки.
      entry.env.LUNA_PLUGIN_MODE ??= previous.env.LUNA_PLUGIN_MODE;
      entry.env.LUNA_PLUGIN_POLICY_FILE ??= previous.env.LUNA_PLUGIN_POLICY_FILE;
    }
    if (
      current &&
      status.enabled &&
      !moved &&
      previous.env.LUNA_AUTOMATIONS_V1 === entry.env.LUNA_AUTOMATIONS_V1 &&
      sameProfile(previous, opts.env) &&
      compatible(entry, current.fingerprint) &&
      compatible(previous, current.fingerprint)
    ) {
      if (linger && status.linger !== true) await manager.enableLinger();
      return;
    }
    if (current || status.active) await stopManagedLocked(opts, previous, false);
  } else if (current) {
    // В том числе старый 0.1.16 с тем же VERSION. Передача владения только после выхода.
    await idle(opts, current);
    if (!(await stopUnmanagedLocked(opts)))
      throw new ServiceError("Не удалось остановить прежний сервер.");
  }
  writeService(opts.env, entry);
  try {
    if (start && status.installed && !current && !status.active) {
      await manager.start(status);
    } else {
      await manager.install(entry, status.enabled && !current && !status.active);
    }
  } catch (err) {
    // Ошибка установки не меняет решение владельца. Убираем только новую регистрацию.
    writeService(opts.env, previous);
    if (!status.installed) {
      const partial = await manager.inspect();
      if (partial.installed) await manager.stop(partial, true, false);
    }
    throw err;
  }
  const server = await ready(opts);
  if (!compatible(entry, server.fingerprint)) throw new ServiceError(REPAIR);
  if (linger && status.linger !== true) await manager.enableLinger();
}

async function change(opts: Options, action: string, auto: boolean, linger: boolean) {
  const state = readService(opts.env);
  if (auto && state && state.mode !== "enabled")
    return "Автозапуск отключён владельцем. Выбор сохранён.";
  if (action === "stop" || action === "uninstall") {
    if (managed(state)) await stopManagedLocked(opts, state, action === "uninstall");
    else if (action === "uninstall") {
      // Прерванная установка могла оставить unit, plist или задачу без записи профиля.
      const manager = new ServiceManager(opts);
      const status = await manager.inspect();
      if (status.installed) await manager.stop(status, true, false);
      writeService(opts.env, { mode: "disabled" });
    } else
      throw new ServiceError(
        "Служба не установлена. Для обычного сервера выполните luna server stop.",
      );
  } else {
    await install(opts, state, action === "start", auto, linger);
  }
  return null;
}

function describe(
  manager: ServiceManager,
  status: ManagerStatus,
  state: ServiceState,
  current: TokenFile | null,
) {
  const registered = managed(state);
  const auto = registered && state.mode === "enabled" && status.installed && status.enabled;
  const server = current ? "Сервер работает." : "Сервер не отвечает.";
  const info = [server];
  if (state?.mode === "disabled") info.push("Автозапуск отключён владельцем.");
  else if (!registered) info.push("Служба не установлена. Установить — luna service install.");
  else if (state.mode === "stopped") info.push(STOPPED);
  else if (!status.installed) info.push(REPAIR);
  else if (!auto || !current) info.push("Проверьте службу и выполните luna service start.");
  if (!status.available) info.push(manager.hint);
  else if (manager.platform === "linux") {
    if (status.linger === true) {
      info.push(
        auto
          ? "linger включён. Служба остаётся после выхода из SSH и стартует без входа при загрузке ОС."
          : "linger включён. Автозапуск службы не активен.",
      );
    } else {
      info.push(
        status.linger === false
          ? "linger выключен. После последнего выхода из SSH сервер может остановиться. Запуск без входа не гарантирован."
          : "Не удалось проверить linger. Работа после выхода из SSH не подтверждена.",
      );
      info.push(
        "Для постоянной работы — luna service install --linger. Если нет прав, обратитесь к администратору.",
      );
    }
  } else if (auto) {
    info.push(
      "Запуск при входе в учётную запись. Закрытие окна оставляет сервер в фоне. Во сне и после выхода из учётной записи он недоступен.",
    );
  }
  return { autostart: auto, info };
}

async function report(opts: Options) {
  const state = readService(opts.env);
  const manager = new ServiceManager(opts);
  const [status, current] = await Promise.all([manager.inspect(), live(opts)]);
  const { autostart, info } = describe(manager, status, state, current);
  const profileMismatch =
    (managed(state) && !sameProfile(state, opts.env)) ||
    (current?.dbPath !== undefined && current.dbPath !== dbPath(opts.env)) ||
    (current?.stateDir !== undefined && current.stateDir !== userStateDir(opts.env));
  const pathChanged = managed(state) && !isFile(state.executable);
  const outdated =
    !!current &&
    (managed(state)
      ? !compatible(state, current.fingerprint) ||
        (state.executable === process.execPath &&
          state.fingerprint !== (opts.fingerprint ?? codeFingerprint)())
      : current.fingerprint !== (opts.fingerprint ?? codeFingerprint)());
  if (profileMismatch) info.push("Другая база, каталог состояния, редакция или политика запуска.");
  if (pathChanged) info.push(`Путь к бинарнику изменился. ${REPAIR}`);
  if (outdated)
    info.push("Версия работающего сервера отличается. Завершите задачи перед обновлением.");
  return {
    platform: manager.platform,
    ...status,
    mode: state?.mode ?? "manual",
    autostart,
    running: !!current,
    profileMismatch,
    pathChanged,
    outdated,
    message: info.join("\n"),
  };
}

export async function serviceStatus(opts: Options = { env: process.env }): Promise<string> {
  try {
    return (await report(opts)).message;
  } catch (err) {
    return safeError(err);
  }
}

export async function serviceCommand(
  args: string[],
  opts: CommandOptions = {
    env: process.env,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  },
): Promise<number> {
  const [action = "status", ...flags] = args;
  const json = flags.includes("--json");
  const auto = flags.includes("--auto");
  const linger = flags.includes("--linger");
  if (action === "--help" || action === "-h") {
    opts.out(`${USAGE}\n`);
    return 0;
  }
  if (
    !["install", "status", "start", "stop", "uninstall"].includes(action) ||
    flags.some((flag) => !["--auto", "--json", "--linger"].includes(flag)) ||
    flags.length !== new Set(flags).size ||
    (auto && linger) ||
    ((auto || linger) && action !== "install")
  ) {
    opts.err(`${USAGE}\n`);
    return 2;
  }
  try {
    const skipped =
      action === "status"
        ? null
        : await withServerLock(opts.env, () => change(opts, action, auto, linger));
    const result = skipped ? { message: skipped, skipped: true } : await report(opts);
    opts.out(`${json ? JSON.stringify({ ok: true, ...result }) : result.message}\n`);
    return 0;
  } catch (err) {
    const message = safeError(err);
    if (json) opts.out(`${JSON.stringify({ ok: false, message })}\n`);
    else opts.err(`${message}\n`);
    return 1;
  }
}
