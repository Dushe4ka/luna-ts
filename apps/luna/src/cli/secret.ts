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

/** Ввод в сыром режиме без эха: Enter — готово, Backspace — стереть, Ctrl+C/Ctrl+D — отмена. */
function readHidden(io: SecretIO): Promise<string> {
  const { stdin } = io;
  return new Promise((done, fail) => {
    let buf = "";
    const finish = (settle: () => void) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      settle();
    };
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\r" || ch === "\n") {
          io.stderr.write("\n");
          finish(() => done(buf));
          return;
        }
        if (ch === "\u0003" || (ch === "\u0004" && buf === "")) {
          finish(() => fail(new SecretInterrupted("input interrupted")));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          buf = [...buf].slice(0, -1).join("");
        } else if (ch >= " ") {
          buf += ch;
          if (buf.length > MAX_SECRET) {
            finish(() => fail(tooLong()));
            return;
          }
        }
      }
    };
    stdin.setRawMode(true);
    stdin.on("data", onData);
    stdin.resume();
  });
}
