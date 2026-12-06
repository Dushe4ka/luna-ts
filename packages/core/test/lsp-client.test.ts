import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  LspClient,
  type LspClientOptions,
  type LspDocument,
  LspTimeout,
  LunaError,
  PipedMessageReader,
  PipedMessageWriter,
  toAbsPath,
} from "@luna/core";

const root = toAbsPath(realpathSync.native(mkdtempSync(join(tmpdir(), "lsp-client-"))));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const FIXTURE = join(import.meta.dir, "fixtures", "fake-lsp.ts");
let logSeq = 0;
let logPath = "";
const clients: LspClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

function file(name: string): AbsPath {
  return toAbsPath(join(root, name));
}

async function start(
  mode: string,
  extra: Partial<Pick<LspClientOptions, "initTimeoutMs" | "requestTimeoutMs">> = {},
): Promise<LspClient> {
  logPath = join(root, `log-${++logSeq}.jsonl`);
  const c = await LspClient.start({
    argv: [process.execPath, FIXTURE],
    root,
    env: { ...process.env, FAKE_LSP_MODE: mode, FAKE_LSP_LOG: logPath },
    ...extra,
  });
  clients.push(c);
  return c;
}

type Logged = { method?: string; id?: unknown; result?: unknown; params?: unknown };

function readLog(): Logged[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Logged);
}

async function waitFor<T>(probe: () => T | undefined, ms = 3000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("waitFor timed out");
    await Bun.sleep(20);
  }
}

const FOO: LspDocument = {
  path: toAbsPath(join(root, "a.ts")),
  text: "function foo() {\n}\nfoo();\n",
  languageId: "typescript",
};

