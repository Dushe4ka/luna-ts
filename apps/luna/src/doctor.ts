/**
 * `luna doctor`: здорова ли установка (порт `doctor` из `PY/luna/doctor.py`; `luna update` —
 * фаза 8, где появится установщик).
 *
 * Проверки адаптированы под TS: вместо Python — среда выполнения Bun, плюс каталог состояния,
 * `/health` сервера и наличие ключа выбранного провайдера. Сервер ради отчёта не запускается,
 * ключ не печатается — только факт и источник.
 */
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { LunaClient } from "@luna/client";
import {
  describeShell,
  detectLanguage,
  findServer,
  findShell,
  LSP_SERVERS,
  processAlive,
  type ShellLookup,
  ShellNotFound,
  serverCandidates,
  userConfigDir,
  userStateDir,
} from "@luna/core";
import pkg from "../package.json" with { type: "json" };
import { loadConfig } from "./config/config.ts";
import { keyHint, mergeProviders, resolveApiKey } from "./config/providers.ts";
import { offlineWarnings } from "./offline.ts";
import { tokenPath } from "./server/auth.ts";

type Env = Record<string, string | undefined>;

/** Таймаут `/health`: doctor не должен висеть на зависшем сервере. */
export const HEALTH_TIMEOUT_MS = 3000;

/** Одна строка отчёта. */
export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  hint?: string;
  /** Информационная строка: на код выхода не влияет, неудача помечается `--`, а не `ОШ`. */
  info?: boolean;
}

/** Зависимости проверок (тесты подменяют; по умолчанию — настоящая среда). */
export interface DoctorDeps {
  env: Env;
  /** Путь исполняемого файла Luna. */
  execPath?: string;
  /** Версия среды выполнения. */
  runtimeVersion?: string;
  which?: (bin: string, env: Env) => string | null;
  isAlive?: (pid: number) => boolean;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  healthTimeoutMs?: number;
  shell?: ShellLookup;
  /** Папка проекта для строки LSP; по умолчанию `process.cwd()`. */
  cwd?: string;
  /** Поиск языкового сервера; по умолчанию `findServer` (только `PATH`). */
  lspFind?: (language: string, env: Env) => string[] | null;
}

/** Значение PATH: на Windows ключ может быть `Path` (копия `process.env`), ищем без регистра. */
export function pathOf(env: Env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return env.PATH;
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  return key === undefined ? undefined : env[key];
}

const defaultWhich = (bin: string, env: Env): string | null => {
  const path = pathOf(env);
  return Bun.which(bin, path === undefined ? {} : { PATH: path });
};

/** Подсказка Python `INSTALL_HINT`. */
const INSTALL_HINT =
  "Для команд на Windows нужен Git for Windows (Git Bash): https://git-scm.com/download/win " +
  "— или укажите путь к bash.exe в LUNA_GIT_BASH_PATH";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Каталог доступен для записи (или, если его ещё нет, — ближайший существующий предок). */
