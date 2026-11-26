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
