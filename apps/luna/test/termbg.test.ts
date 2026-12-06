import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  detectDark,
  parseColorfgbg,
  parseOsc11,
  queryOsc11,
  resetTermbgCache,
  type TtyIo,
} from "../src/ui/termbg.ts";

const bytes = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** Поддельный терминал: `reads` — ответы `read` по очереди (функция — бросить/вычислить). */
function fakeTty(reads: (string | null | (() => Uint8Array | null))[], tty = true) {
  const log = {
    raw: [] as boolean[],
    written: [] as string[],
    flushed: 0,
    unread: [] as string[],
    timeouts: [] as number[],
  };
  const io: TtyIo = {
    isTty: () => tty,
    setRaw: (on) => {
      log.raw.push(on);
    },
    write: (data) => {
      log.written.push(data);
    },
    read: async (timeoutMs) => {
      log.timeouts.push(timeoutMs);
      const next = reads.shift();
      if (next === undefined || next === null) return null;
      return typeof next === "function" ? next() : bytes(next);
    },
    flushInput: () => {
      log.flushed += 1;
    },
    unread: (data) => {
      log.unread.push(String.fromCharCode(...data));
    },
  };
  return { io, log };
}

afterEach(() => resetTermbgCache());

describe("parseOsc11", () => {
  test("dark and light", () => {
    expect(parseOsc11("\x1b]11;rgb:0e0e/1111/1717\x07")).toBe(true);
    expect(parseOsc11("\x1b]11;rgb:f8f8/f7f7/f3f3\x1b\\")).toBe(false);
    expect(parseOsc11("\x1b]11;rgb:ff/ff/ff\x07\x1b[?62;22c")).toBe(false);
  });

  test("garbage", () => {
    expect(parseOsc11("")).toBeNull();
    expect(parseOsc11("\x1b[?62c")).toBeNull();
  });
});

describe("parseColorfgbg", () => {
  test("last field is the background", () => {
    expect(parseColorfgbg("15;0")).toBe(true);
    expect(parseColorfgbg("0;15")).toBe(false);
    expect(parseColorfgbg("0;default;7")).toBe(false);
    expect(parseColorfgbg("7;8")).toBe(true);
    expect(parseColorfgbg("0;9")).toBeNull();
    expect(parseColorfgbg(undefined)).toBeNull();
    expect(parseColorfgbg("")).toBeNull();
    expect(parseColorfgbg("x")).toBeNull();
  });
});

describe("detectDark", () => {
  test("prefers OSC 11", async () => {
    const reply = "\x1b]11;rgb:ffff/ffff/ffff\x07";
    expect(await detectDark({ env: { COLORFGBG: "15;0" }, query: async () => reply })).toBe(false);
  });

  test("falls back to COLORFGBG, then dark", async () => {
    expect(await detectDark({ env: { COLORFGBG: "0;15" }, query: async () => null })).toBe(false);
    resetTermbgCache();
    expect(await detectDark({ env: {}, query: async () => null })).toBe(true);
  });

  test("unparsable reply falls back to COLORFGBG", async () => {
    expect(await detectDark({ env: { COLORFGBG: "0;7" }, query: async () => "\x1b[?62c" })).toBe(
      false,
    );
  });

  test("result is cached per process", async () => {
    let calls = 0;
    const query = async () => {
      calls += 1;
      return "\x1b]11;rgb:ffff/ffff/ffff\x07";
    };
    expect(await detectDark({ env: {}, query })).toBe(false);
    expect(await detectDark({ env: {}, query: async () => null })).toBe(false);
    expect(calls).toBe(1);
  });
});

test("concurrent calls share one query", async () => {
  let calls = 0;
  const query = async () => {
    calls += 1;
    await Bun.sleep(5);
    return "\x1b]11;rgb:0/0/0\x07";
  };
  const results = await Promise.all([
    detectDark({ env: {}, query }),
    detectDark({ env: {}, query }),
  ]);
  expect(results).toEqual([true, true]);
  expect(calls).toBe(1);
});

test("a failing query falls back to COLORFGBG", async () => {
  const query = async (): Promise<string | null> => {
    throw new Error("tty gone");
  };
  expect(await detectDark({ env: { COLORFGBG: "0;15" }, query })).toBe(false);
});

