import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  LocalSandbox,
  LSP_TOOL_NAMES,
  type LspClient,
  LspPool,
  type LspPoolOptions,
  lspTools,
  newToolState,
  type Tool,
  type ToolContext,
  toAbsPath,
  Workspace,
} from "@luna/core";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "lsp-tools-")));
const root = join(base, "proj");
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
mkdirSync(root);
const ws = new Workspace(toAbsPath(root));

const FIXTURE = join(import.meta.dir, "fixtures", "fake-lsp.ts");
let seq = 0;
let logPath = "";
let pool: LspPool;

beforeEach(() => {
  logPath = join(base, `log-${++seq}.jsonl`);
});

afterEach(async () => {
  await pool?.closeAll();
});

function tools(mode = "ok", opts: LspPoolOptions = {}): Record<string, Tool> {
  pool = new LspPool(opts);
  const list = lspTools({
    workspace: ws,
    language: "typescript",
    argv: [process.execPath, FIXTURE],
    pool,
    env: { ...process.env, FAKE_LSP_MODE: mode, FAKE_LSP_LOG: logPath },
  });
  return Object.fromEntries(list.map((t) => [t.name, t]));
}

const ctx: ToolContext = {
  workspace: ws,
  signal: new AbortController().signal,
  sessionId: "s",
  callId: "c",
  state: newToolState(),
  sandbox: new LocalSandbox(),
  emit: () => {},
};

async function call(tool: Tool | undefined, args: Record<string, unknown>): Promise<string> {
  if (!tool) throw new Error("no tool");
  const out = await tool.invoke(ctx, args);
  expect(out.isError).toBe(false);
  const part = out.content[0];
  return part?.type === "text" ? part.text : "";
}

function write(text: string, name = "a.ts"): void {
  writeFileSync(join(root, name), text);
}

type Logged = { method?: string; params?: { position?: { character?: number } } };

function readLog(): Logged[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Logged);
}

const FOO = "function foo() {\n}\nfoo();\nbar();\n";
const DUP = "function dup() {\n}\n\nfunction dup() {\n  return 2;\n}\n";

