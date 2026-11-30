import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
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
  type AbsPath,
  appendNote,
  KINDS,
  LocalSandbox,
  memoryFiles,
  newToolState,
  remember,
  type ToolContext,
  Workspace,
} from "@luna/core";

const posix = process.platform !== "win32";
let dir: AbsPath;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memory-")) as AbsPath;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ctx = (): ToolContext => ({
  workspace: new Workspace(dir),
  signal: new AbortController().signal,
  sessionId: "s",
  callId: "c",
  state: newToolState(),
  sandbox: new LocalSandbox(),
  emit: () => {},
});

const today = () => {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

describe("memory", () => {
  // test_memory_notes_and_remember_tool
  test("notes and the remember tool", async () => {
    const path = appendNote(dir, "failures", "pip", "pip install breaks the venv");
    const body = readFileSync(path, "utf8");
    expect(body).toContain("## ");
    expect(body).toContain("pip install breaks");
    expect(memoryFiles(dir)).toEqual([".luna/memory/failures.md"]);
    expect(() => appendNote(dir, "random", "x", "y")).toThrow(
      "kind must be one of ('project', 'conventions', 'decisions', 'failures'), got 'random'",
    );
    const out = await remember.invoke(ctx(), { kind: "decisions", topic: "db", note: "sqlite" });
    expect(out.isError).toBe(false);
    expect(existsSync(join(dir, ".luna", "memory", "decisions.md"))).toBe(true);
    expect(remember.mutating).toBe(true);
  });

  test("exact note format, result text and spec", async () => {
    appendNote(dir, "project", "a", "one");
    appendNote(dir, "project", "b", "two");
    expect(readFileSync(join(dir, ".luna", "memory", "project.md"), "utf8")).toBe(
      `\n## ${today()} — a\n\none\n\n## ${today()} — b\n\ntwo\n`,
    );
    const out = await remember.invoke(ctx(), { kind: "failures", topic: "t", note: "n" });
    expect(out.content).toEqual([
      {
        type: "text",
        text: "noted in .luna/memory/failures.md; it is loaded into context from the next session (or /reload)",
      },
    ]);
    expect(out.detail).toBe("noted failures");
    expect(KINDS).toEqual(["project", "conventions", "decisions", "failures"]);
    expect(remember.spec.description).toBe(
      "Save a durable note for future sessions (failures = dead ends not to retry).",
    );
    expect(remember.describe({ kind: "decisions", topic: "db", note: "sqlite" })).toBe("decisions");
    const bad = await remember.invoke(ctx(), { kind: "random", topic: "t", note: "n" });
    expect(bad.isError).toBe(true);
  });

  test("memoryFiles: sorted *.md only, none without the directory", () => {
    expect(memoryFiles(dir)).toEqual([]);
    mkdirSync(join(dir, ".luna", "memory"), { recursive: true });
    for (const name of ["b.md", "a.md", ".md", "c.txt"]) {
      writeFileSync(join(dir, ".luna", "memory", name), "");
    }
    expect(memoryFiles(dir)).toEqual([
      ".luna/memory/.md",
      ".luna/memory/a.md",
      ".luna/memory/b.md",
    ]);
  });

  test.if(posix)("a symlinked .luna never writes or lists outside the project", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    try {
      mkdirSync(join(outside, "memory"));
      writeFileSync(join(outside, "memory", "x.md"), "");
      symlinkSync(outside, join(dir, ".luna"));
      expect(() => appendNote(dir, "project", "t", "n")).toThrow("outside the project");
      expect(existsSync(join(outside, "memory", "project.md"))).toBe(false);
      expect(memoryFiles(dir)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test.if(posix)("a note never writes through a symlink or a hard link", () => {
    mkdirSync(join(dir, ".luna", "memory"), { recursive: true });
    writeFileSync(join(dir, "main.py"), "code");
    symlinkSync(join(dir, "main.py"), join(dir, ".luna", "memory", "project.md"));
    expect(() => appendNote(dir, "project", "t", "n")).toThrow();
    linkSync(join(dir, "main.py"), join(dir, ".luna", "memory", "decisions.md"));
    expect(() => appendNote(dir, "decisions", "t", "n")).toThrow("not a plain file");
    expect(readFileSync(join(dir, "main.py"), "utf8")).toBe("code");
  });
});
