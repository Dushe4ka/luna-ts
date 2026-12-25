// Смоук упакованного luna из `desktop:dist -- --dir`: бинарник из ресурсов приложения
// (`<resources>/luna/luna(.exe)`, подписанный и упакованный electron-builder) запускает сервер
// (`luna server ensure --json`), отвечает на `/health`, обрабатывает материалы через API,
// переиспользуется и останавливается
// (`luna server stop`). Временные HOME/XDG/APPDATA — настоящие настройки не трогаются.
// Использование: bun scripts/desktop/smoke-packaged.ts [--public|--closed] [путь к бинарнику luna]
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { bypassProxyForLocal } from "../../apps/luna/src/noproxy.ts";
import { LunaClient } from "../../packages/client/src/client.ts";

import { checkWindowsNotice } from "./smoke-notify.ts";
import { checkDelivery, smokePlugins } from "./smoke-plugins.ts";
import { prepareSourceModel, smokeSources, watchOutbound } from "./smoke-sources.ts";

const root = join(import.meta.dirname, "../..");
const dist = join(root, "apps/desktop/dist");
const fixtures = join(root, "apps/luna/test/fixtures/materials");
const exe = process.platform === "win32" ? "luna.exe" : "luna";
const MATERIAL_TIMEOUT_MS = 35_000;

// JPEG-версия pixel.png (1 × 1), без метаданных.
const jpeg = Buffer.from(
  "/9j/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/" +
    "8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkK" +
    "FhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKT" +
    "lJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/" +
    "9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8P" +
    "Dw8PDw8P/90ABAAB/9oACAEBAAA/APwDr//Z",
  "base64",
);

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

const args = process.argv.slice(2);
const edition = args[0] === "--closed" ? "closed" : "public";
if (args[0] === "--closed" || args[0] === "--public") args.shift();
if (args.length > 1 || args[0]?.startsWith("--"))
  fail("Ожидается [--public|--closed] [путь к luna]");
const bin = resolve(args[0] ?? findBinary());
if (basename(bin) !== exe || basename(dirname(bin)) !== "luna")
  fail("Неверный путь к бинарнику Luna");
const folder = checkDelivery(dirname(bin), edition);
if (process.platform === "darwin") {
  // Другой идентификатор выдаст помощнику отдельную иконку и разрешения.
  const helper = resolve(dirname(bin), "../../MacOS/LunaNotify");
  const signature = Bun.spawnSync(["/usr/bin/codesign", "-dv", helper]);
  if (
    signature.exitCode !== 0 ||
    !/^Identifier=dev\.luna\.desktop$/m.test(signature.stderr.toString())
  )
    fail("LunaNotify отсутствует или подписан с другим идентификатором");
}
if (process.platform === "win32") {
  const root = resolve(dirname(bin), "../..");
  checkWindowsNotice(root, existsSync(join(root, "Uninstall Luna.exe")) ? "installed" : "portable");
}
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

const env: Record<string, string> = {
  HOME: dirs.home,
  LUNA_DB: join(tmp, "luna.db"),
  USERPROFILE: dirs.home,
  XDG_CONFIG_HOME: dirs.config,
  XDG_STATE_HOME: dirs.state,
  APPDATA: dirs.roaming,
  LOCALAPPDATA: dirs.local,
  LUNA_PERSONAL_DIR: dirs.personal,
};
for (const name of ["PATH", "SystemRoot", "SYSTEMROOT"]) {
  const value = process.env[name];
  if (value !== undefined) env[name] = value;
}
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

async function checkMaterials(client: LunaClient): Promise<void> {
  const { id: sessionId } = await client.createPersonalSession();
  const files = [
    ...["pdf", "docx", "xlsx", "pptx"].map((format) => {
      const name = `known.${format}`;
      return new File([Bun.file(join(fixtures, name))], name);
    }),
    new File(["Luna Desktop"], "known.txt"),
    new File(["# Luna Desktop"], "known.md"),
    new File(["name,value\nLuna,1\n"], "known.csv"),
    new File([Bun.file(join(fixtures, "pixel.png"))], "pixel.png", { type: "image/png" }),
    ...["jpg", "jpeg"].map((format) => new File([jpeg], `pixel.${format}`, { type: "image/jpeg" })),
  ];
  for (const file of files) {
    let item = await client.uploadMaterial(sessionId, file, crypto.randomUUID());
    const deadline = Date.now() + MATERIAL_TIMEOUT_MS;
    while (item.status === "processing" && Date.now() < deadline) {
      await Bun.sleep(100);
      item = await client.getMaterial(sessionId, item.id);
    }
    if (item.status !== "ready") {
      fail(
        `${file.name}: ожидался ready, получено ${item.status} (${item.errorCode ?? "таймаут"})`,
      );
    }
    const locators = item.locatorCount;
    if (
      locators === undefined ||
      (file.type.startsWith("image/") ? locators !== 0 : locators < 1)
    ) {
      fail(`${file.name}: неверное число фрагментов: ${locators}`);
    }
    console.log(`smoke-packaged: ${file.name}: ready`);
  }
}

let pid: number | null = null;
let outbound: Awaited<ReturnType<typeof watchOutbound>> | undefined;
let model: Awaited<ReturnType<typeof prepareSourceModel>> | undefined;
try {
  bypassProxyForLocal(process.env);
  outbound = await watchOutbound(env);
  model = await prepareSourceModel(dirname(serverJson));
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

  const client = new LunaClient({ baseUrl: json.url, token: json.token });
  await checkMaterials(client);
  await smokeSources(client, tmp, model);
  model = undefined;
  console.log("smoke-packaged: sources OK");
  const session = await client.createPersonalSession();
  await smokePlugins(
    client,
    session.id,
    {
      url: json.url,
      token: json.token,
      version: typeof json.version === "string" ? json.version : "",
    },
    join(dirname(serverJson), "server-source.key"),
    folder,
    edition,
  );
  console.log("smoke-packaged: meeting-notes OK", edition);

  await client.close();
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
  if (outbound.attempts()) fail("Обнаружено обращение к внешнему прокси");
  console.log(
    "smoke-packaged: OK (ensure → /health → materials → sources → plugins → reuse → stop)",
  );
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
  await model?.close();
  await outbound?.close();
  for (let i = 0; i < 5; i += 1) {
    try {
      rmSync(tmp, { recursive: true, force: true });
      break;
    } catch {
      await Bun.sleep(500); // Windows: файлы ещё держит завершающийся процесс
    }
  }
}