function writable(dir: string): boolean {
  try {
    let at = dir;
    while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
    accessSync(at, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function dirCheck(name: string, resolve: () => string): Check {
  try {
    const dir = resolve();
    const ok = writable(dir);
    return ok ? { name, ok, detail: dir } : { name, ok, detail: dir, hint: "нет прав на запись" };
  } catch (err) {
    return { name, ok: false, detail: `не удалось определить: ${message(err)}` };
  }
}

/** Все проверки; не бросает исключений. */
export async function collect(deps: DoctorDeps): Promise<Check[]> {
  const { env } = deps;
  const which = deps.which ?? defaultWhich;
  const checks: Check[] = [
    { name: "luna", ok: true, detail: `${pkg.version} (${deps.execPath ?? process.execPath})` },
    { name: "runtime", ok: true, detail: `bun ${deps.runtimeVersion ?? Bun.version}` },
  ];
  const onPath = which("luna", env);
  checks.push(
    onPath
      ? { name: "path", ok: true, detail: onPath }
      : {
          name: "path",
          ok: false,
          detail: "luna нет в PATH",
          hint: "добавьте каталог с luna в PATH и откройте новый терминал",
        },
  );
  checks.push(dirCheck("config", () => userConfigDir(env)));
  checks.push(dirCheck("state", () => userStateDir(env)));
  const lookup: ShellLookup = { env, which: (bin) => which(bin, env), ...deps.shell };
  try {
    findShell(lookup);
    checks.push({ name: "shell", ok: true, detail: describeShell(lookup) });
  } catch (err) {
    if (!(err instanceof ShellNotFound)) throw err;
    // как Python: заданный, но негодный LUNA_GIT_BASH_PATH объясняется отдельно
    const explicit = (lookup.env ?? env).LUNA_GIT_BASH_PATH;
    checks.push({
      name: "shell",
      ok: false,
      detail: "оболочка для команд не найдена",
      hint: explicit
        ? `LUNA_GIT_BASH_PATH=${explicit}: файл не найден или это не Git Bash`
        : INSTALL_HINT,
    });
  }
  const git = which("git", env);
  checks.push(
    git
      ? { name: "git", ok: true, detail: git }
      : {
          name: "git",
          ok: false,
          detail: "git не найден",
          hint: "нужен для /undo: https://git-scm.com/downloads",
        },
  );
  checks.push(await serverCheck(deps));
  checks.push(keyCheck(env));
  checks.push(...offlineChecks(env));
  checks.push(lspCheck(deps));
  return checks;
}

/**
 * Язык проекта и его языковой сервер (информационно). Язык — как у агента: `[agent] language`
 * (`.luna.toml` только читается, код проекта не запускается), иначе по маркерам.
 */
export function lspCheck(deps: DoctorDeps): Check {
  const cwd = deps.cwd ?? process.cwd();
  let language = "";
  try {
    // `.luna.toml` читается без проверки доверия: это безвредно — значение только выбирает
    // строку фиксированной таблицы серверов, ничего из проекта не запускается
    language = loadConfig({ env: deps.env, cwd }).language;
  } catch {
    // битый конфиг — язык по маркерам
  }
  language ||= detectLanguage(cwd) ?? "";
  if (!language) {
    return {
      name: "LSP",
      ok: true,
      info: true,
      detail: "язык проекта не определён ([agent] language)",
    };
  }
  if (serverCandidates(language).length === 0) {
    // язык вне таблицы (`ruby`, опечатка) — сервер не найдётся никогда, «что поставить» нет
    return {
      name: "LSP",
      ok: false,
      info: true,
      detail:
        `язык '${language}' не поддерживается; ` +
        `поддерживаются: ${Object.keys(LSP_SERVERS).join(", ")}`,
    };
  }
  const argv = (deps.lspFind ?? findServer)(language, deps.env);
  if (argv !== null) {
    return { name: "LSP", ok: true, info: true, detail: `${language} → ${argv[0] ?? ""}` };
  }
  const candidates = [...new Set(serverCandidates(language).map((c) => c[0]))];
  const hint = candidates.length > 0 ? `; установите один из: ${candidates.join(", ")}` : "";
  return {
    name: "LSP",
    ok: false,
    info: true,
    detail: `${language} — сервер не найден${hint}`,
  };
}

function corrupt(env: Env): Check {
  return {
    name: "server",
    ok: false,
    detail: "server.json повреждён",
    hint: `удалите ${tokenPath(env)} — Luna создаст его заново`,
  };
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/** Состояние сервера; повреждённый `server.json` — проваленная проверка, не сбой. */
export async function serverCheck(deps: DoctorDeps): Promise<Check> {
  const { env } = deps;
  let raw: string;
  try {
    raw = readFileSync(tokenPath(env), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { name: "server", ok: true, detail: "не запущен" };
    }
    return {
      name: "server",
      ok: false,
      detail: `server.json не читается: ${message(err)}`,
      hint: `проверьте права на ${tokenPath(env)}`,
    };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return corrupt(env);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return corrupt(env);
  const { pid, port, token } = data as Record<string, unknown>;
  if (!isInt(pid) || pid <= 0 || !isInt(port) || port < 1 || port > 65535) return corrupt(env);
  if (typeof token !== "string" || !token) return corrupt(env);
  if (!(deps.isAlive ?? processAlive)(pid))
    return { name: "server", ok: true, detail: "не запущен" };
  const timeout = deps.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
  const send = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const client = new LunaClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    fetch: (input, init) => send(input, { ...init, signal: AbortSignal.timeout(timeout) }),
  });
  try {
    const health = await client.health();
    const version = typeof health.version === "string" ? `, версия ${health.version}` : "";
    return { name: "server", ok: true, detail: `работает (pid ${pid}${version})` };
  } catch (err) {
    return {
      name: "server",
      ok: false,
      detail: `процесс жив (pid ${pid}), но /health не отвечает: ${message(err)}`,
      hint: `остановите процесс ${pid} и удалите ${tokenPath(env)} — Luna запустит сервер заново`,
    };
  } finally {
    await client.close();
  }
}

/** Ключ выбранного провайдера: факт и источник, сам ключ не читается дальше `resolveApiKey`. */
export function keyCheck(env: Env): Check {
  try {
    // проектный `.luna.toml` не читаем: папка может быть не доверенной — берём пользовательские
    // слои (config.toml, окружение)
    const config = loadConfig({ env, cwd: userConfigDir(env) });
    const registry = mergeProviders(config.customProviders);
    const spec = Object.hasOwn(registry, config.provider) ? registry[config.provider] : undefined;
    if (!spec) {
      return {
        name: "key",
        ok: false,
        detail: `неизвестный провайдер ${config.provider}`,
        hint: "выберите другой: `luna config set provider <имя>`",
      };
    }
    if (!spec.envVar) return { name: "key", ok: true, detail: `${config.provider}: ключ не нужен` };
    let key: string | null = null;
    try {
      key = resolveApiKey(config.provider, spec, env);
    } catch {
      key = null;
    }
    if (key) {
      const fromEnv = !spec.project && Boolean(env[spec.envVar]);
      const source = fromEnv ? `переменная ${spec.envVar}` : "файл ключей";
      return { name: "key", ok: true, detail: `${config.provider}: ключ найден (${source})` };
    }
    return {
      name: "key",
      ok: false,
      detail: `${config.provider}: ключ не найден`,
      hint: `экспортируйте ${spec.envVar} или выполните \`luna config set-key ${config.provider}\`. ${keyHint(config.provider)}`,
    };
  } catch (err) {
    return { name: "key", ok: false, detail: `не удалось определить: ${message(err)}` };
  }
}

/** Строка `offline` (вкл/выкл) и предупреждения режима «Без интернета» (`--`, не ошибки). */
export function offlineChecks(env: Env): Check[] {
  try {
    const config = loadConfig({ env, cwd: userConfigDir(env) });
    const checks: Check[] = [
      { name: "offline", ok: true, info: true, detail: config.offline ? "вкл" : "выкл" },
    ];
    for (const warning of offlineWarnings(config, [])) {
      checks.push({ name: "offline", ok: false, info: true, detail: warning });
    }
    return checks;
  } catch (err) {
    return [
      { name: "offline", ok: false, info: true, detail: `не удалось определить: ${message(err)}` },
    ];
  }
}

/** Текстовый отчёт: проверка на строку, подсказки — отступом ниже. */
export function render(checks: readonly Check[]): string {
  const lines: string[] = [];
  for (const check of checks) {
    const mark = check.ok ? "ок " : check.info ? "-- " : "ОШ ";
    lines.push(`${mark} ${check.name.padEnd(7)} ${check.detail}`);
    if (check.hint) lines.push(`            → ${check.hint}`);
  }
  return lines.join("\n");
}

/** `luna doctor`: код выхода 0, если прошли все проверки, кроме информационных, иначе 1. */
export async function runDoctor(
  _argv: readonly string[],
  deps: DoctorDeps & { out: (text: string) => void },
): Promise<number> {
  const checks = await collect(deps);
  deps.out(`${render(checks)}\n`);
  return checks.every((c) => c.ok || c.info) ? 0 : 1;
}
