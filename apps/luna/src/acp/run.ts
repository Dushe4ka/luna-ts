/**
 * `luna acp`: ACP-агент для редакторов поверх stdio (порт `PY/luna/core/acp_app.py` `run`).
 *
 * stdout — канал протокола (строки JSON), поэтому всё прочее (`console.log` и предупреждения
 * сборки агента) уходит в stderr (R10). Перенаправление стоит до ленивых импортов ниже и до
 * сборки агента. `@luna/core` к этому моменту уже загружен статическим импортом `cli.ts`, но
 * при импорте он ничего не печатает.
 */
import type { CliDeps } from "../cli.ts";
import { CANCEL_SIGNALS, type CancelSignal, SIGNAL_EXIT } from "../signals.ts";

/** Поток вывода: достаточно знать, терминал ли он. */
export interface MaybeTty {
  isTTY?: boolean;
}

/**
 * stdout — не терминал (Python `_stdout_is_a_stream`): `luna acp` запускает редактор с
 * pipe'ами; в терминале протокол — мусор на экране.
 */
export const stdoutIsPipe = (stream: MaybeTty): boolean => stream.isTTY !== true;

/**
 * Перенаправить `console.log` / `info` / `debug` в `console.error` (stderr). Нужно до сборки
 * агента и ленивых импортов: одна строка не-JSON в stdout ломает JSON-RPC редактора.
 */
export function redirectConsole(): void {
  const toStderr = (...args: unknown[]) => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
}

/** Запись в stdout процесса как `WritableStream`: промис — после сброса куска. */
function stdoutStream(): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write: (chunk) =>
      new Promise<void>((resolve, reject) => {
        process.stdout.write(chunk, (err) => (err ? reject(err) : resolve()));
      }),
  });
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * `luna acp`: обслуживать ACP по stdio, пока редактор не закроет соединение. Выход 0; лишние
 * аргументы или stdout-терминал — 2; база или реестр не открылись — 1; SIGINT / SIGTERM /
 * SIGHUP — 130 / 143 / 129 (соединение закрывается, `finally` закрывает реестр и языковые
 * серверы — без этого SIGTERM оставил бы их сиротами). Пустой stdin (редактор уже ушёл) сразу
 * закрывает соединение — это заменяет Python-проверку `_stdin_is_readable_stream`.
 */
export async function runAcp(
  argv: string[],
  deps: CliDeps,
  stdout: MaybeTty = process.stdout,
): Promise<number> {
  if (argv.length > 0) {
    deps.err("luna acp: unexpected arguments\n");
    return 2;
  }
  if (!stdoutIsPipe(stdout)) {
    deps.err("luna acp: stdin and stdout must be pipes; this command is launched by an editor\n");
    return 2;
  }
  // до ленивых импортов ниже и до сборки агента
  redirectConsole();

  const [{ ndJsonStream }, core, { createAcpApp }, { makeSessionBuild, RuntimeRegistry }, store] =
    await Promise.all([
      import("@agentclientprotocol/sdk"),
      import("@luna/core"),
      import("./agent.ts"),
      import("../server/runtime.ts"),
      import("../store.ts"),
    ]);
  const { env } = deps;
  let log: InstanceType<typeof core.EventLog>;
  let registry: InstanceType<typeof RuntimeRegistry>;
  try {
    log = new core.EventLog(store.dbPath(env));
  } catch (err) {
    deps.err(`luna acp: ${errorText(err)}\n`);
    return 1;
  }
  try {
    // один gate процесса на все сессии: без бакета, общая пауза после 429 (как `luna serve`)
    registry = new RuntimeRegistry(makeSessionBuild({ env, gate: new core.RateGate(null) }), {
      log,
      manager: new core.AgentManager(),
      env,
    });
  } catch (err) {
    log.close();
    deps.err(`luna acp: ${errorText(err)}\n`);
    return 1;
  }
  let caught: CancelSignal | null = null;
  const handlers: Array<[CancelSignal, () => void]> = [];
  try {
    const stream = ndJsonStream(stdoutStream(), Bun.stdin.stream());
    const connection = createAcpApp({ log, registry, env }).connect(stream);
    for (const signal of CANCEL_SIGNALS) {
      const handler = () => {
        caught ??= signal;
        connection.close();
      };
      handlers.push([signal, handler]);
      process.on(signal, handler);
    }
    await connection.closed;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    try {
      await registry.aclose();
    } finally {
      try {
        // языковые серверы — свои группы процессов: закрываются явно, а не сиротами
        await core.defaultLspPool().closeAll();
      } finally {
        log.close();
      }
    }
  }
  return caught === null ? 0 : SIGNAL_EXIT[caught];
}
