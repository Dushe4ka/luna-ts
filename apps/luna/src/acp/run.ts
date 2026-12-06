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

/** Перехват сигналов отмены на время `luna acp`. */
export interface SignalTrap {
  /** Первый пойманный сигнал или `null`. */
  readonly caught: CancelSignal | null;
  /** Снять обработчики. */
  remove(): void;
}

/**
 * Поставить обработчики {@link CANCEL_SIGNALS}: первый сигнал запоминается и вызывает
 * `onFirst` (штатная остановка), второй — `exit(128 + n)` сразу: остановка могла зависнуть
 * (например, `registry.aclose()`), а обработчик `exit` пула всё равно убьёт языковые серверы.
 */
export function trapSignals(
  onFirst: (signal: CancelSignal) => void,
  exit: (code: number) => void = (code) => process.exit(code),
): SignalTrap {
  let caught: CancelSignal | null = null;
  const handlers = CANCEL_SIGNALS.map((signal) => {
    const handler = () => {
      if (caught !== null) {
        exit(SIGNAL_EXIT[signal]);
        return;
      }
      caught = signal;
      onFirst(signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  return {
    get caught() {
      return caught;
    },
    remove() {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    },
  };
}

/** Точки подмены для тестов `runAcp`. */
export interface AcpRunHooks {
  /** Выход по второму сигналу; по умолчанию `process.exit`. */
  exit?: (code: number) => void;
  /** Вызывается, когда обработчики сигналов уже стоят, а соединения ещё нет. */
  beforeConnect?: () => void;
}

/**
 * `luna acp`: обслуживать ACP по stdio, пока редактор не закроет соединение. Выход 0; лишние
 * аргументы или stdout-терминал — 2; база или реестр не открылись — 1; SIGINT / SIGTERM /
 * SIGHUP — 130 / 143 / 129 (соединение закрывается, `finally` закрывает реестр и языковые
 * серверы — без этого SIGTERM оставил бы их сиротами). Обработчики сигналов ставятся до
 * соединения и снимаются только после очистки: сигнал до соединения просто завершает запуск
 * с нужным кодом, второй сигнал во время зависшей очистки выходит сразу. Пустой stdin
 * (редактор уже ушёл) сразу закрывает соединение — это заменяет Python-проверку
 * `_stdin_is_readable_stream`.
 */
export async function runAcp(
  argv: string[],
  deps: CliDeps,
  stdout: MaybeTty = process.stdout,
  hooks: AcpRunHooks = {},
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
  let connection: { close(): void; closed: Promise<unknown> } | null = null;
  const trap = trapSignals(() => connection?.close(), hooks.exit);
  try {
    try {
      hooks.beforeConnect?.();
      // сигнал до соединения: соединяться незачем, сразу очистка и код сигнала
      if (trap.caught === null) {
        const stream = ndJsonStream(stdoutStream(), Bun.stdin.stream());
        connection = createAcpApp({ log, registry, env }).connect(stream);
        await connection.closed;
      }
    } finally {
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
  } finally {
    // снимаются только после очистки: второй сигнал во время зависшей очистки — выход сразу
    trap.remove();
  }
  const caught = trap.caught;
  return caught === null ? 0 : SIGNAL_EXIT[caught];
}
