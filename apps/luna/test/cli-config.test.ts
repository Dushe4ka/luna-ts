import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type AbsPath, ProjectIndex } from "@luna/core";
import {
  HiddenKeys,
  MAX_SECRET,
  readLine,
  readSecret,
  SecretInterrupted,
} from "../src/cli/secret.ts";
import { type CliDeps, main } from "../src/cli.ts";
import { loadConfig } from "../src/config/config.ts";
import { getApiKey } from "../src/config/credentials.ts";

let tmp: string;
let work: string;
let stdout: string[];
let stderr: string[];
let secrets: string[];
let asked: string[];
let deps: CliDeps;

const out = () => stdout.join("");
const err = () => stderr.join("");

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "кли-config-")));
  work = join(tmp, "work");
  mkdirSync(work);
  stdout = [];
  stderr = [];
  secrets = [];
  asked = [];
  deps = {
    env: {
      HOME: join(tmp, "home"),
      XDG_CONFIG_HOME: join(tmp, "cfg"),
      XDG_STATE_HOME: join(tmp, "state"),
      LUNA_DB: join(tmp, "cfg", "luna", "luna.db"),
    },
    out: (t) => stdout.push(t),
    err: (t) => stderr.push(t),
    cwd: work,
    isTty: false,
    readSecret: (prompt) => {
      asked.push(prompt);
      const next = secrets.shift();
      return next === undefined
        ? Promise.reject(new Error("no secret scripted"))
        : Promise.resolve(next);
    },
  };
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const run = (...argv: string[]) => main(argv, deps);
const reset = () => {
  stdout.length = 0;
  stderr.length = 0;
};

