import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AbsPath,
  appendNote,
  buildSystemPrompt,
  DEFAULT_SYSTEM_PROMPT,
  describeShell,
  expandMentions,
  MAX_ATTACH,
  MAX_IMAGE_BYTES,
  MAX_MEMORY,
  PinnedFiles,
  type ReadIO,
  readCapped,
  renderPinned,
  Workspace,
} from "@luna/core";

const posix = process.platform !== "win32";
let dir: AbsPath;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "context-")) as AbsPath;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

describe("constants", () => {
  test("match Python", () => {
    expect(MAX_ATTACH).toBe(100_000);
    expect(MAX_MEMORY).toBe(20_000);
    expect(MAX_IMAGE_BYTES).toBe(5 * 1024 * 1024);
    expect(DEFAULT_SYSTEM_PROMPT.startsWith("You are a coding agent")).toBe(true);
  });
});

describe("buildSystemPrompt", () => {
  // test_prompt_sections_in_cache_friendly_order
  test("sections in cache-friendly order", () => {
    writeFileSync(join(dir, "AGENTS.md"), "Use uv.");
    appendNote(dir, "conventions", "style", "black is banned");
    const prompt = buildSystemPrompt("BASE", {
      root: dir,
      skills: [{ name: "deploy", description: "ship it", path: dir, scope: "project" }],
      extra: "EXTRA",
      now: new Date(2026, 9, 8),
    });
    const order = ["BASE", "# Environment", "Use uv.", "black is banned", "- deploy: ship it"]
      .concat("EXTRA")
      .map((s) => prompt.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(prompt).toContain(dir);
    expect(prompt).toContain("2026-10-08");
    expect(prompt).toContain("`skill` tool");
    expect(prompt).toContain("# Project instructions (AGENTS.md)\n\nUse uv.");
    expect(prompt).toContain("# Memory\n\n## .luna/memory/conventions.md\n");
    expect(prompt).toContain(
      "# Skills\n\nLoad one with the `skill` tool before following it.\n- deploy: ship it",
    );
  });

  // test_prompt_without_optional_parts (+ точный вид, сверен с Python)
  test("without optional parts", () => {
    const prompt = buildSystemPrompt("BASE  \n", {
      root: dir,
      extra: "  E ",
      now: new Date(2026, 9, 8),
    });
    expect(prompt).not.toContain("AGENTS.md");
    expect(prompt).not.toContain("# Skills");
    expect(prompt).not.toContain("# Memory");
    expect(prompt).toMatch(
      new RegExp(
        "^BASE\\n\\n# Environment\\n\\nWorking directory: .+\\nPlatform: \\S+ \\S+\\n" +
          "Shell: .+\\nDate: 2026-10-08\\n\\nE\\n$",
      ),
    );
    expect(prompt).toContain(`Working directory: ${dir}\n`);
  });

  // test_prompt_names_the_shell
  test("names the shell", () => {
    expect(buildSystemPrompt("base", { root: dir })).toContain(`Shell: ${describeShell()}`);
  });

  test("an empty memory list skips the section; explicit files are read", () => {
    appendNote(dir, "project", "t", "a note");
    expect(buildSystemPrompt("B", { root: dir, memory: [] })).not.toContain("# Memory");
    const prompt = buildSystemPrompt("B", { root: dir, memory: [".luna/memory/project.md"] });
    expect(prompt).toContain("## .luna/memory/project.md\n\n## ");
    expect(prompt).toContain("a note");
  });

  test("AGENTS.md and memory are capped", () => {
    writeFileSync(join(dir, "AGENTS.md"), "a".repeat(MAX_MEMORY + 10));
    const prompt = buildSystemPrompt("B", { root: dir });
    expect(prompt).toContain(`${"a".repeat(MAX_MEMORY)}\n… (truncated)`);
    expect(prompt).not.toContain("a".repeat(MAX_MEMORY + 1));
  });

  test.if(posix)("a symlinked AGENTS.md or memory file never reads outside the root", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    try {
      writeFileSync(join(outside, "secret"), "TOP SECRET");
      symlinkSync(join(outside, "secret"), join(dir, "AGENTS.md"));
      mkdirSync(join(dir, ".luna", "memory"), { recursive: true });
      symlinkSync(join(outside, "secret"), join(dir, ".luna", "memory", "leak.md"));
      const prompt = buildSystemPrompt("B", { root: dir });
      expect(prompt).not.toContain("TOP SECRET");
      expect(prompt).not.toContain("# Project instructions");
      expect(prompt).toContain("## .luna/memory/leak.md\n");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("expandMentions", () => {
  // test_mentions_attach_files_dirs_and_images
  test("attaches files, dirs and images", () => {
    writeFileSync(join(dir, "a.py"), "x = 1\n");
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "f.txt"), "");
    writeFileSync(join(dir, "shot.png"), PNG);
    const { text, images } = expandMentions(
      "look @a.py @d @shot.png @missing.txt @../etc/passwd",
      new Workspace(dir),
    );
    expect(text).toContain("<attached: a.py>\nx = 1");
    expect(text).toContain("<dir d>\nf.txt");
    expect(text).toContain("(@missing.txt: not found)");
    expect(text).toContain("(@../etc/passwd: outside the project)");
    expect(images).toEqual([
      { type: "image", media_type: "image/png", data: PNG.toString("base64") },
    ]);
    expect(text).toContain("<image: shot.png>");
  });

  test("exact layout; directories sorted with a trailing slash; quoted paths", () => {
    mkdirSync(join(dir, "d", "sub"), { recursive: true });
    writeFileSync(join(dir, "d", "b.txt"), "");
    writeFileSync(join(dir, "d", "a.txt"), "");
    writeFileSync(join(dir, "my file.txt"), "hi");
    const { text } = expandMentions("see @d '@my file.txt' @", new Workspace(dir));
    expect(text).toBe(
      "see @d '@my file.txt' @\n\n<dir d>\na.txt\nb.txt\nsub/\n</dir>" +
        "\n\n<attached: my file.txt>\nhi\n</attached>",
    );
  });

  test("an unbalanced quote falls back to whitespace split", () => {
    writeFileSync(join(dir, "a.py"), "x");
    const { text } = expandMentions("it's @a.py", new Workspace(dir));
    expect(text).toContain("<attached: a.py>\nx\n</attached>");
  });

  // test_mentions_invalid_path_is_not_a_crash
  test("an invalid path is not a crash", () => {
    const { text, images } = expandMentions("@bad\x00.txt", new Workspace(dir));
    expect(text).toContain("(@bad\x00.txt: invalid path)");
    expect(images).toEqual([]);
  });

  // test_large_attachment_is_truncated
  test("a large attachment is truncated", () => {
    writeFileSync(join(dir, "big.txt"), "y".repeat(MAX_ATTACH + 500));
    const { text } = expandMentions("@big.txt", new Workspace(dir));
    expect(text.split("y").length - 1).toBe(MAX_ATTACH);
    expect(text).toContain("(truncated)");
  });

  // test_mentions_skips_oversized_image
  test("skips an oversized image", () => {
    writeFileSync(
      join(dir, "huge.png"),
      Buffer.concat([Buffer.from("\x89PNG", "latin1"), Buffer.alloc(MAX_IMAGE_BYTES, 0x30)]),
    );
    const { text, images } = expandMentions("@huge.png", new Workspace(dir));
    expect(images).toEqual([]);
    expect(text).toContain("(@huge.png: image too large, 5.0 MB)");
    expect(text).not.toContain("<image: huge.png>");
  });

  const isRoot = posix && process.getuid?.() === 0;
  test.if(posix && !isRoot)("an unreadable image is reported with its error code", () => {
    writeFileSync(join(dir, "locked.png"), PNG);
    chmodSync(join(dir, "locked.png"), 0o000);
    const { text, images } = expandMentions("@locked.png", new Workspace(dir));
    expect(images).toEqual([]);
    expect(text).toBe("@locked.png\n(@locked.png: cannot be read: EACCES)");
  });

  test("image suffix is case-insensitive; a bare .png is a text file", () => {
    writeFileSync(join(dir, "A.JPG"), PNG);
    writeFileSync(join(dir, ".png"), "dot");
    const { text, images } = expandMentions("@A.JPG @.png", new Workspace(dir));
    expect(images.map((i) => i.media_type)).toEqual(["image/jpeg"]);
    expect(text).toContain("<attached: .png>\ndot\n</attached>");
  });

  test.if(posix)("a symlink out of the project is refused", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    try {
      writeFileSync(join(outside, "secret"), "TOP SECRET");
      symlinkSync(join(outside, "secret"), join(dir, "link"));
      const { text } = expandMentions("@link", new Workspace(dir));
      expect(text).toBe("@link\n(@link: outside the project)");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("readCapped", () => {
  // test_read_caps_without_loading_whole_file
  test("caps without loading the whole file", () => {
    const content = Buffer.from("x".repeat(10_000));
    const reads: number[] = [];
    let pos = 0;
    const io: ReadIO = {
      openSync: () => 7,
      fstatSync: () => ({ isFile: () => true }),
      readSync: (_fd, buffer, offset, length) => {
        reads.push(length);
        const n = content.copy(buffer, offset, pos, pos + length);
        pos += n;
        return n;
      },
      closeSync: () => {},
    };
    expect(readCapped("/nowhere", 5, io)).toBe("xxxxx\n… (truncated)");
    expect(reads.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(4 * 6 + 1);
  });

  test("universal newlines, BOM kept, invalid UTF-8 replaced, missing file is empty", () => {
    writeFileSync(
      join(dir, "t.txt"),
      Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0x62, 0x0d, 0xff]),
    );
    expect(readCapped(join(dir, "t.txt"), 100)).toBe("\ufeffa\nb\n\ufffd");
    expect(readCapped(join(dir, "nope.txt"), 100)).toBe("");
    expect(readCapped(dir, 100)).toBe("");
  });

  test("counts code points, not UTF-16 units", () => {
    writeFileSync(join(dir, "e.txt"), "😀😀😀");
    expect(readCapped(join(dir, "e.txt"), 3)).toBe("😀😀😀");
    expect(readCapped(join(dir, "e.txt"), 2)).toBe("😀😀\n… (truncated)");
  });
});

describe("PinnedFiles", () => {
  // test_pinned_files_render_fresh
  test("render fresh", () => {
    writeFileSync(join(dir, "a.py"), "v1");
    const pinned = new PinnedFiles();
    pinned.add("a.py", "gone.py");
    writeFileSync(join(dir, "a.py"), "v2");
    const out = renderPinned(pinned, dir);
    expect(out).toBe("\n\n<attached: a.py>\nv2\n</attached>");
    expect(out).not.toContain("gone.py");
    pinned.drop("a.py");
    expect(pinned.paths).toEqual(["gone.py"]);
  });

  test.if(posix)("a pinned path outside the root is skipped", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    try {
      writeFileSync(join(outside, "secret"), "TOP SECRET");
      symlinkSync(join(outside, "secret"), join(dir, "link"));
      const pinned = new PinnedFiles();
      pinned.add("link", "../x", join(outside, "secret"));
      expect(renderPinned(pinned, dir)).toBe("");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
