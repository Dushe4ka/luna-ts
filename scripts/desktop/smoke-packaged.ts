// Смоук упакованного luna из `desktop:dist -- --dir`: бинарник из ресурсов приложения
// (`<resources>/luna/luna(.exe)`, подписанный и упакованный electron-builder) запускает сервер
// (`luna server ensure --json`), отвечает на `/health`, переиспользуется и останавливается
// (`luna server stop`). Временные HOME/XDG/APPDATA — настоящие настройки не трогаются.
// Использование: bun scripts/desktop/smoke-packaged.ts [путь к бинарнику luna]
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "../..");
const dist = join(root, "apps/desktop/dist");
const exe = process.platform === "win32" ? "luna.exe" : "luna";

/** Сколько ждать одну команду luna, мс. */
const COMMAND_TIMEOUT_MS = 60_000;
/** Сколько ждать выхода остановленного сервера, мс. */
const EXIT_TIMEOUT_MS = 10_000;

/** Провал смоука: бросается, чтобы `finally` успел погасить свой сервер. */
function fail(message: string): never {
  throw new Error(message);
}

/** Бинарник luna в распакованном приложении текущей ОС (`dist/<платформа>…`). */
function findBinary(): string {
  if (!existsSync(dist)) fail(`нет ${dist}: сначала bun run desktop:dist -- --dir`);
  const candidates: string[] = [];
  for (const dir of readdirSync(dist)) {
    if (process.platform === "darwin" && dir.startsWith("mac")) {
      candidates.push(join(dist, dir, "Luna.app/Contents/Resources/luna", exe));
    } else if (process.platform === "win32" && dir.startsWith("win") && dir.endsWith("unpacked")) {
      candidates.push(join(dist, dir, "resources/luna", exe));
    } else if (
      process.platform === "linux" &&
      dir.startsWith("linux") &&
      dir.endsWith("unpacked")
    ) {
      candidates.push(join(dist, dir, "resources/luna", exe));
    }
  }
  const found = candidates.filter((p) => existsSync(p));
  if (found.length === 0)
    fail(`в ${dist} нет упакованного ${exe} (искали: ${candidates.join(", ")})`);
  // для текущей архитектуры (mac-arm64 / mac) — если их несколько, предпочесть свою
  return found.find((p) => p.includes(process.arch)) ?? (found[0] as string);
}

const bin = process.argv[2] ?? findBinary();
const tmp = mkdtempSync(join(tmpdir(), "luna-smoke-packaged-"));
const dirs = {
  home: join(tmp, "home"),
  config: join(tmp, "config"),
  state: join(tmp, "state"),
  roaming: join(tmp, "AppData", "Roaming"),
  local: join(tmp, "AppData", "Local"),
  personal: join(tmp, "Documents", "Luna"),
};
for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });

// окружение раннера без переменных Luna: токен, база и ключи снаружи не должны просочиться
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined && !key.startsWith("LUNA_")) env[key] = value;
}
Object.assign(env, {
  HOME: dirs.home,
  USERPROFILE: dirs.home,
  XDG_CONFIG_HOME: dirs.config,
  XDG_STATE_HOME: dirs.state,
  APPDATA: dirs.roaming,
  LOCALAPPDATA: dirs.local,
  LUNA_PERSONAL_DIR: dirs.personal,
});
const serverJson = join(dirs.config, "luna", "server.json");

/** Запустить `luna args` и вернуть stdout/stderr/код выхода. */
function luna(args: string[]) {
  const p = Bun.spawnSync([bin, ...args], {
    env,
    cwd: tmp,
    stdout: "pipe",
    stderr: "pipe",
    timeout: COMMAND_TIMEOUT_MS,
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

/** Последняя JSON-строка stdout. */
function lastJson(text: string): Record<string, unknown> {
  for (const line of text.trim().split("\n").reverse()) {
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === "object" && value !== null) return value as Record<string, unknown>;
    } catch {
      // не JSON
    }
  }
  return {};
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** pid нашего (временного) сервера из его server.json. */
function serverPid(): number | null {
  try {
    const pid = (JSON.parse(readFileSync(serverJson, "utf8")) as { pid?: unknown }).pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

let pid: number | null = null;
try {
  console.log(`smoke-packaged: ${bin}`);
  const first = luna(["server", "ensure", "--json"]);
  const json = lastJson(first.out);
  if (first.code !== 0 || json.ok !== true) {
    fail(`ensure: код ${first.code}, ${first.out.trim()} ${first.err.trim()}`);
  }
  if (json.started !== true) fail(`ensure: ожидался started: true, ${first.out.trim()}`);
  if (typeof json.url !== "string" || typeof json.token !== "string") fail("ensure: нет url/token");
  if (typeof json.log !== "string" || json.log === "") fail("ensure: нет поля log");
  pid = serverPid();
  if (pid === null) fail(`нет pid в ${serverJson}`);

  const health = await fetch(`${json.url}/health`, {
    headers: { Authorization: `Bearer ${json.token}` },
    signal: AbortSignal.timeout(5000),
  });
  const body = (await health.json()) as { ok?: unknown };
  if (!health.ok || body.ok !== true) fail(`/health: HTTP ${health.status}`);

  const again = lastJson(luna(["server", "ensure", "--json"]).out);
  if (again.ok !== true || again.started !== false || again.token !== json.token) {
    fail(`повторный ensure должен переиспользовать сервер: ${JSON.stringify(again.started)}`);
  }

  const stop = luna(["server", "stop"]);
  const stopped = lastJson(stop.out);
  if (stop.code !== 0 || stopped.stopped !== true)
    fail(`stop: ${stop.out.trim()} ${stop.err.trim()}`);
  const deadline = Date.now() + EXIT_TIMEOUT_MS;
  while (alive(pid) && Date.now() < deadline) await Bun.sleep(100);
  if (alive(pid)) fail(`сервер (pid ${pid}) не завершился после stop`);
  pid = null;
  console.log("smoke-packaged: OK (ensure → /health → reuse → stop)");
} catch (err) {
  console.error(`smoke-packaged: FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  // свой временный сервер не оставляем жить, даже если смоук упал до чтения pid
  pid ??= serverPid();
  if (pid !== null && alive(pid)) {
    try {
      process.kill(pid);
    } catch {
      // уже завершился
    }
  }
  for (let i = 0; i < 5; i += 1) {
    try {
      rmSync(tmp, { recursive: true, force: true });
      break;
    } catch {
      await Bun.sleep(500); // Windows: файлы ещё держит завершающийся процесс
    }
  }
}
