import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  caseInsensitiveFs,
  Policy,
  type PolicyPlatform,
  Rules,
  readFile,
  Workspace,
} from "@luna/core";

// Python пропускает эти тесты на Windows (fnmatch там сам игнорирует регистр); здесь
// платформа задаётся явно, поэтому они идут на любой ОС.
const POSIX: PolicyPlatform = { windows: false, globIgnoresCase: false };

const NFC_CAFE = "café".normalize("NFC");
const NFD_CAFE = "café".normalize("NFD");
const NFD_CAFE_UPPER = "CAFÉ".normalize("NFD");

// Свойства ФС временного каталога — до регистрации тестов, чтобы пропуск был виден
// (Python: `pytest.skip`).
function probeFs(): { foldsCase: boolean; unifiesNfd: boolean } {
  const probe = mkdtempSync(join(tmpdir(), "luna-policy-probe-"));
  try {
    writeFileSync(join(probe, NFC_CAFE), "x");
    const foldsCase = caseInsensitiveFs(probe);
    return { foldsCase, unifiesNfd: foldsCase && existsSync(join(probe, NFD_CAFE)) };
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}
const { foldsCase: FS_FOLDS_CASE, unifiesNfd: FS_UNIFIES_NFD } = probeFs();

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-policy-case-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("path rules and letter case", () => {
  test("fold case matches paths without case", () => {
    const rules = new Rules({ deny: ["read_file:.env"], foldCase: true }, POSIX);
    expect(rules.match("read_file", { file_path: ".ENV" })).toBe("deny");
  });

  test("without fold case paths keep their case", () => {
    const rules = new Rules({ deny: ["read_file:.env"] }, POSIX);
    expect(rules.match("read_file", { file_path: ".ENV" })).toBeNull();
  });

  test("fold case never touches execute", () => {
    const rules = new Rules({ deny: ["execute:rm *"], foldCase: true }, POSIX);
    expect(rules.match("execute", { command: "RM x" })).toBeNull();
  });

  test("case insensitive fs probe is consistent", () => {
    writeFileSync(join(dir, "Probe.txt"), "x");
    expect(caseInsensitiveFs(dir)).toBe(existsSync(join(dir, "PROBE.TXT")));
  });

  test("probe leaves no files behind", () => {
    caseInsensitiveFs(dir);
    expect(readdirSync(dir)).toEqual([]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "unwritable root fails closed",
    () => {
      chmodSync(dir, 0o500);
      try {
        let writable = true;
        try {
          accessSync(dir, constants.W_OK);
        } catch {
          writable = false;
        }
        if (writable) return; // пользователь, которому права каталога не помеха (root)
        expect(caseInsensitiveFs(dir)).toBe(true);
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  // Python пробует ФС временного каталога и пропускает тест на чувствительной к регистру;
  // здесь свёртка регистра задаётся явно, а реальная ФС проверяется отдельным вариантом.
  test("deny on .env holds on a case-insensitive project (foldCase given)", () => {
    writeFileSync(join(dir, ".env"), "SECRET=1");
    const rules = new Rules({ deny: ["read_file:.env"], foldCase: true }, POSIX);
    const policy = new Policy({ rules, workspace: new Workspace(dir) });
    expect(policy.check(readFile, { file_path: ".ENV" }).action).toBe("deny");
  });

  test.skipIf(!FS_FOLDS_CASE)(
    "deny on .env holds on a case-insensitive project (real filesystem)",
    () => {
      writeFileSync(join(dir, ".env"), "SECRET=1");
      const rules = new Rules({ deny: ["read_file:.env"] }, POSIX);
      const policy = new Policy({ rules, workspace: new Workspace(dir) });
      expect(rules.foldCase).toBe(true);
      expect(policy.check(readFile, { file_path: ".ENV" }).action).toBe("deny");
    },
  );

  test("a case-sensitive project keeps the case of path rules", () => {
    const rules = new Rules({ deny: ["read_file:.env"], foldCase: false }, POSIX);
    // без workspace проба не идёт, свёртка остаётся выключенной
    const policy = new Policy({ rules, yolo: true });
    expect(rules.foldCase).toBe(false);
    expect(policy.check(readFile, { file_path: ".ENV" }).action).toBe("allow");
  });

  test("child policy keeps folding (foldCase given)", () => {
    const rules = new Rules({ deny: ["read_file:.env"], foldCase: true }, POSIX);
    const policy = new Policy({ rules, workspace: new Workspace(dir) });
    expect(policy.child().check(readFile, { file_path: ".ENV" }).action).toBe("deny");
  });

  test.skipIf(!FS_FOLDS_CASE)("child policy keeps folding (real filesystem)", () => {
    const policy = new Policy({
      rules: new Rules({ deny: ["read_file:.env"] }, POSIX),
      workspace: new Workspace(dir),
    });
    expect(policy.child().check(readFile, { file_path: ".ENV" }).action).toBe("deny");
  });

  test("fold case ignores unicode normalization form", () => {
    const rules = new Rules({ deny: [`read_file:${NFC_CAFE}`], foldCase: true }, POSIX);
    expect(rules.match("read_file", { file_path: NFD_CAFE })).toBe("deny");
    expect(rules.match("read_file", { file_path: NFD_CAFE_UPPER })).toBe("deny");
  });

  test("without fold case normalization form is kept", () => {
    const rules = new Rules({ deny: [`read_file:${NFC_CAFE}`] }, POSIX);
    expect(rules.match("read_file", { file_path: NFD_CAFE })).toBeNull();
  });

  test.skipIf(!FS_UNIFIES_NFD)("deny holds for NFD name on real filesystem", () => {
    writeFileSync(join(dir, NFC_CAFE), "x");
    const policy = new Policy({
      rules: new Rules({ deny: [`read_file:${NFC_CAFE}`] }, POSIX),
      workspace: new Workspace(dir),
    });
    expect(policy.check(readFile, { file_path: NFD_CAFE }).action).toBe("deny");
    expect(policy.check(readFile, { file_path: NFD_CAFE_UPPER }).action).toBe("deny");
  });
});
