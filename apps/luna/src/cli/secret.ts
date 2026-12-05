/**
 * Скрытый ввод секрета (Python `getpass.getpass`): в терминале — без эха, вопрос в stderr;
 * без терминала — одна строка из stdin. Ctrl+C и Ctrl+D на пустом вводе — `SecretInterrupted`
 * (выход 130, как `KeyboardInterrupt`/`EOFError` у Python). Чтение ограничено `MAX_SECRET`.
 */
import { LunaConfigError } from "../config/credentials.ts";

/** API-ключи намного короче; больше — не ключ (чтение stdin не бесконечно). */
export const MAX_SECRET = 4096;

/** Ввод прерван (Ctrl+C / EOF в терминале). */
export class SecretInterrupted extends Error {
  override name = "SecretInterrupted";
}

export interface SecretIO {
  stdin: NodeJS.ReadStream;
  stderr: { write(text: string): unknown };
}

const tooLong = () => new LunaConfigError("API key is too long.");

/** Прочитать секрет: скрыто из терминала или первую строку stdin. */
export function readSecret(
  prompt: string,
  io: SecretIO = { stdin: process.stdin, stderr: process.stderr },
): Promise<string> {
  io.stderr.write(prompt);
  return io.stdin.isTTY ? readHidden(io) : readLine(io.stdin);
}

/** Первая строка потока (без `\r\n`); EOF без данных — пустая строка, как у `getpass`. */
export function readLine(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((done, fail) => {
    let buf = "";
    const finish = (settle: () => void) => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.pause();
      settle();
    };
    const onData = (chunk: Buffer | string) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        finish(() => (line.length > MAX_SECRET ? fail(tooLong()) : done(line)));
      } else if (buf.length > MAX_SECRET) {
        finish(() => fail(tooLong()));
      }
    };
    const onEnd = () => finish(() => done(buf.replace(/\r$/, "")));
    const onError = (err: Error) => finish(() => fail(err));
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.resume();
  });
}

/** Итог очередной порции нажатий: ввод закончен, прерван или ещё идёт (`null`). */
export type KeyOutcome = { done: string } | { interrupted: true } | { tooLong: true } | null;

/**
 * Разбор нажатий сырого терминала. Enter — готово, Backspace — стереть символ, Ctrl+C и
 * Ctrl+D на пустом вводе — отмена. Escape-последовательности (стрелки, F-клавиши:
 * `ESC [ … финальный байт`, `ESC O x`, `ESC x`) отбрасываются целиком, в том числе
 * разрезанные между порциями, и другие управляющие символы — тоже.
 */
export class HiddenKeys {
  private buf = "";
  /** Состояние escape: нет, после ESC, внутри CSI (`ESC [`), после `ESC O`. */
  private esc: "none" | "start" | "csi" | "ss3" = "none";

  feed(text: string): KeyOutcome {
    for (const ch of text) {
      if (this.esc !== "none") {
        this.skipEscape(ch);
        continue;
      }
      if (ch === "\r" || ch === "\n") return { done: this.buf };
      if (ch === "\u0003" || (ch === "\u0004" && this.buf === "")) return { interrupted: true };
      if (ch === "\u001b") {
        this.esc = "start";
      } else if (ch === "\u007f" || ch === "\b") {
        this.buf = [...this.buf].slice(0, -1).join("");
      } else if (ch >= " ") {
        this.buf += ch;
        if (this.buf.length > MAX_SECRET) return { tooLong: true };
      }
    }
    return null;
  }

  private skipEscape(ch: string): void {
    const code = ch.codePointAt(0) ?? 0;
    if (this.esc === "start") {
      if (ch === "[") this.esc = "csi";
      else if (ch === "O") this.esc = "ss3";
      else this.esc = "none"; // ESC + один символ (Alt+клавиша)
    } else if (this.esc === "csi") {
      // параметры и промежуточные байты 0x20–0x3F; финальный 0x40–0x7E закрывает
      if (code >= 0x40 && code <= 0x7e) this.esc = "none";
    } else {
      this.esc = "none"; // `ESC O x`: один символ после O
    }
  }
}

/**
 * Ввод в сыром режиме без эха (`HiddenKeys`). Сырой режим снимается при любом исходе: конце,
 * отмене, ошибке или закрытии потока; не включился — ошибка, а не ввод с эхом.
 */
function readHidden(io: SecretIO): Promise<string> {
  const { stdin } = io;
  return new Promise((done, fail) => {
    const keys = new HiddenKeys();
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      try {
        stdin.setRawMode(false);
      } catch {
        // поток уже закрыт: терминал вернул себе режим сам
      }
      stdin.pause();
      settle();
    };
    const onData = (chunk: Buffer | string) => {
      const outcome = keys.feed(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      if (outcome === null) return;
      if ("done" in outcome) {
        io.stderr.write("\n");
        finish(() => done(outcome.done));
      } else if ("interrupted" in outcome) {
        finish(() => fail(new SecretInterrupted("input interrupted")));
      } else {
        finish(() => fail(tooLong()));
      }
    };
    // EOF терминала — как Ctrl+D (Python `EOFError`)
    const onEnd = () => finish(() => fail(new SecretInterrupted("end of input")));
    const onError = (err: Error) => finish(() => fail(err));
    try {
      stdin.setRawMode(true);
    } catch (err) {
      settled = true;
      const why = err instanceof Error ? err.message : String(err);
      fail(new LunaConfigError(`cannot read the API key without echo: ${why}`));
      return;
    }
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
    stdin.resume();
  });
}