describe("LspClient", () => {
  test("definition находит функцию и закрывает документ", async () => {
    const c = await start("ok");
    expect(await c.definition(FOO, 2, 0)).toEqual([{ path: file("a.ts"), line: 0, character: 0 }]);
    // уведомления без ответа: ждём, пока фикстура запишет `didClose`
    await waitFor(() => readLog().find((m) => m.method === "textDocument/didClose"));
    const methods = readLog().map((m) => m.method);
    expect(methods).toContain("textDocument/didOpen");
    expect(methods.lastIndexOf("textDocument/didClose")).toBeGreaterThan(
      methods.indexOf("textDocument/definition"),
    );
  });

  test("initialize: processId, rootUri, workspaceFolders, capabilities", async () => {
    await start("ok");
    await waitFor(() => readLog().find((m) => m.method === "initialized"));
    const init = readLog().find((m) => m.method === "initialize");
    const params = init?.params as Record<string, unknown>;
    expect(params.processId).toBe(process.pid);
    expect(params.rootUri).toBe(Bun.pathToFileURL(root).href);
    expect(params.workspaceFolders).toEqual([
      { uri: Bun.pathToFileURL(root).href, name: root.split(/[\\/]/).at(-1) },
    ]);
    expect(params.capabilities).toMatchObject({
      general: { positionEncodings: ["utf-16"] },
      textDocument: {
        definition: { linkSupport: true },
        references: {},
        hover: { contentFormat: ["markdown", "plaintext"] },
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
      },
      workspace: { configuration: true },
    });
  });

  test("LocationLink разворачивается в путь и строку", async () => {
    const c = await start("links");
    expect(await c.definition(FOO, 2, 1)).toEqual([{ path: file("a.ts"), line: 0, character: 0 }]);
  });

  test("references — все строки со словом", async () => {
    const c = await start("ok");
    const refs = await c.references(FOO, 2, 0);
    expect(refs.map((r) => [r.path, r.line, r.character])).toEqual([
      [file("a.ts"), 0, 9],
      [file("a.ts"), 2, 0],
    ]);
  });

  test("hover — markdown value; нет слова — null", async () => {
    const c = await start("ok");
    expect(await c.hover(FOO, 0, 10)).toBe("**foo**");
    expect(await c.hover(FOO, 1, 0)).toBeNull();
  });

  test("documentSymbols — плоский pre-order с вложенными", async () => {
    const c = await start("ok");
    const doc = { ...FOO, text: "function outer() {\nfunction inner() {\n}\n}\n" };
    expect(await c.documentSymbols(doc)).toEqual([
      { name: "outer", startLine: 0, endLine: 3 },
      { name: "inner", startLine: 1, endLine: 2 },
    ]);
  });

  test("на workspace/configuration клиент отвечает массивом null", async () => {
    await start("ok");
    const answer = await waitFor(() => readLog().find((m) => m.id === "cfg-1" && !m.method));
    expect(answer.result).toEqual([null]);
  });

  test("hang: запрос падает LspTimeout за requestTimeoutMs и шлёт $/cancelRequest", async () => {
    const c = await start("hang", { requestTimeoutMs: 300 });
    const t0 = Date.now();
    const err = await c.definition(FOO, 2, 0).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LspTimeout);
    expect((err as Error).message).toBe("timed out after 300 ms");
    expect(Date.now() - t0).toBeLessThan(3000);
    await waitFor(() => readLog().find((m) => m.method === "$/cancelRequest"));
    expect(c.alive).toBe(true);
  });

  test("no-init: start падает LspTimeout за initTimeoutMs", async () => {
    const t0 = Date.now();
    const err = await start("no-init", { initTimeoutMs: 300 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LspTimeout);
    expect((err as Error).message).toBe("timed out after 300 ms");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  test("процесс не запустился: start падает LunaError с хвостом stderr", async () => {
    const err = await LspClient.start({
      argv: [join(root, "no-such-language-server")],
      root,
      env: process.env,
      initTimeoutMs: 5000,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LunaError);
    expect(err).not.toBeInstanceOf(LspTimeout);
    expect((err as Error).message).toContain("no-such-language-server");
  });

  test("crash: запрос падает LunaError, alive === false, exited резолвится", async () => {
    const c = await start("crash");
    expect(c.alive).toBe(true);
    const err = await c.definition(FOO, 2, 0).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LunaError);
    expect(err).not.toBeInstanceOf(LspTimeout);
    await c.exited;
    expect(c.alive).toBe(false);
    // повторный запрос к мёртвому серверу — тоже LunaError, не зависание
    expect(await c.hover(FOO, 0, 10).catch((e: unknown) => e)).toBeInstanceOf(LunaError);
  });

  test("exit-after-init: смерть сразу после initialize — только LunaError", async () => {
    const outcome = await start("exit-after-init").catch((e: unknown) => e);
    if (outcome instanceof LspClient) {
      // `initialized` успел уйти в pipe: тогда первый же запрос видит смерть
      await outcome.exited;
      expect(await outcome.hover(FOO, 0, 10).catch((e: unknown) => e)).toBeInstanceOf(LunaError);
    } else {
      expect(outcome).toBeInstanceOf(LunaError);
    }
  });

  test("кадр с кириллицей и эмодзи: Content-Length в байтах", async () => {
    const c = await start("ok");
    const doc = { ...FOO, text: "// привет 😀\nfunction foo() {\n}\n" };
    expect(await c.definition(doc, 1, 10)).toEqual([{ path: file("a.ts"), line: 1, character: 0 }]);
    const opened = readLog().find((m) => m.method === "textDocument/didOpen");
    const params = opened?.params as { textDocument: { text: string } } | undefined;
    expect(params?.textDocument.text).toBe(doc.text);
  });

  test("close() дважды — без ошибки; процесс мёртв", async () => {
    const c = await start("ok");
    await c.close();
    await c.close();
    await c.exited;
    expect(c.alive).toBe(false);
    expect(readLog().map((m) => m.method)).toEqual(expect.arrayContaining(["shutdown", "exit"]));
  });

  test("kill() синхронно гасит клиент", async () => {
    const c = await start("ok");
    c.kill();
    expect(c.alive).toBe(false);
    await c.exited;
  });
});

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function frame(json: string, header = "Content-Length"): Uint8Array {
  const body = new TextEncoder().encode(json);
  const head = new TextEncoder().encode(`${header}: ${body.length}\r\n\r\n`);
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function readAll(
  stream: ReadableStream<Uint8Array>,
): Promise<{ messages: unknown[]; errors: Error[] }> {
  const reader = new PipedMessageReader(stream);
  const messages: unknown[] = [];
  const errors: Error[] = [];
  const closed = new Promise<void>((resolve) => reader.onClose(() => resolve()));
  reader.onError((e) => errors.push(e));
  reader.listen((m) => messages.push(m));
  await closed;
  return { messages, errors };
}

describe("PipedMessageReader", () => {
  test("два сообщения в одном куске", async () => {
    const a = '{"jsonrpc":"2.0","method":"a"}';
    const b = '{"jsonrpc":"2.0","method":"b"}';
    const { messages, errors } = await readAll(streamOf([concat(frame(a), frame(b))]));
    expect(messages).toEqual([JSON.parse(a), JSON.parse(b)]);
    expect(errors).toEqual([]);
  });

  test("разрез посередине заголовка и посередине многобайтового символа", async () => {
    const json = '{"jsonrpc":"2.0","method":"m","params":{"t":"привет 😀"}}';
    const bytes = frame(json);
    const emoji = bytes.indexOf(0xf0); // первый байт 😀
    const cuts = [5, emoji + 2];
    const { messages } = await readAll(
      streamOf([
        bytes.subarray(0, cuts[0]),
        bytes.subarray(cuts[0], cuts[1]),
        bytes.subarray(cuts[1]),
      ]),
    );
    expect(messages).toEqual([JSON.parse(json)]);
  });

  test("сообщение по одному байту и два кадра подряд", async () => {
    const a = '{"jsonrpc":"2.0","method":"a","params":{"t":"привет 😀"}}';
    const b = '{"jsonrpc":"2.0","method":"b"}';
    const bytes = concat(frame(a), frame(b));
    const { messages } = await readAll(
      streamOf(Array.from(bytes, (_, i) => bytes.subarray(i, i + 1))),
    );
    expect(messages).toEqual([JSON.parse(a), JSON.parse(b)]);
  });

  test("заголовок content-length в нижнем регистре и лишний Content-Type", async () => {
    const json = '{"jsonrpc":"2.0","method":"x"}';
    const body = new TextEncoder().encode(json);
    const head = new TextEncoder().encode(
      `content-length: ${body.length}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n`,
    );
    const { messages } = await readAll(streamOf([concat(head, body)]));
    expect(messages).toEqual([JSON.parse(json)]);
  });

  test("кадр больше 64 МиБ — ошибка и закрытие", async () => {
    const head = new TextEncoder().encode(`Content-Length: ${64 * 1024 * 1024 + 1}\r\n\r\n`);
    const { messages, errors } = await readAll(streamOf([head]));
    expect(messages).toEqual([]);
    expect(errors.length).toBe(1);
  });

  test("нет Content-Length — ошибка", async () => {
    const head = new TextEncoder().encode("X-Foo: 1\r\n\r\n{}");
    const { errors } = await readAll(streamOf([head]));
    expect(errors.length).toBe(1);
  });
});

describe("PipedMessageWriter", () => {
  test("Content-Length — длина тела в байтах UTF-8", async () => {
    const chunks: string[] = [];
    const writer = new PipedMessageWriter(async (chunk) => {
      chunks.push(chunk);
    });
    await writer.write({ jsonrpc: "2.0", method: "m", params: { t: "привет 😀" } } as never);
    const [chunk] = chunks;
    const [head, body] = (chunk ?? "").split("\r\n\r\n");
    expect(head).toBe(`Content-Length: ${new TextEncoder().encode(body ?? "").length}`);
    expect(JSON.parse(body ?? "")).toEqual({
      jsonrpc: "2.0",
      method: "m",
      params: { t: "привет 😀" },
    });
  });
});
