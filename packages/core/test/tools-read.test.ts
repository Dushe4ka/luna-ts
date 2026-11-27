import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@luna/core";
import {
  glob,
  grep,
  LocalSandbox,
  ls,
  newToolState,
  readFile,
  type Tool,
  Workspace,
} from "@luna/core";

let dir: string;
let ctx: ToolContext;
const textOf = async (tool: Tool, args: Record<string, unknown>) => {
  const out = await tool.invoke(ctx, args);
  return { ...out, text: out.content.map((p) => (p.type === "text" ? p.text : "")).join("") };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "файлы-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(dir, "src", "a.py"), "def main():\n    return 1\n");
  writeFileSync(join(dir, "src", "b.py"), "x = 1\ny = main()\n");
  writeFileSync(join(dir, "node_modules", "pkg", "i.js"), "main()\n");
  writeFileSync(join(dir, "bin.dat"), Buffer.from([1, 0, 2]));
  writeFileSync(join(dir, "img.png"), Buffer.from([137, 80, 78, 71]));
  ctx = {
    workspace: new Workspace(dir),
    signal: new AbortController().signal,
    sessionId: "s",
    callId: "c",
    state: newToolState(),
    sandbox: new LocalSandbox(),
    emit: () => {},
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ls", () => {
  test("dirs first with slash, project-relative", async () => {
    const out = await textOf(ls, { path: "src" });
    expect(out.text).toBe("src/a.py\nsrc/b.py");
    expect((await textOf(ls, {})).text.split("\n")[0]).toBe("node_modules/");
  });

  test("not a directory", async () => {
    expect((await textOf(ls, { path: "src/a.py" })).isError).toBe(true);
  });
});

describe("read_file", () => {
  test("numbered lines and marks the file as seen", async () => {
    const out = await textOf(readFile, { file_path: "src/a.py" });
    expect(out.text).toBe("     1\tdef main():\n     2\t    return 1");
    expect(ctx.state.seen.has(ctx.workspace.rel(ctx.workspace.resolve("src/a.py")))).toBe(true);
  });

  test("offset and limit with a continuation hint", async () => {
    writeFileSync(join(dir, "long.txt"), Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n"));
    const out = await textOf(readFile, { file_path: "long.txt", offset: 2, limit: 3 });
    expect(out.text).toBe(
      "     3\tl2\n     4\tl3\n     5\tl4\n… 5 more lines; read again with offset=5",
    );
  });

  test("offset past the end", async () => {
    const out = await textOf(readFile, { file_path: "src/a.py", offset: 9 });
    expect(out.text).toContain("past the end");
  });

  test("binary file refused, image returned as image", async () => {
    expect((await textOf(readFile, { file_path: "bin.dat" })).isError).toBe(true);
    const img = await readFile.invoke(ctx, { file_path: "img.png" });
    expect(img.content[0]).toMatchObject({ type: "image", media_type: "image/png" });
  });

  test("missing file and outside path are error results", async () => {
    expect((await textOf(readFile, { file_path: "nope.txt" })).text).toContain("file not found");
    expect((await textOf(readFile, { file_path: "../x" })).text).toContain("outside the project");
  });
});

describe("glob", () => {
  test("newest first, ignored dirs skipped", async () => {
    utimesSync(join(dir, "src", "a.py"), 1000, 1000);
    const out = await textOf(glob, { pattern: "**/*.py" });
    expect(out.text).toBe("src/b.py\nsrc/a.py");
  });

  test("no matches", async () => {
    expect((await textOf(glob, { pattern: "*.rs" })).text).toBe("no matches");
  });
});

describe("grep", () => {
  test("files_with_matches skips ignored dirs and binaries", async () => {
    expect((await textOf(grep, { pattern: "main" })).text).toBe("src/a.py\nsrc/b.py");
  });

  test("content mode with line numbers, sorted", async () => {
    const out = await textOf(grep, { pattern: "main", output_mode: "content" });
    expect(out.text).toBe("src/a.py:1:def main():\nsrc/b.py:2:y = main()");
  });

  test("count mode and glob filter", async () => {
    const out = await textOf(grep, { pattern: "=", output_mode: "count", glob: "b.*" });
    expect(out.text).toBe("src/b.py:2");
  });

  test("an explicitly named ignored dir is searched", async () => {
    expect((await textOf(grep, { pattern: "main", path: "node_modules" })).text).toBe(
      "node_modules/pkg/i.js",
    );
  });

  test("invalid regex", async () => {
    expect((await textOf(grep, { pattern: "(" })).text).toContain("invalid regex");
  });
});

const posix = process.platform === "win32" ? describe.skip : describe;

posix("symlinks", () => {
  let outside: string;
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "снаружи-"));
    writeFileSync(join(outside, "secret.txt"), "main secret\n");
    symlinkSync(outside, join(dir, "out-link"));
    symlinkSync(join(dir, "src", "a.py"), join(dir, "in-link.py"));
    symlinkSync(join(dir, "src"), join(dir, "src-link"));
  });
  afterEach(() => rmSync(outside, { recursive: true, force: true }));

  test("ls skips outside links and shows lexical names", async () => {
    const out = await textOf(ls, {});
    expect(out.isError).toBe(false);
    const rows = out.text.split("\n");
    expect(rows).not.toContain("out-link");
    expect(rows).not.toContain("out-link/");
    expect(rows).toContain("in-link.py");
    expect(rows).toContain("src-link/");
  });

  test("grep skips outside links and reports lexical names", async () => {
    const out = await textOf(grep, { pattern: "main", output_mode: "content" });
    expect(out.isError).toBe(false);
    expect(out.text).not.toContain("secret");
    const named = await textOf(grep, {
      pattern: "main",
      path: "in-link.py",
      output_mode: "content",
    });
    expect(named.text).toBe("in-link.py:1:def main():");
  });

  test("glob shows lexical names", async () => {
    expect((await textOf(glob, { pattern: "in-link.py" })).text).toBe("in-link.py");
  });
});

describe("abort", () => {
  test("pre-aborted grep returns cancel", async () => {
    const ac = new AbortController();
    ac.abort();
    const out = await grep.invoke({ ...ctx, signal: ac.signal }, { pattern: "main" });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out.content)).toContain("cancelled");
  });

  test("grep aborted mid-walk stops quickly", async () => {
    for (let i = 0; i < 300; i++) writeFileSync(join(dir, "src", `f${i}.txt`), "main\n");
    const ac = new AbortController();
    const run = grep.invoke({ ...ctx, signal: ac.signal }, { pattern: "main" });
    ac.abort();
    const out = await run;
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out.content)).toContain("cancelled");
  });
});

describe("budgets", () => {
  test("grep skips files over 2 MB", async () => {
    writeFileSync(join(dir, "huge.txt"), `main\n${"x".repeat(2_000_001)}`);
    expect((await textOf(grep, { pattern: "main" })).text).toBe("src/a.py\nsrc/b.py");
  });

  test("content output is capped", async () => {
    const line = `main ${"y".repeat(500)}\n`;
    writeFileSync(join(dir, "wide.txt"), line.repeat(150));
    const out = await textOf(grep, { pattern: "main", output_mode: "content" });
    expect(out.text.length).toBeLessThan(40_300);
    expect(out.text).toContain("… truncated");
  });

  test("oversized image refused", async () => {
    writeFileSync(join(dir, "big.png"), Buffer.alloc(5_000_001, 1));
    const out = await textOf(readFile, { file_path: "big.png" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("too large");
  });
});
