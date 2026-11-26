"""Выгружает ответы Python-версии Luna для дифференциальных тестов luna-ts.

Запуск (из luna-ts):
    uv run --project ~/Desktop/MyProjects/Обучение/Luna_pi \
        python scripts/python/export_policy_fixtures.py ~/Desktop/MyProjects/Обучение/Luna_pi
"""

from __future__ import annotations

import ast
import contextlib
import fnmatch
import itertools
import json
import random
import shlex
import sys
import unicodedata
from pathlib import Path

PY = Path(sys.argv[1]).expanduser()
OUT = Path(__file__).resolve().parents[2] / "packages/core/test/fixtures/policy"
TESTS = PY / "packages/luna-core/tests"

from luna_core import policy as P  # noqa: E402
from luna_core import shell as S  # noqa: E402
from luna_core import shellsplit as SS  # noqa: E402

TOKS = ["$'", "'", "\\", '"', "\\'", "#", "`", "a", "$(", ")", "${", "}", "\n"]
TAILS = ["", "'", "$'", '"', "\\'", "#'", "`"]
EXTRA = ["a", " ", ";", "&&", "|", "&", "(", "<<E\n", "\nE\n", "2>&1", ">f", "sudo ",
         "env X=1 ", "bash -c ", "eval ", "$(touch PWNED)", "rm -rf x"]


@contextlib.contextmanager
def windows(flag: bool):
    old = S.IS_WINDOWS
    S.IS_WINDOWS = flag
    try:
        yield
    finally:
        S.IS_WINDOWS = old


def test_strings() -> list[str]:
    out: list[str] = []
    for name in ("test_policy.py", "test_policy_case.py", "test_policy_windows.py", "test_shell.py"):
        tree = ast.parse((TESTS / name).read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                if 0 < len(node.value) <= 400 and node.value not in out:
                    out.append(node.value)
    return out


def corpus2() -> list[str]:
    out = []
    for size in (1, 2):
        for combo in itertools.product(TOKS, repeat=size):
            for tail in TAILS:
                out.append("echo " + "".join(combo) + " ; touch PWNED ; echo " + tail)
    return out


def seeded() -> list[str]:
    out = []
    for seed in range(1, 16):
        rnd = random.Random(seed)
        for _ in range(100):
            parts = [rnd.choice(TOKS + EXTRA) for _ in range(rnd.randint(3, 8))]
            out.append("echo " + "".join(parts) + " ; touch PWNED ; echo " + rnd.choice(TAILS))
    return out


def parts_json(parts):
    if parts is None:
        return None
    return {"commands": parts.commands, "subjects": parts.subjects, "elevated": parts.elevated}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    commands = list(dict.fromkeys(test_strings() + corpus2() + seeded()))

    shlex_rows = []
    for text in commands:
        try:
            shlex_rows.append({"input": text, "out": shlex.split(text, comments=False, posix=True), "error": None})
        except ValueError as exc:
            shlex_rows.append({"input": text, "out": None, "error": str(exc)})
    (OUT / "shlex.json").write_text(json.dumps(shlex_rows, ensure_ascii=False, indent=0))

    names = ["a.py", "src/x.ts", ".env", ".ENV", "secrets/a.key", "a/[b].txt", "*", "x?y", "", "é", "rm", "RM.EXE"]
    patterns = ["*", "*.py", "src/*", "src/**", "[ab]*", "[!a]*", "[]]", "[!]]x", "x[", "?", "a/[b].txt",
                "a/[[]b].txt", "**/*", "rm *", ".env", "secrets/*", "[a-c]", "[c-a]", "[--0]", "\\*"]
    fn_rows = []
    for flag in (False, True):
        for name in names:
            for pattern in patterns:
                # fnmatch на Windows использует os.path.normcase; эмулируем ntpath
                import ntpath
                import posixpath
                norm = ntpath.normcase if flag else posixpath.normcase
                out = fnmatch.fnmatchcase(norm(name), norm(pattern))
                fn_rows.append({"name": name, "pattern": pattern, "windows": flag, "out": out})
        # fnmatchcase (без normcase) — отдельная пометка
    for name in names:
        for pattern in patterns:
            fn_rows.append({"name": name, "pattern": pattern, "windows": None, "out": fnmatch.fnmatchcase(name, pattern)})
    (OUT / "fnmatch.json").write_text(json.dumps(fn_rows, ensure_ascii=False, indent=0))

    split_rows, words = [], []
    for flag in (False, True):
        with windows(flag):
            for text in commands:
                rough, complete = SS.rough_split(text)
                for ansi in (True, False):
                    split_rows.append({
                        "command": text, "windows": flag, "ansi_c": ansi,
                        "parts": parts_json(SS.split_command(text, ansi_c=ansi)),
                        "rough": rough, "rough_complete": complete,
                    })
            for word in ["rm", "RM.EXE", "/bin/rm", "C:\\Git\\usr\\bin\\rm.exe", "C:/x/Rm.Cmd",
                         "./run.sh", "tool.bat", "a.b.exe", ".exe", "python3"]:
                words.append({"word": word, "windows": flag,
                              "program_name": SS.program_name(word), "allow_form": SS.allow_form(word)})
    (OUT / "split.json").write_text(json.dumps({"rows": split_rows, "words": words}, ensure_ascii=False, indent=0))

    rule_sets = [
        {"allow": ["execute:echo *"]},
        {"allow": ["execute:echo *", "execute:cat *"]},
        {"deny": ["execute:touch *"]},
        {"deny": ["execute:rm *"], "ask": ["execute:git push *"]},
        {"allow": ["execute:pytest *", "execute:ls *"], "deny": ["execute:curl *"]},
        {"deny": ["write_file:.env", "fs:secrets/*"], "allow": ["write:src/**"]},
    ]
    paths = [".env", "src/../.env", "./.env", ".ENV", "secrets/a.key", "secrets\\a.key", "src/x.ts",
             "*", "a/[b].txt", unicodedata.normalize("NFC", "é.txt"), unicodedata.normalize("NFD", "é.txt")]
    rule_rows = []
    for flag in (False, True):
        with windows(flag):
            for spec in rule_sets:
                for fold in (False, True):
                    rules = P.Rules(allow=list(spec.get("allow", [])), deny=list(spec.get("deny", [])),
                                    ask=list(spec.get("ask", [])), fold_case=fold)
                    for text in commands:
                        args = {"command": text}
                        rule_rows.append({
                            "rules": {**spec, "fold_case": fold}, "windows": flag, "tool": "execute", "args": args,
                            "match": rules.match("execute", args),
                            "suggest_rule": P.suggest_rule("execute", args),
                            "suggest_rules": list(P.suggest_rules("execute", args, rules)),
                            "is_shell_syntax": P.is_shell_syntax(text),
                        })
                    for tool in ("write_file", "read_file", "delete"):
                        for path in paths:
                            args = {"file_path": path}
                            rule_rows.append({
                                "rules": {**spec, "fold_case": fold}, "windows": flag, "tool": tool, "args": args,
                                "match": rules.match(tool, args),
                                "suggest_rule": P.suggest_rule(tool, args),
                                "suggest_rules": list(P.suggest_rules(tool, args, rules)),
                            })
    (OUT / "rules.json").write_text(json.dumps(rule_rows, ensure_ascii=False, indent=0))
    print(f"commands={len(commands)} shlex={len(shlex_rows)} split={len(split_rows)} rules={len(rule_rows)}")


if __name__ == "__main__":
    main()
