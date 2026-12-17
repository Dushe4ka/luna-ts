import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import {
  canonicalPath,
  realpathLoose,
  ToolError,
  userConfigDir,
  userStateDir,
  Workspace,
} from "@luna/core";

const posix = process.platform !== "win32";
let dir: string;
let ws: Workspace;

beforeEach(() => {
  // Кириллица в пути — как у пользователя (…/Обучение/…).
  dir = mkdtempSync(join(tmpdir(), "луна-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.py"), "x = 1\n");
  ws = new Workspace(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function kindOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof ToolError ? err.kind : "other";
  }
  return "none";
}

describe("Workspace.resolve", () => {
  test("root forms", () => {
    for (const p of ["", ".", "/"]) expect(ws.resolve(p)).toBe(ws.root);
  });

  test("relative path inside", () => {
    expect<string>(ws.rel(ws.resolve("src/a.py"))).toBe("src/a.py");
  });

  test("virtual root form /src/a.py maps into the project", () => {
    expect<string>(ws.rel(ws.resolve("/src/a.py"))).toBe("src/a.py");
  });

  describe("full (allowOutside)", () => {
    const full = () => new Workspace(dir, { allowOutside: () => true });

    test("absolute path inside the project stays inside", () => {
      const abs = join(ws.root, "src", "a.py");
      expect<string>(full().rel(full().resolve(abs))).toBe("src/a.py");
    });

    test("/src/a.py maps into the project, as below full", () => {
      // `/src` нет на хосте (POSIX), а в проекте есть — это корень агента, не хоста
      if (posix) expect(existsSync("/src")).toBe(false);
      expect<string>(full().rel(full().resolve("/src/a.py"))).toBe("src/a.py");
      expect<string>(full().rel(full().resolve("/src/new.ts"))).toBe("src/new.ts");
    });

    test("a nonexistent path with an unknown first segment maps into the project", () => {
      expect<string>(full().rel(full().resolve("/нет-такой-папки/x.txt"))).toBe(
        "нет-такой-папки/x.txt",
      );
    });

    test("an existing path outside the root stays outside", () => {
      const outside = mkdtempSync(join(tmpdir(), "снаружи-"));
      try {
        writeFileSync(join(outside, "n.txt"), "x");
        const resolved = full().resolve(join(outside, "n.txt"));
        expect(full().contains(resolved)).toBe(false);
        // первая часть есть на хосте, а не в проекте: новый файл тоже снаружи
        expect(full().contains(full().resolve(join(outside, "new.txt")))).toBe(false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  test("parent escapes are refused", () => {
    expect(kindOf(() => ws.resolve("../x"))).toBe("outside_workspace");
    expect(kindOf(() => ws.resolve("src/../../x"))).toBe("outside_workspace");
    expect(kindOf(() => ws.resolve("/../x"))).toBe("outside_workspace");
  });

  test("NUL byte is an invalid path", () => {
    expect(kindOf(() => ws.resolve("a\0b"))).toBe("invalid_path");
  });

  test("a path longer than 4096 code units is an invalid path", () => {
    expect(kindOf(() => ws.resolve("a".repeat(4097)))).toBe("invalid_path");
    expect(kindOf(() => ws.resolve("a".repeat(4096)))).toBe("none");
  });

  test.if(posix)("a real host path is outside", () => {
    expect(kindOf(() => ws.resolve("/etc/passwd"))).toBe("outside_workspace");
  });

  test.if(posix)("windows drive path is outside on POSIX", () => {
    expect(kindOf(() => ws.resolve("C:\\Windows\\x"))).toBe("outside_workspace");
  });

  test.if(posix)("symlink pointing outside is refused", () => {
    const outside = mkdtempSync(join(tmpdir(), "out-"));
    symlinkSync(outside, join(dir, "link"));
    expect(kindOf(() => ws.resolve("link/x"))).toBe("outside_workspace");
    rmSync(outside, { recursive: true, force: true });
  });

  test.if(posix)("dangling symlink pointing outside is refused", () => {
    const outside = mkdtempSync(join(tmpdir(), "out-"));
    symlinkSync(join(outside, "nope.txt"), join(dir, "dang"));
    expect(kindOf(() => ws.resolve("dang"))).toBe("outside_workspace");
    rmSync(outside, { recursive: true, force: true });
  });

  test.if(posix)("dangling symlink pointing inside resolves to the target", () => {
    symlinkSync(join(dir, "src", "later.txt"), join(dir, "dang"));
    expect<string>(ws.rel(ws.resolve("dang"))).toBe("src/later.txt");
  });

  test.if(posix)("symlink loop does not hang", () => {
    symlinkSync(join(dir, "l2"), join(dir, "l1"));
    symlinkSync(join(dir, "l1"), join(dir, "l2"));
    expect(kindOf(() => ws.resolve("l1"))).toBe("invalid_path");
  });

  test("rooted and home forms map like Python PurePosixPath(raw).parts[1:]", () => {
    for (const [raw, rel] of [
      ["~/.env", ".env"],
      ["~", "."],
      ["~/src/a.py", "src/a.py"],
      ["~/./.env", ".env"],
      ["//src/a.py", "src/a.py"],
      ["///src/a.py", "src/a.py"],
      ["/./src/a.py", "src/a.py"],
      ["/nosuchdir/x", "nosuchdir/x"],
    ] as const) {
      expect<string>(ws.rel(ws.resolve(raw))).toBe(rel);
    }
    // `/usr` существует только на POSIX; на Windows `/usr/x` законно уходит в проект,
    // как `/nosuchdir/x` выше
    for (const raw of posix ? ["~/../x", "/usr/x", "~/usr/x"] : ["~/../x"]) {
      expect(kindOf(() => ws.resolve(raw))).toBe("outside_workspace");
    }
  });

  test("not-yet-existing file resolves inside", () => {
    expect<string>(ws.rel(ws.resolve("new/dir/file.ts"))).toBe("new/dir/file.ts");
  });
});

describe("Workspace helpers", () => {
  test("rel of root is '.'", () => {
    expect<string>(ws.rel(ws.root)).toBe(".");
  });

  test("ignored dirs", () => {
    expect(Workspace.ignored("node_modules/x/y.js")).toBe(true);
    expect(Workspace.ignored("src/.luna/x")).toBe(true);
    expect(Workspace.ignored("src/a.py")).toBe(false);
  });
  test.if(posix)("resolveEntry keeps a symlink unresolved", () => {
    symlinkSync(join(dir, "src"), join(dir, "lnk"));
    expect(ws.resolveEntry("lnk")).toBe(join(ws.root, "lnk") as never);
  });
});

describe("Workspace backslash paths", () => {
  test("are treated as separators by every method", () => {
    expect(ws.resolve("src\\a.py")).toBe(join(ws.root, "src", "a.py") as never);
    expect(ws.resolveEntry("src\\a.py")).toBe(join(ws.root, "src", "a.py") as never);
    expect(ws.rel("src\\a.py")).toBe("src/a.py" as never);
  });
  test("escape via ..\\..\\x is refused", () => {
    expect(kindOf(() => ws.resolve("..\\..\\x"))).toBe("outside_workspace");
    expect(kindOf(() => ws.resolveEntry("..\\..\\x"))).toBe("outside_workspace");
  });
});

describe("userConfigDir", () => {
  const windows = () => ({ USERPROFILE: join(dir, "home"), APPDATA: join(dir, "roaming") });

  test("XDG overrides even an existing Windows profile", () => {
    const env = windows();
    const legacy = join(env.APPDATA, "luna");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "luna.db"), "");
    expect(userConfigDir({ ...env, XDG_CONFIG_HOME: dir }, "win32")).toBe(join(dir, "luna"));
    expect(userConfigDir({ XDG_CONFIG_HOME: "/x" }, "linux")).toBe(join("/x", "luna"));
  });

  test("Windows keeps user settings separate from a home project and Electron", () => {
    const env = windows();
    const profile = win32.join(env.USERPROFILE, ".luna", "profile");
    expect(userConfigDir(env, "win32")).toBe(profile);
    expect(existsSync(join(env.USERPROFILE, ".luna"))).toBe(false);
    mkdirSync(join(env.USERPROFILE, ".luna"), { recursive: true });
    writeFileSync(join(env.USERPROFILE, ".luna", "mcp.json"), "{}");
    const legacy = join(env.APPDATA, "luna");
    mkdirSync(join(legacy, "Cache"), { recursive: true });
    for (const name of ["Preferences", "Local State", "desktop-state.json", "window-state.json"]) {
      writeFileSync(join(legacy, name), "{}");
    }
    expect(userConfigDir(env, "win32")).toBe(profile);
  });

  test.each(["luna.db", "config.toml", "credentials.toml", "mcp.json", "sample.dpapi"])(
    "Windows retains an existing %s without migration",
    (name) => {
      const env = windows();
      const legacy = join(env.APPDATA, "luna");
      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, name), "");
      expect(userConfigDir(env, "win32")).toBe(win32.join(env.APPDATA, "luna"));
      expect(existsSync(join(legacy, name))).toBe(true);
      expect(existsSync(env.USERPROFILE)).toBe(false);
    },
  );

  test("Windows preserves user extensions even without a database", () => {
    const env = windows();
    mkdirSync(join(env.APPDATA, "luna", "skills"), { recursive: true });
    expect(userConfigDir(env, "win32")).toBe(win32.join(env.APPDATA, "luna"));
  });

  test("an existing Windows history takes priority even if the new profile exists", () => {
    const env = windows();
    const profile = join(env.USERPROFILE, ".luna", "profile");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.toml"), "");
    const legacy = join(env.APPDATA, "luna");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "Luna.db"), "");
    expect(userConfigDir(env, "win32")).toBe(win32.join(env.APPDATA, "luna"));
  });

  test("partial environments stay inside the supplied home or APPDATA", () => {
    expect(userConfigDir({ USERPROFILE: "C:\\Users\\u", HOME: "D:\\other" }, "win32")).toBe(
      "C:\\Users\\u\\.luna\\profile",
    );
    expect(userConfigDir({ HOME: dir }, "win32")).toBe(win32.join(dir, ".luna", "profile"));
    expect(userConfigDir({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32")).toBe(
      "C:\\Users\\u\\AppData\\Roaming\\luna",
    );
    expect(userConfigDir({ HOME: dir }, "linux")).toBe(join(dir, ".config", "luna"));
    expect(userConfigDir({}, "darwin")).toMatch(/\.config[\\/]luna$/);
  });
});

describe("userStateDir", () => {
  test("XDG_STATE_HOME first, then LOCALAPPDATA on Windows, then ~/.local/state", () => {
    expect(userStateDir({ XDG_STATE_HOME: "/s" }, "linux")).toBe(join("/s", "luna"));
    expect(userStateDir({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32")).toBe(
      "C:\\Users\\u\\AppData\\Local\\luna\\state",
    );
    expect(userStateDir({}, "darwin")).toMatch(/\.local[\\/]state[\\/]luna$/);
  });
});

test.skipIf(process.platform !== "darwin")(
  "macOS: путь проекта совпадает с системным, в том числе через ссылку",
  () => {
    const alias = join(dir, "ссылка");
    symlinkSync("src", alias);
    for (const path of [dir, alias, join(alias, "a.py"), "/tmp"]) {
      expect(canonicalPath(path)).toBe(realpathSync.native(path));
    }
    const missing = join(alias, "нет");
    expect(() => canonicalPath(missing)).toThrow();
    expect(realpathLoose(missing)).toBe(join(realpathSync.native(alias), "нет"));
    expect(() => canonicalPath(`${alias}\0x`)).toThrow();
  },
);
