import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deleteTool,
  editFile,
  execute,
  LocalSandbox,
  newToolState,
  type RelPath,
  readFile,
  type Tool,
  type ToolContext,
  Workspace,
  writeFile,
} from "@luna/core";

let dir: string;
let ctx: ToolContext;
const run = async (tool: Tool, args: Record<string, unknown>) => {
  const out = await tool.invoke(ctx, args);
  return { ...out, text: out.content.map((p) => (p.type === "text" ? p.text : "")).join("") };
};
const read = (p: string) => readFileSync(join(dir, p), "utf8");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "правки-"));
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

describe("write_file", () => {
  test("keeps the UTF-8 BOM of an existing file", async () => {
    writeFileSync(join(dir, "b.txt"), Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("hello")]));
    await run(readFile, { file_path: "b.txt" });
    expect((await run(writeFile, { file_path: "b.txt", content: "bye" })).isError).toBe(false);
    const bytes = readFileSync(join(dir, "b.txt"));
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.subarray(3).toString()).toBe("bye");
  });

  test("backslash path creates the file in the subdirectory", async () => {
    await run(writeFile, { file_path: "src\\new.ts", content: "x" });
    expect(existsSync(join(dir, "src", "new.ts"))).toBe(true);
    // On Windows `src\\new.ts` is the same file, so only POSIX can tell them apart.
    if (process.platform !== "win32") {
      expect(existsSync(join(dir, "src\\new.ts"))).toBe(false);
    }
  });

  test("creates a new file with parent dirs", async () => {
    expect((await run(writeFile, { file_path: "a/b/c.txt", content: "hi\n" })).isError).toBe(false);
    expect(read("a/b/c.txt")).toBe("hi\n");
  });

  test("refuses to overwrite a file it has not read", async () => {
    writeFileSync(join(dir, "x.txt"), "old");
    expect((await run(writeFile, { file_path: "x.txt", content: "new" })).text).toContain(
      "read it first",
    );
    await run(readFile, { file_path: "x.txt" });
    expect((await run(writeFile, { file_path: "x.txt", content: "new" })).isError).toBe(false);
  });

  test("keeps CRLF of an existing file", async () => {
    writeFileSync(join(dir, "w.txt"), "a\r\nb\r\n");
    await run(readFile, { file_path: "w.txt" });
    await run(writeFile, { file_path: "w.txt", content: "x\ny\n" });
    expect(read("w.txt")).toBe("x\r\ny\r\n");
  });

  test("describe names the file and line count", () => {
    expect(writeFile.describe({ file_path: "a.ts", content: "1\n2\n" })).toBe(
      "write a.ts (2 lines)",
    );
  });
});

describe("edit_file", () => {
  beforeEach(() => writeFileSync(join(dir, "e.py"), "a = 1\nb = 1\n"));

  test("unique replacement", async () => {
    expect(
      (await run(editFile, { file_path: "e.py", old_string: "a = 1", new_string: "a = 2" })).text,
    ).toBe("edited e.py (1 replacement)");
    expect(read("e.py")).toBe("a = 2\nb = 1\n");
  });

  test("ambiguous without replace_all, all with it", async () => {
    expect(
      (await run(editFile, { file_path: "e.py", old_string: "= 1", new_string: "= 3" })).text,
    ).toContain("occurs 2 times");
    await run(editFile, {
      file_path: "e.py",
      old_string: "= 1",
      new_string: "= 3",
      replace_all: true,
    });
    expect(read("e.py")).toBe("a = 3\nb = 3\n");
  });

  test("not found and identical strings", async () => {
    expect(
      (await run(editFile, { file_path: "e.py", old_string: "zzz", new_string: "y" })).text,
    ).toContain("not found");
    expect(
      (await run(editFile, { file_path: "e.py", old_string: "a", new_string: "a" })).text,
    ).toContain("identical");
  });

  test("dollar patterns in new_string are inserted literally", async () => {
    await run(editFile, { file_path: "e.py", old_string: "a = 1", new_string: "a = '$&$1$$'" });
    await run(editFile, {
      file_path: "e.py",
      old_string: "b = 1",
      new_string: "b = '$&'",
      replace_all: true,
    });
    expect(read("e.py")).toBe("a = '$&$1$$'\nb = '$&'\n");
  });

  test("multi-line edit in a CRLF file keeps CRLF", async () => {
    writeFileSync(join(dir, "c.txt"), "one\r\ntwo\r\nthree\r\n");
    await run(editFile, { file_path: "c.txt", old_string: "one\ntwo", new_string: "1\n2\n2.5" });
    expect(read("c.txt")).toBe("1\r\n2\r\n2.5\r\nthree\r\n");
  });

  test("BOM is preserved", async () => {
    writeFileSync(join(dir, "bom.txt"), "\uFEFFhello\n");
    await run(editFile, { file_path: "bom.txt", old_string: "hello", new_string: "привет" });
    expect(readFileSync(join(dir, "bom.txt"))[0]).toBe(0xef);
    expect(read("bom.txt")).toBe("\uFEFFпривет\n");
  });

  test("non-UTF-8 file is refused", async () => {
    writeFileSync(join(dir, "cp.txt"), Buffer.from([0xcf, 0xf0, 0xe8]));
    expect(
      (await run(editFile, { file_path: "cp.txt", old_string: "x", new_string: "y" })).text,
    ).toContain("not UTF-8");
  });
});

