/**
 * `luna acp`: ACP-агент для редакторов поверх stdio (порт `PY/luna/core/acp_app.py` `run`).
 *
 * stdout — канал протокола (строки JSON), поэтому всё прочее (`console.log` и предупреждения
 * сборки агента) уходит в stderr (R10). Тяжёлые модули грузятся лениво — уже после
 * перенаправления: их код при импорте не может испортить stdout.
 */
import type { CliDeps } from "../cli.ts";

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
 * Перенаправить `console.log` / `info` / `debug` в `console.error` (stderr). Нужно до любого
 * импорта ядра и сборки агента: одна строка не-JSON в stdout ломает JSON-RPC редактора.
 */
function redirectConsole(): void {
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

/**
 * `luna acp`: обслуживать ACP по stdio, пока редактор не закроет соединение. Выход 0; лишние
 * аргументы или stdout-терминал — 2; Ctrl+C — 130. Пустой stdin (редактор уже ушёл) сразу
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
  // первым делом, до ленивых импортов ниже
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
  const log = new core.EventLog(store.dbPath(env));
  // один gate процесса на все сессии: без бакета, общая пауза после 429 (как `luna serve`)
  const registry = new RuntimeRegistry(makeSessionBuild({ env, gate: new core.RateGate(null) }), {
    log,
    manager: new core.AgentManager(),
    env,
  });
  let interrupted = false;
  let onSigint: (() => void) | null = null;
  try {
    const stream = ndJsonStream(stdoutStream(), Bun.stdin.stream());
    const connection = createAcpApp({ log, registry, env }).connect(stream);
    onSigint = () => {
      interrupted = true;
      connection.close();
    };
    process.once("SIGINT", onSigint);
    await connection.closed;
  } finally {
    if (onSigint !== null) process.off("SIGINT", onSigint);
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
  return interrupted ? 130 : 0;
}
