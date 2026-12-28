/**
 * `luna server ensure [--json]`: найти работающий локальный сервер или запустить его и
 * напечатать адрес/токен одной строкой JSON. Нужна десктопу (Electron), который сам не
 * тянет `@luna/core`. Работающий сервер другого кода без идущей работы перезапускается,
 * с идущей — не трогается (`busy_other_version`). `--replace` перезапускает его и занятым:
 * десктоп передаёт флаг только после явного подтверждения пользователя («Остановить другую
 * версию»). В JSON всегда есть `log` — журнал фонового сервера.
 */
import { PROTOCOL_VERSION } from "@luna/protocol";
import type { CliDeps } from "../cli.ts";
import { readTokenFile } from "../server/auth.ts";
import { BusyOtherVersionError, type EnsureRunningOptions, logPath } from "../server/run.ts";
import { VERSION } from "../version.ts";

const USAGE = "usage: luna server {ensure [--json] [--replace],stop}";

const ENSURE_FLAGS = new Set(["--json", "--replace"]);

/** Подмены для тестов: всё, что принимает `ensureRunning` (fingerprint, spawn, kill, …). */
export type ServerCommandExtras = Partial<Omit<EnsureRunningOptions, "env" | "refuseBusyRestart">>;

export async function runServerCommand(
  argv: string[],
  deps: Pick<CliDeps, "env" | "out" | "err">,
  extras: ServerCommandExtras = {},
): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "stop" && rest.length === 0) {
    // десктоп останавливает только сервер, который сам запустил (`started: true`)
    const { stopServer } = await import("../server/run.ts");
    try {
      const stopped = await stopServer({ ...extras, env: deps.env });
      deps.out(`${JSON.stringify({ ok: true, stopped })}\n`);
      return 0;
    } catch {
      const error = "Сервер не остановлен. Проверьте активные задачи и luna service status.";
      deps.out(`${JSON.stringify({ ok: false, stopped: false, error })}\n`);
      return 1;
    }
  }
  if (sub !== "ensure" || rest.some((a) => !ENSURE_FLAGS.has(a))) {
    deps.err(`${USAGE}\n`);
    return 2;
  }
  const json = rest.includes("--json");
  const replace = rest.includes("--replace");
  const log = logPath(deps.env);
  const { ensureRunning } = await import("../server/run.ts");
  // токен сервера, который работал до вызова: тот же токен после — значит `started: false`
  const before = new Set<string>();
  const prior = readTokenFile(deps.env);
  if (prior !== null) before.add(prior.token);
  try {
    // предупреждения (перезапуск устаревшего сервера) — в stderr: stdout только для JSON
    const info = await ensureRunning({
      onWarn: (text) => deps.err(`${text}\n`),
      ...extras,
      env: deps.env,
      coordinateUpdate: true,
      refuseBusyRestart: !replace,
    });
    // Служба может опубликовать токен, пока Desktop ждёт server.lock.
    const started = !info.managed && !before.has(info.token);
    const result = {
      ok: true,
      url: info.url,
      token: info.token,
      version: VERSION,
      protocol: PROTOCOL_VERSION,
      started,
      log,
    };
    deps.out(json ? `${JSON.stringify(result)}\n` : `${info.url}\n`);
    return 0;
  } catch (err) {
    const body =
      err instanceof BusyOtherVersionError
        ? {
            ok: false,
            error: "busy_other_version",
            version: err.version,
            // `unknown` — старый сервер не сообщает о работе: повтор не поможет
            work: err.unknownWork ? "unknown" : "running",
            log,
          }
        : { ok: false, error: err instanceof Error ? err.message : String(err), log };
    if (json) deps.out(`${JSON.stringify(body)}\n`);
    else deps.err(`luna: ${body.error}\n`);
    return 1;
  }
}
