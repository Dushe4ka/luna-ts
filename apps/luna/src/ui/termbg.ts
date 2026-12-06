/**
 * Определение тёмного фона терминала: OSC 11, затем `COLORFGBG`, затем «тёмный»
 * (перенос `PY/luna/ui/termbg.py`).
 */

type Env = Record<string, string | undefined>;

const OSC11_RE = /rgb:([0-9a-fA-F]+)\/([0-9a-fA-F]+)\/([0-9a-fA-F]+)/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ответ DA1 начинается с ESC
const DA1_RE = /\x1b\[\?[\d;]*c/;
const DARK_INDEXES = new Set([0, 1, 2, 3, 4, 5, 6, 8]);
const LIGHT_INDEXES = new Set([7, 15]);
const QUERY = "\x1b]11;?\x07\x1b[c";
/** Окно, в течение которого адаптер отбрасывает ввод при сбросе. */
const FLUSH_WINDOW_MS = 30;

/** Тёмный фон — `true`, светлый — `false`, не разобрать — `null`. */
export function parseOsc11(reply: string): boolean | null {
  const match = OSC11_RE.exec(reply);
  if (match === null) return null;
  const [r, g, b] = match.slice(1, 4).map((h) => Number.parseInt(h, 16) / (16 ** h.length - 1)) as [
    number,
    number,
    number,
  ];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5;
}

/** Разбор `COLORFGBG` (`fg;bg`): фон — последнее поле. */
export function parseColorfgbg(value: string | undefined): boolean | null {
  if (!value) return null;
  const last = value.split(";").at(-1) ?? "";
  // Как Python `int()`: пробелы по краям, знак, цифры с `_` между ними.
  if (!/^\s*[+-]?\d+(_\d+)*\s*$/.test(last)) return null;
  const index = Number.parseInt(last.trim().replaceAll("_", ""), 10);
  if (DARK_INDEXES.has(index)) return true;
  if (LIGHT_INDEXES.has(index)) return false;
  return null;
}

/**
 * Доступ к терминалу текущего процесса — точка подмены для тестов.
 * `read` возвращает очередной кусок ввода, `null` по таймауту, пустой массив по EOF.
 */
export interface TtyIo {
  isTty(): boolean;
  /** `true` — включить raw-режим; `false` — вернуть режим, который был до включения. */
  setRaw(on: boolean): void;
  write(bytes: string): void;
  read(timeoutMs: number): Promise<Uint8Array | null>;
  /** Сбросить непрочитанный ввод (поздний ответ терминала не должен попасть в ввод). */
  flushInput(): void | Promise<void>;
  /** Вернуть в ввод байты, прочитанные после ответа (набор пользователя наперёд). */
  unread?(bytes: Uint8Array): void;
}

/** Тонкий адаптер над `process.stdin`/`process.stdout`. */
function processTty(): TtyIo {
  const stdin = process.stdin;
  let wasRaw = false;
  let wasFlowing: boolean | null = null;
  return {
    isTty: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    setRaw(on) {
      if (on) {
        wasRaw = stdin.isRaw;
        wasFlowing = stdin.readableFlowing;
        stdin.setRawMode(true);
      } else {
        stdin.setRawMode(wasRaw);
        // Поток остаётся в том режиме, в каком был до запроса. Вернуть `null` API не даёт,
        // но `pause()` после нашего `resume()` даёт тот же эффект: поток не читает и не
        // держит процесс живым.
        if (wasFlowing === true) stdin.resume();
        else stdin.pause();
      }
    },
    write: (data) => {
      process.stdout.write(data);
    },
    read: (timeoutMs) =>
      new Promise((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
          stdin.off("data", onData);
          stdin.off("end", onEnd);
          stdin.off("error", onError);
          stdin.pause();
        };
        const onData = (chunk: Buffer | string) => {
          finish();
          resolve(typeof chunk === "string" ? Buffer.from(chunk, "latin1") : new Uint8Array(chunk));
        };
        const onEnd = () => {
          finish();
          resolve(new Uint8Array());
        };
        const onError = (err: Error) => {
          finish();
          reject(err);
        };
        const timer = setTimeout(() => {
          finish();
          resolve(null);
        }, timeoutMs);
        stdin.on("data", onData);
        stdin.on("end", onEnd);
        stdin.on("error", onError);
        stdin.resume();
      }),
    flushInput: () =>
      // Аналога `tcflush` в Node нет: короткое окно, в котором всё пришедшее отбрасывается.
      // Не `stdin.read()`: в Bun 1.4.2 он после цикла resume/pause оставляет ожидающее
      // чтение, и процесс не завершается.
      new Promise<void>((resolve) => {
        const discard = () => {};
        stdin.on("data", discard);
        stdin.resume();
        setTimeout(() => {
          stdin.off("data", discard);
          stdin.pause();
          resolve();
        }, FLUSH_WINDOW_MS);
      }),
    unread: (bytes) => {
      stdin.unshift(Buffer.from(bytes));
    },
  };
}