describe("queryOsc11", () => {
  test("no TTY gives null without touching the terminal", async () => {
    const { io, log } = fakeTty([], false);
    expect(await queryOsc11({ io })).toBeNull();
    expect(log.raw).toEqual([]);
    expect(log.written).toEqual([]);
  });

  test("reads until DA1 and keeps typeahead", async () => {
    const { io, log } = fakeTty(["\x1b]11;rgb:0/0/0\x07", "\x1b[?62;22c"]);
    const reply = await queryOsc11({ io });
    expect(reply).not.toBeNull();
    expect(reply).toContain("rgb:0/0/0");
    expect(reply).toContain("[?62;22c");
    expect(log.written).toEqual(["\x1b]11;?\x07\x1b[c"]);
    expect(log.raw).toEqual([true, false]);
    expect(log.flushed).toBe(0);
    expect(log.unread).toEqual([]);
  });

  test("bytes after DA1 go back to the input", async () => {
    const { io, log } = fakeTty(["\x1b]11;rgb:0/0/0\x07\x1b[?62;cls\r"]);
    expect(await queryOsc11({ io })).toBe("\x1b]11;rgb:0/0/0\x07\x1b[?62;c");
    expect(log.unread).toEqual(["ls\r"]);
    expect(log.flushed).toBe(0);
  });

  test("timeout flushes a late reply and restores the terminal", async () => {
    const { io, log } = fakeTty(["\x1b]11;rgb:0/0/0\x07", null]);
    expect(await queryOsc11({ io })).toBeNull();
    expect(log.flushed).toBe(1);
    expect(log.raw).toEqual([true, false]);
  });

  test("EOF restores the terminal", async () => {
    const { io, log } = fakeTty([() => new Uint8Array()]);
    expect(await queryOsc11({ io })).toBeNull();
    expect(log.raw).toEqual([true, false]);
    expect(log.flushed).toBe(1);
  });

  test("read error restores the terminal", async () => {
    const { io, log } = fakeTty([
      () => {
        throw new Error("gone");
      },
    ]);
    expect(await queryOsc11({ io })).toBeNull();
    expect(log.raw).toEqual([true, false]);
    expect(log.flushed).toBe(1);
  });

  test("write error restores the terminal", async () => {
    const { io, log } = fakeTty([]);
    io.write = () => {
      throw new Error("EPIPE");
    };
    expect(await queryOsc11({ io })).toBeNull();
    expect(log.raw).toEqual([true, false]);
  });

  test("passes the remaining time to read; default waits at least 1 s", async () => {
    const { io, log } = fakeTty([null]);
    await queryOsc11({ io });
    expect(log.timeouts[0]).toBeGreaterThan(900);
    expect(log.timeouts[0]).toBeLessThanOrEqual(1000);
    const short = fakeTty([null]);
    await queryOsc11({ io: short.io, timeoutMs: 10 });
    expect(short.log.timeouts[0]).toBeLessThanOrEqual(10);
  });
});

const PROBE = join(import.meta.dir, "fixtures", "termbg-probe.ts");

/**
 * Запустить пробу под pty (`Bun.Terminal`): `answer` — что «терминал» пишет в ввод,
 * увидев запрос. Возвращает код выхода (или `null`, если процесс не вышел за `ms`) и вывод.
 */
async function runProbe(answer: string | null, ms = 5000) {
  let out = "";
  let answered = false;
  const terminal = new Bun.Terminal({
    data(term, data) {
      out += Buffer.from(data).toString("latin1");
      if (!answered && out.includes("\x1b]11;?")) {
        answered = true;
        if (answer !== null) term.write(answer);
      }
    },
  });
  const proc = Bun.spawn([process.execPath, "--no-env-file", PROBE, "300"], { terminal });
  try {
    const code = await Promise.race([proc.exited, Bun.sleep(ms).then(() => null)]);
    const line = out.split(/\r?\n/).find((l) => l.startsWith("RESULT "));
    return { code, result: line ? JSON.parse(line.slice("RESULT ".length)) : null };
  } finally {
    proc.kill(9);
    terminal.close();
  }
}

describe.skipIf(process.platform === "win32")("queryOsc11 over a real pty", () => {
  test("a timed-out query after a stray chunk lets the process exit", async () => {
    const { code, result } = await runProbe("x");
    expect(code).toBe(0);
    expect(result).toEqual({ reply: null, flowing: false });
  }, 15000);

  test("a silent terminal: timeout, then a clean exit", async () => {
    const { code, result } = await runProbe(null);
    expect(code).toBe(0);
    expect(result).toEqual({ reply: null, flowing: false });
  }, 15000);

  test("a full reply is returned and the process exits", async () => {
    const { code, result } = await runProbe("\x1b]11;rgb:ffff/ffff/ffff\x07\x1b[?62;22c");
    expect(code).toBe(0);
    expect(result?.reply).toBe("\x1b]11;rgb:ffff/ffff/ffff\x07\x1b[?62;22c");
  }, 15000);
});