describe("lspTools", () => {
  test("четыре инструмента, только чтение, описания из Python", () => {
    const t = tools();
    expect(Object.keys(t)).toEqual([...LSP_TOOL_NAMES]);
    expect(LSP_TOOL_NAMES).toEqual(["goto_definition", "find_references", "hover", "symbol_range"]);
    for (const tool of Object.values(t)) expect(tool.mutating).toBe(false);
    expect(t.goto_definition?.description).toBe("Find where a symbol is defined.");
    expect(t.find_references?.description).toBe("Find callers and usages of a symbol.");
    expect(t.hover?.description).toBe("Show type and documentation info for a symbol.");
    expect(t.symbol_range?.description.startsWith("Return the exact current source text")).toBe(
      true,
    );
    expect(t.symbol_range?.spec.parameters).toMatchObject({
      required: ["file", "symbol"],
      properties: { line: { type: "integer" } },
    });
    expect(t.goto_definition?.spec.parameters).toMatchObject({
      required: ["file", "line", "symbol"],
      properties: { file: { description: "File relative to the project root." } },
    });
  });

  test("goto_definition / find_references / hover", async () => {
    write(FOO);
    const t = tools();
    expect(await call(t.goto_definition, { file: "a.ts", line: 3, symbol: "foo" })).toBe("a.ts:1");
    expect(await call(t.find_references, { file: "a.ts", line: 3, symbol: "foo" })).toBe(
      "a.ts:1\na.ts:3",
    );
    expect(await call(t.hover, { file: "a.ts", line: 3, symbol: "foo" })).toBe("**foo**");
  });

  test("пустые результаты", async () => {
    write(FOO);
    const t = tools();
    expect(await call(t.goto_definition, { file: "a.ts", line: 4, symbol: "bar" })).toBe(
      "no definition found",
    );
    expect(await call(t.find_references, { file: "a.ts", line: 2, symbol: "}" })).toBe(
      "no references found",
    );
    expect(await call(t.hover, { file: "a.ts", line: 2, symbol: "}" })).toBe("no hover info");
  });

  test("symbol_range: одно совпадение — точный текст с заголовком", async () => {
    write(FOO);
    const t = tools();
    expect(await call(t.symbol_range, { file: "a.ts", symbol: "foo" })).toBe(
      "a.ts:1-2\nfunction foo() {\n}",
    );
    // одно совпадение: line не проверяется (как в Python)
    expect(await call(t.symbol_range, { file: "a.ts", symbol: "foo", line: 9 })).toBe(
      "a.ts:1-2\nfunction foo() {\n}",
    );
  });

  test("symbol_range: диапазон до строки после EOF не даёт лишнего \\n (splitlines)", async () => {
    write("function foo() {\n}\n");
    // сервер с диапазоном до строки 2 (0-based) — пустой «строки» после финального \n
    const fake = {
      pid: 1,
      alive: true,
      documentSymbols: async () => [{ name: "foo", startLine: 0, endLine: 2 }],
      close: async () => {},
      kill: () => {},
    } as unknown as LspClient;
    const t = tools("ok", { start: async () => fake });
    expect(await call(t.symbol_range, { file: "a.ts", symbol: "foo" })).toBe(
      "a.ts:1-3\nfunction foo() {\n}",
    );
  });

  test("symbol_range: неоднозначность и line=", async () => {
    write(DUP);
    const t = tools();
    expect(await call(t.symbol_range, { file: "a.ts", symbol: "dup" })).toBe(
      "multiple symbols named 'dup' found in a.ts (lines 1-2, 4-6) — pass line= to disambiguate",
    );
    expect(await call(t.symbol_range, { file: "a.ts", symbol: "dup", line: 4 })).toBe(
      "a.ts:4-6\nfunction dup() {\n  return 2;\n}",
    );
    expect(await call(t.symbol_range, { file: "a.ts", symbol: "dup", line: 10 })).toBe(
      "no symbol named 'dup' found containing line 10 in a.ts",
    );
    expect(await call(t.symbol_range, { file: "a.ts", symbol: "zzz" })).toBe(
      "no symbol named 'zzz' found in a.ts",
    );
  });

  test("путь вне проекта и несуществующий файл — LSP unavailable", async () => {
    const t = tools();
    const outside = await call(t.goto_definition, {
      file: "../outside.ts",
      line: 1,
      symbol: "x",
    });
    expect(outside.startsWith("LSP unavailable: ")).toBe(true);
    expect(outside).toContain("outside the project");
    const missing = await call(t.symbol_range, { file: "missing.ts", symbol: "x" });
    expect(missing.startsWith("LSP unavailable: ")).toBe(true);
  });

  test("симлинк-лист, ведущий из проекта, — LSP unavailable, файл не читается", async () => {
    const secret = join(base, "secret.ts");
    writeFileSync(secret, "function leaked() {\n}\n");
    try {
      symlinkSync(secret, join(root, "link.ts"), "file");
    } catch {
      return; // Windows без прав на симлинки
    }
    try {
      const t = tools();
      const out = await call(t.symbol_range, { file: "link.ts", symbol: "leaked" });
      expect(out).toStartWith("LSP unavailable: ");
      expect(out).toContain("outside the project");
      expect(out).not.toContain("leaked()");
      // до сервера дело не дошло: документ не открывался
      expect(readLog().some((m) => m.method === "textDocument/didOpen")).toBe(false);
    } finally {
      rmSync(join(root, "link.ts"), { force: true });
    }
  });

  test("симлинк наружу отсекается и тогда, когда resolve его не раскрыл", async () => {
    const secret = join(base, "secret2.ts");
    writeFileSync(secret, "function leaked() {\n}\n");
    try {
      symlinkSync(secret, join(root, "link2.ts"), "file");
    } catch {
      return; // Windows без прав на симлинки
    }
    // Workspace, чей resolve не раскрывает последний компонент (как resolveEntry)
    class LeafWorkspace extends Workspace {
      override resolve(path: string) {
        return toAbsPath(join(super.resolve(dirname(path)), basename(path)));
      }
    }
    pool = new LspPool();
    try {
      const list = lspTools({
        workspace: new LeafWorkspace(root),
        language: "typescript",
        argv: [process.execPath, FIXTURE],
        pool,
        env: { ...process.env, FAKE_LSP_MODE: "ok", FAKE_LSP_LOG: logPath },
      });
      const symbolRange = list.find((t) => t.name === "symbol_range");
      const out = await call(symbolRange, { file: "link2.ts", symbol: "leaked" });
      expect(out).toBe(`LSP unavailable: outside the project: link2.ts (project root is ${root})`);
      expect(readLog().some((m) => m.method === "textDocument/didOpen")).toBe(false);
    } finally {
      rmSync(join(root, "link2.ts"), { force: true });
    }
  });

  test("путь файла нормализуется: результат — путь относительно корня", async () => {
    write(FOO, "b.ts");
    const t = tools();
    expect(await call(t.goto_definition, { file: "./b.ts", line: 3, symbol: "foo" })).toBe(
      "b.ts:1",
    );
  });

  test("CRLF и эмодзи: колонка в UTF-16, строки без \\r (Review Focus 5)", async () => {
    const line2 = 'const s = "😀"; foo();';
    write(`function foo() {\r\n${line2}\r\n}\r\n`);
    const t = tools();
    expect(await call(t.goto_definition, { file: "a.ts", line: 2, symbol: "foo" })).toBe("a.ts:1");
    const req = readLog().find((m) => m.method === "textDocument/definition");
    expect(req?.params?.position?.character).toBe('const s = "😀"; '.length);
    expect(await call(t.symbol_range, { file: "a.ts", symbol: "foo" })).toBe(
      `a.ts:1-3\nfunction foo() {\n${line2}\n}`,
    );
  });

  test("параллельные вызовы на одном файле не перемешивают didOpen/didClose", async () => {
    write("function foo() {\n}\nfunction bar() {\n}\nfoo();\nbar();\n");
    const t = tools();
    const calls = Array.from({ length: 8 }, (_, i) =>
      i % 2 === 0
        ? call(t.goto_definition, { file: "a.ts", line: 5, symbol: "foo" })
        : call(t.goto_definition, { file: "a.ts", line: 6, symbol: "bar" }),
    );
    const results = await Promise.all(calls);
    expect(results).toEqual(
      Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? "a.ts:1" : "a.ts:3")),
    );
    // последний didClose — уведомление без ответа: ждём его в логе
    const until = Date.now() + 5000;
    while (readLog().filter((m) => m.method === "textDocument/didClose").length < 8) {
      if (Date.now() > until) throw new Error("didClose not logged");
      await Bun.sleep(20);
    }
    const sequence = readLog()
      .map((m) => m.method)
      .filter((m) => m === "textDocument/didOpen" || m === "textDocument/didClose");
    expect(sequence).toEqual(
      Array.from({ length: 16 }, (_, i) =>
        i % 2 === 0 ? "textDocument/didOpen" : "textDocument/didClose",
      ),
    );
  });

  test("сервер упал — LSP unavailable", async () => {
    write(FOO);
    const t = tools("crash");
    const out = await call(t.goto_definition, { file: "a.ts", line: 3, symbol: "foo" });
    expect(out.startsWith("LSP unavailable: ")).toBe(true);
  });

  test("подвисший сервер — LSP unavailable: timed out (Review Focus 3)", async () => {
    write(FOO);
    const t = tools("hang", { requestTimeoutMs: 300 });
    expect(await call(t.goto_definition, { file: "a.ts", line: 3, symbol: "foo" })).toBe(
      "LSP unavailable: timed out after 300 ms",
    );
  });
});