const latin1 = (bytes: Uint8Array) => {
  let out = "";
  for (const b of bytes) out += String.fromCharCode(b);
  return out;
};

/**
 * Спросить у терминала цвет фона; `null`, если это невозможно.
 *
 * Сразу за OSC 11 отправляется запрос DA1 — он служит сторожем: на него отвечает почти
 * любой терминал, поэтому локально ожидание занимает один круг, а щедрый таймаут важен
 * только на медленном канале (SSH). Без ответа сторожа ввод сбрасывается, чтобы поздний
 * ответ не попал в последующий ввод. Raw-режим всегда снимается в `finally`.
 * На Windows (без `io`) возвращает `null`, как Python без `termios`.
 */
export async function queryOsc11(
  opts: { timeoutMs?: number; io?: TtyIo } = {},
): Promise<string | null> {
  const timeoutMs = opts.timeoutMs ?? 1000;
  let io = opts.io;
  if (io === undefined) {
    if (process.platform === "win32") return null;
    io = processTty();
  }
  try {
    if (!io.isTty()) return null;
  } catch {
    return null;
  }
  let buf = "";
  let complete = false;
  try {
    io.setRaw(true);
    io.write(QUERY);
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const match = DA1_RE.exec(buf);
      if (match) {
        complete = true;
        const end = match.index + match[0].length;
        if (end < buf.length) {
          io.unread?.(Uint8Array.from(buf.slice(end), (ch) => ch.charCodeAt(0)));
          buf = buf.slice(0, end);
        }
        break;
      }
      const left = deadline - performance.now();
      if (left <= 0) break;
      const chunk = await io.read(left);
      if (chunk === null || chunk.length === 0) break;
      buf += latin1(chunk);
    }
  } catch {
    return null;
  } finally {
    if (!complete) {
      try {
        await io.flushInput();
      } catch {
        // терминал уже недоступен
      }
    }
    try {
      io.setRaw(false);
    } catch {
      // терминал уже недоступен
    }
  }
  return complete ? buf : null;
}

let cached: Promise<boolean> | null = null;

/**
 * Тёмный ли фон: OSC 11, затем `COLORFGBG`, затем «тёмный». Кэшируется на процесс сам
 * промис, поэтому одновременные вызовы отправляют в терминал один запрос.
 * `query` по умолчанию — {@link queryOsc11}; его ошибка считается отсутствием ответа.
 */
export function detectDark(
  opts: { env?: Env; query?: () => Promise<string | null> } = {},
): Promise<boolean> {
  cached ??= detect(opts.env ?? process.env, opts.query ?? (() => queryOsc11()));
  return cached;
}

async function detect(env: Env, query: () => Promise<string | null>): Promise<boolean> {
  let result: boolean | null = null;
  const reply = await query().catch(() => null);
  if (reply) result = parseOsc11(reply);
  if (result === null) result = parseColorfgbg(env.COLORFGBG);
  return result ?? true;
}

/** Забыть закэшированный результат (для тестов). */
export function resetTermbgCache(): void {
  cached = null;
}