describe("delete", () => {
  test("backslash path deletes src/keep.ts, not the root keep.ts", async () => {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "keep.ts"), "a");
    writeFileSync(join(dir, "keep.ts"), "b");
    const out = await run(deleteTool, { file_path: "src\\keep.ts" });
    expect(out.isError).toBe(false);
    expect(existsSync(join(dir, "src", "keep.ts"))).toBe(false);
    expect(existsSync(join(dir, "keep.ts"))).toBe(true);
  });

  test("file, directory, root refused, missing", async () => {
    writeFileSync(join(dir, "f.txt"), "x");
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "g.txt"), "x");
    expect((await run(deleteTool, { file_path: "f.txt" })).isError).toBe(false);
    expect((await run(deleteTool, { file_path: "d" })).isError).toBe(false);
    expect(existsSync(join(dir, "d"))).toBe(false);
    expect((await run(deleteTool, { file_path: "." })).text).toContain("refusing");
    expect((await run(deleteTool, { file_path: "nope" })).text).toContain("not found");
  });

  test.if(process.platform !== "win32")(
    "a symlink to a directory removes only the link",
    async () => {
      mkdirSync(join(dir, "real"));
      writeFileSync(join(dir, "real", "k.txt"), "keep");
      symlinkSync(join(dir, "real"), join(dir, "link"));
      await run(deleteTool, { file_path: "link" });
      expect(existsSync(join(dir, "link"))).toBe(false);
      expect(existsSync(join(dir, "real", "k.txt"))).toBe(true);
    },
  );

  test.if(process.platform !== "win32")(
    "a file symlink is reported and forgotten by its own name",
    async () => {
      writeFileSync(join(dir, "a.txt"), "keep");
      symlinkSync("a.txt", join(dir, "link"));
      await run(readFile, { file_path: "a.txt" });
      ctx.state.seen.add("link" as RelPath);
      const out = await run(deleteTool, { file_path: "link" });
      expect(out.text).toBe("deleted link");
      expect(existsSync(join(dir, "link"))).toBe(false);
      expect(read("a.txt")).toBe("keep");
      expect(ctx.state.seen.has("a.txt" as RelPath)).toBe(true);
      expect(ctx.state.seen.has("link" as RelPath)).toBe(false);
    },
  );
});

describe("execute", () => {
  test("output with exit code, cwd is the project root", async () => {
    writeFileSync(join(dir, "marker.txt"), "");
    const out = await run(execute, { command: "ls" });
    expect(out.text).toContain("marker.txt");
    expect(out.text).toEndWith("[exit code 0]");
    expect(out.detail).toBe("ran ls");
  });

  test("non-zero exit is an error result", async () => {
    const out = await run(execute, { command: "echo bad; exit 2" });
    expect(out).toMatchObject({ isError: true, detail: "exit 2: echo bad; exit 2" });
  });

  test("timeout must be positive; timed out command reported", async () => {
    expect((await run(execute, { command: "true", timeout: 0 })).text).toContain(
      "invalid arguments",
    );
    const out = await run(execute, { command: "sleep 10", timeout: 1 });
    expect(out.text).toContain("timed out after 1s");
  });

  test("secret variables do not reach the command", async () => {
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-test";
    try {
      const out = await run(execute, { command: "env" });
      expect(out.text).toEndWith("[exit code 0]");
      expect(out.text).not.toContain("sk-test");
      expect(out.text).not.toContain("OPENAI_API_KEY");
    } finally {
      if (saved === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = saved;
    }
  });

  test("pass_env lets a named secret through", async () => {
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-test";
    try {
      ctx = { ...ctx, sandbox: new LocalSandbox({ envPassthrough: ["OPENAI_API_KEY"] }) };
      expect((await run(execute, { command: "env" })).text).toContain("OPENAI_API_KEY=sk-test");
    } finally {
      if (saved === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = saved;
    }
  });

  test("describe shows the command", () => {
    expect(execute.describe({ command: "rm -rf build" })).toBe("$ rm -rf build");
  });
});

describe("full: файловые инструменты вне проекта", () => {
  let outside: string;
  let level: "auto" | "full";
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "снаружи-"));
    level = "full";
    ctx = { ...ctx, workspace: new Workspace(dir, { allowOutside: () => level === "full" }) };
  });
  afterEach(() => rmSync(outside, { recursive: true, force: true }));

  test("write_file, read_file, edit_file и delete работают по абсолютному пути", async () => {
    const path = join(outside, "заметка.txt");
    const wrote = await run(writeFile, { file_path: path, content: "один\n" });
    expect(wrote.isError).toBeFalsy();
    expect(readFileSync(path, "utf8")).toBe("один\n");
    expect((await run(readFile, { file_path: path })).text).toContain("один");
    const edited = await run(editFile, {
      file_path: path,
      old_string: "один",
      new_string: "два",
    });
    expect(edited.isError).toBeFalsy();
    expect(readFileSync(path, "utf8")).toBe("два\n");
    expect((await run(deleteTool, { file_path: path })).isError).toBeFalsy();
    expect(existsSync(path)).toBe(false);
  });

  test("ниже full — снова outside the project", async () => {
    level = "auto";
    const out = await run(writeFile, { file_path: join(outside, "x.txt"), content: "1" });
    expect(out.text).toContain("outside the project");
  });
});