describe("luna config (PY test_cli)", () => {
  test("config path prints both files", async () => {
    expect(await run("config", "path")).toBe(0);
    expect(out()).toBe(
      `config:      ${join(tmp, "cfg", "luna", "config.toml")}\n` +
        `credentials: ${join(tmp, "cfg", "luna", "credentials.toml")}\n`,
    );
  });

  test("set-key reads the key hidden and show prints only its mask", async () => {
    secrets.push("dsk-abcd1234");
    expect(await run("config", "set-key", "deepseek")).toBe(0);
    expect(asked).toEqual(["deepseek API key: "]);
    expect(out()).toBe(
      `stored ****1234 for deepseek  ->  ${join(tmp, "cfg", "luna", "credentials.toml")}\n`,
    );
    reset();
    expect(await run("config", "show")).toBe(0);
    expect(out()).toContain("key.deepseek   ****1234\n");
    expect(out()).not.toContain("dsk-abcd1234");
  });

  test("set-key refuses a malformed key without echoing it", async () => {
    secrets.push("dsk-good", "sk bad");
    expect(await run("config", "set-key", "deepseek")).toBe(0);
    expect(await run("config", "set-key", "openai")).toBe(1);
    expect(err()).toContain("printable ASCII");
    expect(err()).not.toContain("sk bad");
    expect(getApiKey("deepseek", deps.env)).toBe("dsk-good");
  });

  test("set-key for an unknown provider exits 1 with the provider list", async () => {
    secrets.push("dsk-1234");
    expect(await run("config", "set-key", "nope")).toBe(1);
    expect(err()).toStartWith("luna: Unknown provider 'nope'. Choose one of: anthropic, ");
  });

  test("a key on the command line is refused, never echoed or stored", async () => {
    expect(await run("config", "set-key", "deepseek", "dsk-secret99")).toBe(2);
    expect(err()).toContain("usage: luna config set-key [-h] provider\n");
    expect(err()).toContain("never taken from the command line");
    expect(err()).not.toContain("dsk-secret99");
    expect(out()).toBe("");
    expect(asked).toEqual([]);
    expect(getApiKey("deepseek", deps.env)).toBeNull();
  });

  test("a key after -- is refused without echo too", async () => {
    expect(await run("config", "--", "set-key", "deepseek", "sk-SECRET-123")).toBe(2);
    expect(err()).toContain("never taken from the command line");
    expect(err()).not.toContain("sk-SECRET");
    expect(asked).toEqual([]);
  });

  test("a key in place of the provider is neither prompted with nor echoed", async () => {
    const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    expect(await run("config", "set-key", key)).toBe(1);
    expect(asked).toEqual([]);
    expect(err()).toStartWith(
      "luna: Unknown provider (the value looks like an API key and is not shown). " +
        "Choose one of: anthropic, ",
    );
    expect(err()).not.toContain("abcdefghij");
    stderr.length = 0;
    expect(await run("config", "set-key", "nope")).toBe(1);
    expect(asked).toEqual([]);
    expect(err()).toStartWith("luna: Unknown provider 'nope'. Choose one of: anthropic, ");
  });

  test("only a short provider-like name is echoed; any other value is hidden", async () => {
    const hidden = "luna: Unknown provider (the value looks like an API key and is not shown). ";
    for (const value of [
      "AIzaSyD-0123456789abcdefghijklmnopqrstu", // ключ Google: 39 символов
      `gsk_${"a1".repeat(26)}`, // ключ Groq
      "Nope", // заглавные — не имя провайдера
      "x".repeat(33),
      "a b",
    ]) {
      stderr.length = 0;
      expect(await run("config", "set-key", value)).toBe(1);
      expect(err()).toStartWith(hidden);
      expect(err()).not.toContain(value);
    }
    for (const value of ["my-proxy_2", "x".repeat(32)]) {
      stderr.length = 0;
      expect(await run("config", "set-key", value)).toBe(1);
      expect(err()).toStartWith(`luna: Unknown provider '${value}'. Choose one of: `);
    }
    expect(asked).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "a folder path that cannot be resolved exits 2 without a stack trace",
    async () => {
      symlinkSync(join(tmp, "b"), join(tmp, "a"));
      symlinkSync(join(tmp, "a"), join(tmp, "b"));
      deps.cwd = join(tmp, "a");
      expect(await run("config", "show")).toBe(2);
      expect(err()).toStartWith("luna: cannot check folder trust (");
    },
  );

  test("an interrupted key prompt exits 130 and stores nothing", async () => {
    deps.readSecret = () => Promise.reject(new SecretInterrupted("interrupted"));
    expect(await run("config", "set-key", "deepseek")).toBe(130);
    expect(getApiKey("deepseek", deps.env)).toBeNull();
  });

  test("set writes the user config", async () => {
    expect(await run("config", "set", "model.provider", "openai")).toBe(0);
    expect(out()).toBe(
      `set model.provider = openai  ->  ${join(tmp, "cfg", "luna", "config.toml")}\n`,
    );
    expect(loadConfig({ env: deps.env, cwd: work }).provider).toBe("openai");
  });

  test("set rejects an unknown key with exit 2", async () => {
    expect(await run("config", "set", "bogus.key", "x")).toBe(2);
    expect(err()).toStartWith("luna: Unknown setting 'bogus.key'. Valid keys: model.provider, ");
  });

  test("set rejects a bad value with exit 2", async () => {
    expect(await run("config", "set", "agent.yolo", "maybe")).toBe(2);
    expect(err()).toBe("luna: Expected a boolean (true/false), got 'maybe'.\n");
  });

  test("show prints the effective settings like Python", async () => {
    expect(await run("config", "show")).toBe(0);
    expect(out()).toBe(
      "provider    anthropic\nmodel       (provider default)\nworkdir     .\n" +
        "yolo        False\nsplash      True\n",
    );
  });

  test("unset-key removes a stored key and says when there is none", async () => {
    expect(await run("config", "unset-key", "deepseek")).toBe(0);
    expect(out()).toBe("no stored key for deepseek\n");
    secrets.push("dsk-1234");
    await run("config", "set-key", "deepseek");
    reset();
    expect(await run("config", "unset-key", "deepseek")).toBe(0);
    expect(out()).toBe("removed key for deepseek\n");
    expect(getApiKey("deepseek", deps.env)).toBeNull();
  });

  test("unset-key never echoes a key-like argument", async () => {
    expect(await run("config", "unset-key", "sk-SECRET-123")).toBe(0);
    expect(out()).toBe("no stored key for (the value looks like an API key and is not shown)\n");
    expect(out() + err()).not.toContain("SECRET");
  });

  test("usage errors carry Python's argparse text and exit 2", async () => {
    const cases: Array<[string[], string]> = [
      [
        ["config"],
        "usage: luna config [-h] {path,show,set,set-key,unset-key} ...\n" +
          "luna config: error: the following arguments are required: cmd\n",
      ],
      [
        ["config", "bogus"],
        "usage: luna config [-h] {path,show,set,set-key,unset-key} ...\n" +
          "luna config: error: argument cmd: invalid choice: 'bogus' (choose from 'path', " +
          "'show', 'set', 'set-key', 'unset-key')\n",
      ],
      [
        ["config", "set", "x"],
        "usage: luna config set [-h] key value\n" +
          "luna config set: error: the following arguments are required: value\n",
      ],
      [
        ["config", "unset-key"],
        "usage: luna config unset-key [-h] provider\n" +
          "luna config unset-key: error: the following arguments are required: provider\n",
      ],
      [
        ["config", "path", "extra"],
        "usage: luna config [-h] {path,show,set,set-key,unset-key} ...\n" +
          "luna config: error: unrecognized arguments: extra\n",
      ],
    ];
    for (const [argv, text] of cases) {
      reset();
      expect(await main(argv, deps)).toBe(2);
      expect(err()).toBe(text);
    }
  });

  test("-h prints the usage and exits 0", async () => {
    expect(await run("config", "-h")).toBe(0);
    expect(out()).toContain("usage: luna config [-h]");
  });
});

describe("luna config and folder trust", () => {
  beforeEach(() => {
    writeFileSync(join(work, ".luna.toml"), '[model]\nprovider = "openai"\n');
  });

  test("an untrusted folder's .luna.toml is not read", async () => {
    expect(await run("config", "show")).toBe(0);
    expect(out()).toContain("provider    anthropic\n");
  });

  test("a trusted folder's .luna.toml is read", async () => {
    const index = new ProjectIndex(deps.env.LUNA_DB as string);
    index.trust(work as AbsPath);
    index.close();
    expect(await run("config", "show")).toBe(0);
    expect(out()).toContain("provider    openai\n");
  });
});

describe("secret input", () => {
  test("readLine returns the first line without CR/LF", async () => {
    const stream = new PassThrough();
    const line = readLine(stream);
    stream.write("dsk-pipe1234\r\nsecond line\n");
    expect(await line).toBe("dsk-pipe1234");
  });

  test("readLine at EOF without data is empty, like getpass", async () => {
    const stream = new PassThrough();
    const line = readLine(stream);
    stream.end();
    expect(await line).toBe("");
  });

  test("readLine is bounded", async () => {
    const stream = new PassThrough();
    const line = readLine(stream);
    stream.write("x".repeat(MAX_SECRET + 10));
    await expect(line).rejects.toThrow("API key is too long.");
  });

  test("readSecret without a TTY writes the prompt to stderr and reads stdin", async () => {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    const written: string[] = [];
    const got = readSecret("p: ", { stdin, stderr: { write: (t: string) => written.push(t) } });
    (stdin as unknown as PassThrough).write("k-1\n");
    expect(await got).toBe("k-1");
    expect(written).toEqual(["p: "]);
  });

  test("hidden keys: enter, backspace, interrupts and escape sequences", () => {
    const feed = (...chunks: string[]) => {
      const keys = new HiddenKeys();
      let last = null as ReturnType<HiddenKeys["feed"]>;
      for (const c of chunks) last = keys.feed(c);
      return last;
    };
    expect(feed("abc\x7fd\r")).toEqual({ done: "abd" });
    // стрелки, F5, Alt+x, SS3 F1 — целиком, в том числе разрезанные между порциями
    expect(feed("k\x1b[D\x1b[15~\x1bx\x1bOPey\r")).toEqual({ done: "key" });
    expect(feed("k\x1b[", "1;5", "Cey\n")).toEqual({ done: "key" });
    expect(feed("\x03")).toEqual({ interrupted: true });
    expect(feed("\x04")).toEqual({ interrupted: true });
    expect(feed("a\x04\r")).toEqual({ done: "a" });
    expect(feed("x".repeat(MAX_SECRET + 1))).toEqual({ tooLong: true });
    expect(feed("partial")).toBeNull();
  });

  /** Поддельный терминал: `isTTY`, учёт сырого режима. */
  function fakeTty(opts: { rawFails?: boolean } = {}) {
    const stream = new PassThrough() as PassThrough & { isTTY: boolean; raw: boolean[] };
    stream.isTTY = true;
    stream.raw = [];
    (stream as unknown as { setRawMode(on: boolean): void }).setRawMode = (on: boolean) => {
      if (opts.rawFails && on) throw new Error("not a tty");
      stream.raw.push(on);
    };
    return stream;
  }
  const silent = { write: () => true };

  test("hidden read restores the terminal on enter", async () => {
    const tty = fakeTty();
    const got = readSecret("p: ", { stdin: tty as unknown as NodeJS.ReadStream, stderr: silent });
    tty.write("sk-1\r");
    expect(await got).toBe("sk-1");
    expect(tty.raw).toEqual([true, false]);
  });

  test("hidden read: end of the stream interrupts and restores the terminal", async () => {
    const tty = fakeTty();
    const got = readSecret("p: ", { stdin: tty as unknown as NodeJS.ReadStream, stderr: silent });
    tty.write("sk-");
    tty.end();
    await expect(got).rejects.toBeInstanceOf(SecretInterrupted);
    expect(tty.raw).toEqual([true, false]);
  });

  test("hidden read: a stream error rejects and restores the terminal", async () => {
    const tty = fakeTty();
    const got = readSecret("p: ", { stdin: tty as unknown as NodeJS.ReadStream, stderr: silent });
    tty.destroy(new Error("boom"));
    await expect(got).rejects.toThrow("boom");
    expect(tty.raw).toEqual([true, false]);
  });

  test("hidden read refuses when raw mode cannot be enabled", async () => {
    const tty = fakeTty({ rawFails: true });
    const got = readSecret("p: ", { stdin: tty as unknown as NodeJS.ReadStream, stderr: silent });
    await expect(got).rejects.toThrow("cannot read the API key without echo: not a tty");
  });

  test("set-key reads a piped key from stdin in a real process", async () => {
    const env = {
      ...process.env,
      ...deps.env,
      APPDATA: join(tmp, "appdata"),
      DEEPSEEK_API_KEY: "",
    } as Record<string, string>;
    const cli = join(import.meta.dir, "..", "src", "cli.ts");
    const proc = Bun.spawn([process.execPath, cli, "config", "set-key", "deepseek"], {
      cwd: work,
      env,
      stdin: new Blob(["dsk-piped5678\n"]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdoutText, stderrText] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(stderrText).toBe("deepseek API key: ");
    expect(code).toBe(0);
    expect(stdoutText).toContain("stored ****5678 for deepseek");
    expect(stdoutText).not.toContain("dsk-piped5678");
    const file = readFileSync(join(tmp, "cfg", "luna", "credentials.toml"), "utf8");
    expect(file).toContain('api_key = "dsk-piped5678"');
  });
});
