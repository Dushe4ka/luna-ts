import { describe, expect, test } from "bun:test";
import {
  allowForm,
  CommandParts,
  programName,
  roughSplit,
  roughSubjects,
  splitCommand,
} from "@luna/core";
import { loadFixture } from "./fixtures/policy/load.ts";

interface Parts {
  commands: string[];
  subjects: string[];
  elevated: string[];
}
interface Row {
  command: string;
  windows: boolean;
  ansi_c: boolean;
  parts: Parts | null;
  rough: string[];
  rough_complete: boolean;
}
interface Word {
  word: string;
  windows: boolean;
  program_name: string;
  allow_form: string;
}

const fixture = await loadFixture<{ rows: Row[]; words: Word[] }>("split");
const POSIX = { windows: false };
const WINDOWS = { windows: true };

describe("splitCommand matches Python split_command", () => {
  // commands/subjects/elevated в Python — списки с порядком (append + `not in`): сравниваем точно
  test(`all ${fixture.rows.length} rows`, () => {
    const bad: unknown[] = [];
    for (const row of fixture.rows) {
      const platform = { windows: row.windows };
      const parts = splitCommand(row.command, { ansiC: row.ansi_c, platform });
      const got = parts && {
        commands: parts.commands,
        subjects: parts.subjects,
        elevated: parts.elevated,
      };
      if (JSON.stringify(got) !== JSON.stringify(row.parts)) {
        bad.push({
          command: row.command,
          windows: row.windows,
          ansiC: row.ansi_c,
          want: row.parts,
          got,
        });
      }
    }
    expect(fixture.rows.length).toBeGreaterThan(0);
    expect(bad.slice(0, 10)).toEqual([]);
  });

  // `texts` в Python rough_split — set: порядок обхода зависит от хеш-сида, поэтому
  // `rough` сравнивается как множество, `complete` — точно
  test("roughSplit: same pieces (as a set) and the same completeness", () => {
    const bad: unknown[] = [];
    for (const row of fixture.rows.filter((r) => r.ansi_c)) {
      const { pieces, complete } = roughSplit(row.command, { windows: row.windows });
      const want = new Set(row.rough);
      const same =
        complete === row.rough_complete &&
        pieces.length === row.rough.length &&
        pieces.every((p) => want.has(p));
      if (!same) {
        bad.push({ command: row.command, windows: row.windows, want: row.rough, got: pieces });
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
  });

  test("programName and allowForm", () => {
    const bad: unknown[] = [];
    for (const w of fixture.words) {
      const platform = { windows: w.windows };
      const got = {
        program_name: programName(w.word, platform),
        allow_form: allowForm(w.word, platform),
      };
      if (got.program_name !== w.program_name || got.allow_form !== w.allow_form) {
        bad.push({ word: w.word, windows: w.windows, want: w, got });
      }
    }
    expect(fixture.words.length).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
});

describe("shellsplit regressions (Python test_policy*.py)", () => {
  test("posix keeps case-sensitive program names", () => {
    // на Linux/macOS `RM` — другая программа; срезается только путь
    expect(programName("/usr/bin/rm", POSIX)).toBe("rm");
    expect(programName("RM", POSIX)).toBe("RM");
  });

  test("program name on windows", () => {
    expect(programName("C:/Git/usr/bin/RM.EXE", WINDOWS)).toBe("rm");
    expect(programName("npm.cmd", WINDOWS)).toBe("npm");
  });

  test("rough overflow fails closed", () => {
    // Python правит _MAX_ROUGH_CUTS = 2; здесь бюджет 512 исчерпывается честно
    // цели разные: одинаковые срезы дедуплицируются и бюджет не тратят
    const targets = Array.from({ length: 40 }, (_, i) => `>a${i} `).join("");
    const line = `echo ${targets}>'c d' x <<'E'$""`;
    expect(splitCommand(line, { platform: POSIX })).toBeNull();
    expect(roughSplit(line, POSIX).complete).toBe(false);
  });

  test("long unparseable line fails closed", () => {
    const line = `echo ${"x ".repeat(3000)}'`;
    expect(splitCommand(line, { platform: POSIX })).toBeNull();
    expect(roughSplit(line, POSIX).complete).toBe(false);
    // короткая непарсящаяся строка — сетка остаётся полной
    expect(roughSplit("echo x '", POSIX).complete).toBe(true);
  });

  test("separators, substitutions and shell payloads are all visible", () => {
    const parts = splitCommand("cd x && bash -c 'rm -rf y' ; echo $(touch PWNED) `id`", {
      platform: POSIX,
    });
    expect(parts?.commands).toEqual([
      "cd x",
      "rm -rf y",
      "echo $(touch PWNED) `id`",
      "touch PWNED",
      "id",
    ]);
    expect(parts?.firstProgram).toBe("cd");
  });

  test("privilege prefixes and injecting variables are elevated", () => {
    expect(splitCommand("sudo -u root git status", { platform: POSIX })?.elevated).toEqual([
      "git status",
    ]);
    expect(splitCommand("LD_PRELOAD=evil.so git status", { platform: POSIX })?.elevated).toEqual([
      "git status",
    ]);
    expect(splitCommand("X=1 git status", { platform: POSIX })?.elevated).toEqual([]);
  });

  test("unbalanced quoting and here-doc tricks never parse", () => {
    for (const line of ["echo 'x", "echo $(x", "cat <<'E'$\"\"\nE\ntouch PWNED", "cat <<E"]) {
      expect(splitCommand(line, { platform: POSIX })).toBeNull();
    }
    // при этом квото-слепая сетка видит `touch`
    expect(roughSubjects("cat <<'E'$\"\"\nE\ntouch PWNED", POSIX)).toContain("touch PWNED");
  });

  test("$'...' differs between bash and POSIX sh", () => {
    // bash: строка не закрыта — None; sh: `touch` спрятан в кавычках — одно слово
    const line = "echo $'a\\'' ; touch PWNED ; echo '";
    expect(splitCommand(line, { platform: POSIX })).toBeNull();
    expect(splitCommand(line, { ansiC: false, platform: POSIX })?.commands).toEqual([
      "echo $a\\ ; touch PWNED ; echo ",
    ]);
  });

  test("firstProgram of an empty line is null", () => {
    expect(new CommandParts().firstProgram).toBeNull();
    expect(splitCommand("  ", { platform: POSIX })?.firstProgram).toBeNull();
  });
});

describe("Unicode classes follow Python 3.12 (Unicode 15), not the JS engine", () => {
  test("a Unicode 16 digit is not a redirection fd (Python \\d)", () => {
    // U+16D70 — цифра Kirat Rai (Unicode 16): для Python `\d` это не цифра
    expect(splitCommand("\u{16D70}>f rm x", { platform: POSIX })?.commands).toEqual([
      "\u{16D70}>f rm x",
    ]);
    // а Unicode 15 цифры (`𝟎𝟏`, U+1D7CE) — да
    expect(splitCommand("\u{1D7CE}\u{1D7CF}>f rm x", { platform: POSIX })?.commands).toEqual([
      "rm x",
    ]);
  });

  test("Windows program names lower-case like Python str.lower()", () => {
    // U+1C89 получила строчную пару в Unicode 16; Python 3.12 её не меняет
    expect(programName("AᲉ.EXE", WINDOWS)).toBe("aᲉ");
    expect(programName("ΑΣᲉ.exe", WINDOWS)).toBe("αςᲉ");
    expect(programName("ΑΣ.EXE", WINDOWS)).toBe("ασ");
  });
});

describe("the splitter stays linear on long model-written lines", () => {
  const N = 100_000;
  /** Формы строк длины ~`n`: в каждой раньше было квадратичное или экспоненциальное место. */
  const shapes: Record<string, (n: number) => string> = {
    spaces: (n) => `echo a${" ".repeat(n)}b`,
    tabs: (n) => `echo a${"\t".repeat(n)}b`,
    nbsp: (n) => `echo a${"\u00a0".repeat(n)}b`,
    semicolons: (n) => `echo a${";".repeat(n)}b`,
    pipes: (n) => `echo a${"|".repeat(n)}b`,
    continuations: (n) => `echo a${"\\\n".repeat(n / 2)}b`,
    quotes: (n) => `echo ${"'a'".repeat(Math.floor(n / 3))}`,
    openQuote: (n) => `echo "${"a".repeat(n)}`,
    substitutions: (n) => `echo ${"$(".repeat(n / 2)}`,
    braces: (n) => `echo ${"${".repeat(n / 2)}`,
    backticks: (n) => `echo ${"`".repeat(n)}`,
    redirections: (n) => `echo ${">".repeat(n)} x`,
    spacedRedirections: (n) => `echo ${"> ".repeat(n / 2)}x`,
    redirectionTargets: (n) =>
      `echo ${Array.from({ length: n / 8 }, (_, i) => `>a${i} `).join("")}x`,
    leadingRedirections: (n) => `${Array.from({ length: n / 8 }, (_, i) => `>a${i} `).join("")}x`,
    digits: (n) => `echo ${"1".repeat(n)} x`,
    word: (n) => `echo ${"a".repeat(n)}`,
    assignments: (n) => `${"X=1 ".repeat(n / 4)}ls`,
    distinctCommands: (n) => Array.from({ length: Math.floor(n / 7) }, (_, i) => `a${i}`).join(";"),
    hereDocDelimiter: (n) => `cat <<${"a".repeat(n)}$\n`,
    hereDocDelimiterShort: () => `cat <<${"a".repeat(45)}$\n`,
  };
  // Худшая форма (512 срезов по ~100k символов) занимает ~0.5 с (Python — ~0.9 с), прежние
  // квадратичные/экспоненциальные места — десятки секунд и больше. Абсолютный порог на
  // медленном раннере Windows не держался (3015 мс при пороге 3000), поэтому время строки
  // длины N сравнивается и со временем строки длины N/10 на той же машине: линейный разбор
  // медленнее в ~10 раз, квадратичный — в ~100. Тест падает, только если превышены оба порога.
  const BOUND_MS = 3000;
  const RATIO = 30;
  const timed = (fn: () => unknown): number => {
    const start = performance.now();
    fn();
    return performance.now() - start;
  };
  const linear = (run: (line: string) => unknown, shape: (n: number) => string) => {
    const big = shape(N);
    const small = shape(N / 10);
    const tBig = timed(() => run(big));
    if (tBig < BOUND_MS) return;
    // форма постоянной длины (`hereDocDelimiterShort`): отношение бессмысленно, порог — абсолютный
    if (big === small) {
      expect(tBig).toBeLessThan(BOUND_MS);
      return;
    }
    const tSmall = timed(() => run(small));
    expect(tBig).toBeLessThan(RATIO * tSmall);
  };
  for (const [name, shape] of Object.entries(shapes)) {
    test(
      name,
      () => {
        linear((line) => splitCommand(line, { platform: POSIX }), shape);
        linear((line) => roughSplit(line, POSIX), shape);
      },
      { timeout: 10 * BOUND_MS },
    );
  }
});
