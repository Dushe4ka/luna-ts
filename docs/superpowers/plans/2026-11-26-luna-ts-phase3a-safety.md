# Фаза 3a: безопасность — правила, разбор shell, undo, доверие — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Luna в TS решает про каждый вызов инструмента так же строго, как Python-версия:
правила `allow/ask/deny` с разбором `execute` по сегментам shell, plan mode, якоря правок,
подтверждения `approve/edit/reject/always`, откат хода `/undo`/`/redo` на git-снимках и
доверие к папке проекта.

**Architecture:** Новый модуль `packages/core/src/policy/` (порты `fnmatch` и `shlex.split`,
`shellsplit`, `rules`, `policy`) переносится **один к одному** с Python и проверяется
**дифференциально**: скрипт на Python-версии один раз выгружает её ответы на большом корпусе
строк в JSON-фикстуры, TS обязан совпасть с ними байт-в-байт. Поверх этого — перенос
регрессионных тестов Python и fuzz против настоящего `/bin/sh`. Undo-журнал —
`packages/core/src/undo.ts` на `git` через `platform/process.ts`. Цикл агента получает
`Policy` + `Approver` + `UndoJournal` вместо временного `authorize` фазы 1. Доверие к
папке — таблица в `luna.db` и вопрос в `luna run`.

**Tech Stack:** Bun 1.4.2, TypeScript 7 strict, zod 4.6.7, smol-toml 1.9.1 (проверка
файлов правил), git (снимки undo), `/bin/sh` (только в fuzz-тестах), Python-версия (только
для однократной выгрузки фикстур).

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md` — раздел «Фаза 3» и
«Что переносим как есть» (правила, якоря, undo). Фаза 3 разделена на два плана: **3a** (этот,
безопасность) и **3b** (контекст: системный промпт, компакция, память, скилы, хуки,
песочница Docker, format/diagnose/verify, роли в цикле). Причина — объём: Python-код фазы
≈4 тыс. строк и ≈4 тыс. строк тестов.

Поведенческая спецификация — Python-версия `~/Desktop/MyProjects/Обучение/Luna_pi`
(пути ниже — `PY/…` относительно неё, только чтение).

## Global Constraints

- Рабочий каталог — `~/Desktop/MyProjects/Обучение/luna-ts`, ветка `feat/phase-3a-safety`.
  `PATH="$HOME/.bun/bin:$PATH"` перед командами bun.
- TS: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`; `bun run check`
  (tsc + biome + bun test) зелёный после каждой задачи.
- **Правила не ослабляются ради языка** (спека): `shellsplit` и `policy` переносятся 1:1
  со всеми регрессионными тестами обходов; любое расхождение с Python-фикстурами — ошибка
  TS, а не повод поправить фикстуру. «Непарсящееся никогда не auto-allow», битый файл
  правил — fail closed, catch-all и runner-правила не сохраняются.
- Платформа передаётся явно (`{ windows: boolean }`, по умолчанию
  `process.platform === "win32"`), без глобальных переключателей: Windows-поведение
  тестируется на любой ОС (как `monkeypatch IS_WINDOWS` в Python).
- Процессы (`git`, `/bin/sh`) — только через `packages/core/src/platform/process.ts`
  (тест-страж `guard.test.ts`).
- Тесты не ходят в сеть, не читают реальный `~/.config/luna`, используют временные каталоги
  и временный `XDG_CONFIG_HOME`.
- Ошибки — `LunaError`/`ToolError` с понятным текстом; `switch` по union — с `assertNever`.
- Тексты, которые видит модель или пользователь (вердикты, заметки undo), — дословно как в
  Python (тесты сверяют подстроки).
- Зависимости — точные версии.

## Review Focus

1. **Строка, которую `/bin/sh` выполнит иначе, чем видит разбор.** Любая команда, где
   `sh` запускает `touch`, должна попасть под `deny execute:touch *` и никогда не пройти
   `allow execute:echo *`. Тест — fuzz (задача 6) на исчерпывающем корпусе Python и 15
   сидах случайных строк.
2. **Путь, записанный иначе** (`src/../.env`, `./.env`, `.ENV` на macOS, NFD-имя,
   `secrets\a.key` на Windows), не обходит `deny` на `.env`. Тесты — задача 5 (перенос
   `test_policy.py`, `test_policy_case.py`, `test_policy_windows.py`).
3. **Undo не трогает чужое.** Файл, изменённый пользователем после хода или вне Luna во
   время хода, не откатывается и называется в заметке; байты (CRLF, бинарные) и
   `core.autocrlf` не портят восстановление. Тесты — задача 7.
4. **Отмена во время подтверждения** не запускает ни одного вызова из пачки; «всегда» на
   составной команде сохраняет правило на каждую программу, а на опасной — ни одного.
   Тесты — задача 8.
5. **Чужая папка.** `luna run` в недоверенной папке не загружает её `.luna.toml`/
   `.luna/permissions.toml` и не запускает модель, пока пользователь не подтвердил доверие;
   без TTY — отказ с понятным текстом. Тест — задача 9.

---

## Карта файлов

| Файл | Ответственность | Задача |
|---|---|---|
| `scripts/python/export_policy_fixtures.py` | однократная выгрузка ответов Python в JSON | 1 |
| `packages/core/test/fixtures/policy/*.json` | фикстуры (в git) | 1 |
| `packages/core/src/policy/platform.ts` | `PolicyPlatform`, `DEFAULT_PLATFORM` | 2 |
| `packages/core/src/policy/fnmatch.ts` | порт Python `fnmatch` | 2 |
| `packages/core/src/policy/shlex.ts` | порт `shlex.split(posix=True)` | 2 |
| `packages/core/src/policy/shellsplit.ts` | порт `shellsplit.py` | 3 |
| `packages/core/src/policy/rules.ts` | `Rules`, загрузка/дописывание файлов, безопасность правил, подсказки | 4 |
| `packages/core/src/policy/policy.ts` | `Policy`, `AnchorTracker`, `Verdict`, `ApprovalDecision` | 5 |
| `packages/core/test/policy-*.test.ts` | parity + перенос тестов | 2–5 |
| `packages/core/test/fuzz-sh.test.ts` | fuzz против `/bin/sh` | 6 |
| `packages/core/src/platform/filelock.ts` | межпроцессный lock (перенос из `apps/luna`) + async-вариант | 7 |
| `packages/core/src/undo.ts` | `UndoJournal`, `gcUndo` | 7 |
| `packages/core/src/loop.ts` | политика, подтверждения, undo в цикле | 8 |
| `packages/core/src/store/projects.ts` | `ProjectIndex` (доверие) в `luna.db` | 9 |
| `apps/luna/src/cli.ts`, `README.md`, `AGENTS.md` | доверие, правила, yolo в `luna run` | 9 |

---

### Task 1: Выгрузка эталонных ответов Python-версии

**Files:**
- Create: `scripts/python/export_policy_fixtures.py`,
  `packages/core/test/fixtures/policy/{shlex,fnmatch,split,rules}.json`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/{shellsplit,policy,shell}.py`,
  `PY/packages/luna-core/tests/test_policy*.py` (откуда берутся строки корпуса)

**Interfaces:**
- Produces (формат фикстур, его читают задачи 2–5):
  - `shlex.json`: `[{ "input": str, "out": [str] | null, "error": str | null }]`
  - `fnmatch.json`: `[{ "name": str, "pattern": str, "windows": bool, "out": bool }]`
  - `split.json`: `[{ "command": str, "windows": bool, "ansi_c": bool,
     "parts": { "commands": [str], "subjects": [str], "elevated": [str] } | null,
     "rough": [str], "rough_complete": bool }]`
    плюс `"program_name"`/`"allow_form"`: `[{ "word": str, "windows": bool, "out": str }]`
  - `rules.json`: `[{ "rules": {"allow":[...],"deny":[...],"ask":[...],"fold_case":bool},
     "windows": bool, "tool": str, "args": {...}, "match": "allow"|"ask"|"deny"|null,
     "suggest_rule": str, "suggest_rules": [str], "is_shell_syntax"?: bool }]`

Корпус (детерминированный, без случайности вне сидов):
1. Каждая строковая константа из `@pytest.mark.parametrize` и литералы команд/путей из
   `test_policy.py`, `test_policy_case.py`, `test_policy_windows.py`, `test_shell.py`
   (собрать AST-разбором этих файлов: все `ast.Constant` типа `str`, длина ≤ 400).
2. Исчерпывающий `_corpus(2)` из `test_policy.py` (те же `_TOKS`/`_TAILS`).
3. 15 сидов (`random.Random(seed)`, seed 1..15) × 200 строк: склейка 3–8 токенов из
   `_TOKS + ["a", " ", ";", "&&", "|", "&", "(", "<<E\n", "\nE\n", "2>&1", ">f", "sudo ",
   "env X=1 ", "bash -c ", "eval ", "$(touch PWNED)", "rm -rf x"]` + хвост из `_TAILS`.
Скрипт запускается на macOS или Linux (не Windows): там Python `fnmatch` чувствителен к
регистру, что и фиксируется (`globIgnoresCase: false` в parity-тестах задачи 4).
Каждая строка прогоняется на обеих платформах (`windows` false/true через подмену
`luna_core.shell.IS_WINDOWS`, а также `luna_core.shellsplit._shell.IS_WINDOWS` и
`luna_core.policy._shell.IS_WINDOWS`) и для `split_command` — с `ansi_c` true/false.

Наборы правил для `rules.json`: `{allow:["execute:echo *"]}`,
`{allow:["execute:echo *","execute:cat *"]}`, `{deny:["execute:touch *"]}`,
`{deny:["execute:rm *"], ask:["execute:git push *"]}`,
`{allow:["execute:pytest *","execute:ls *"], deny:["execute:curl *"]}`,
`{deny:["write_file:.env","fs:secrets/*"], allow:["write:src/**"]}` (+ `fold_case` true/false)
× корпус команд (`tool:"execute"`) и × список путей
(`[".env","src/../.env","./.env",".ENV","secrets/a.key","secrets\\a.key","src/x.ts","*", "a/[b].txt", "é.txt" (NFC), "é.txt" (NFD)]`
для `write_file`/`read_file`/`delete`).

- [ ] **Step 1: Ветка**

```bash
cd ~/Desktop/MyProjects/Обучение/luna-ts && git checkout -b feat/phase-3a-safety
```

- [ ] **Step 2: Скрипт**

`scripts/python/export_policy_fixtures.py`:

```python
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
        for _ in range(200):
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
```

Примечания для исполнителя:
- Если `uv run --project … python` не находит пакет `luna_core`, использовать
  `cd PY && uv run python <абсолютный путь к скрипту> PY`. Python-репозиторий не менять.
- `windows()` подменяет `luna_core.shell.IS_WINDOWS`: модули `shellsplit`/`policy`
  читают его как `_shell.IS_WINDOWS` во время вызова — подмена действует. Проверить это на
  одной строке (`program_name("RM.EXE")` → `"rm"` при `True`).
- Размер фикстур: если `rules.json` > 15 МБ, уменьшить число seeded-строк до 100 на сид и
  записать это в отчёт; `indent=0` оставляет по строке на элемент.

- [ ] **Step 3: Запустить и проверить**

```bash
uv run --project ~/Desktop/MyProjects/Обучение/Luna_pi python scripts/python/export_policy_fixtures.py ~/Desktop/MyProjects/Обучение/Luna_pi
ls -la packages/core/test/fixtures/policy
```

Expected: четыре JSON-файла, строка `commands=… shlex=… split=… rules=…`.

- [ ] **Step 4: Исключить фикстуры из biome**

В `biome.json` добавить `packages/core/test/fixtures/policy/**` в исключения (как
`python-wire.json` фазы 1).

- [ ] **Step 5: Commit**

```bash
git add scripts/python/export_policy_fixtures.py packages/core/test/fixtures/policy biome.json
git commit -m "test(policy): Python reference fixtures for shell splitting and rules"
```

---

### Task 2: `fnmatch`, `shlex.split`, платформа

**Files:**
- Create: `packages/core/src/policy/platform.ts`, `packages/core/src/policy/fnmatch.ts`,
  `packages/core/src/policy/shlex.ts`, `packages/core/test/policy-primitives.test.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**
- Produces:
  - `interface PolicyPlatform { readonly windows: boolean; readonly globIgnoresCase?: boolean }`,
    `DEFAULT_PLATFORM: PolicyPlatform = { windows: process.platform === "win32" }`.
    `windows` — Windows-правила разбора (имена программ, `\\` в путях, runners);
    `globIgnoresCase` — как Python `fnmatch.fnmatch` сравнивает регистр: в Python это
    зависит от **реальной** ОС (`os.path.normcase`), а не от подменённого `IS_WINDOWS`.
    По умолчанию `globIgnoresCase = process.platform === "win32"`.
  - `fnmatchcase(name: string, pattern: string): boolean` — Python `fnmatch.fnmatchcase`
  - `fnmatch(name: string, pattern: string, platform?: PolicyPlatform): boolean` —
    Python `fnmatch.fnmatch` (на Windows `ntpath.normcase`: нижний регистр, `/` → `\`)
  - `class ShlexError extends Error`; `shlexSplit(text: string): string[]` —
    `shlex.split(text, comments=False, posix=True)`, ошибки с текстами Python
    (`"No closing quotation"`, `"No escaped character"`)

- [ ] **Step 1: Падающий parity-тест**

`packages/core/test/policy-primitives.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { fnmatch, fnmatchcase, ShlexError, shlexSplit } from "@luna/core";
import fnRows from "./fixtures/policy/fnmatch.json";
import shlexRows from "./fixtures/policy/shlex.json";

describe("shlexSplit matches Python shlex.split(posix=True)", () => {
  test(`all ${shlexRows.length} corpus lines`, () => {
    const bad: unknown[] = [];
    for (const row of shlexRows as Array<{ input: string; out: string[] | null; error: string | null }>) {
      let out: string[] | null = null;
      let error: string | null = null;
      try {
        out = shlexSplit(row.input);
      } catch (err) {
        if (!(err instanceof ShlexError)) throw err;
        error = err.message;
      }
      if (JSON.stringify(out) !== JSON.stringify(row.out) || error !== row.error) {
        bad.push({ input: row.input, want: row.out ?? row.error, got: out ?? error });
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });
});

describe("fnmatch matches Python", () => {
  test("fnmatch with normcase and fnmatchcase", () => {
    const bad: unknown[] = [];
    for (const row of fnRows as Array<{ name: string; pattern: string; windows: boolean | null; out: boolean }>) {
      const got =
        row.windows === null
          ? fnmatchcase(row.name, row.pattern)
          : fnmatch(row.name, row.pattern, { windows: row.windows, globIgnoresCase: row.windows });
      if (got !== row.out) bad.push(row);
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });
});
```

Если TS-конфиг не разрешает импорт JSON — `resolveJsonModule` включён в фазе 1.

Run: `bun test packages/core/test/policy-primitives.test.ts` — Expected: FAIL (нет экспортов).

- [ ] **Step 2: Реализация**

`packages/core/src/policy/platform.ts`:

```ts
/** На какой ОС проверяются правила. Явный параметр вместо глобального флага. */
export interface PolicyPlatform {
  /** Windows-правила разбора: имена программ без `.exe`, `\\` как разделитель, runners. */
  readonly windows: boolean;
  /** `fnmatch` без учёта регистра (Python: `os.path.normcase` реальной ОС). */
  readonly globIgnoresCase?: boolean;
}

export const globIgnoresCase = (p: PolicyPlatform): boolean =>
  p.globIgnoresCase ?? process.platform === "win32";

export const DEFAULT_PLATFORM: PolicyPlatform = Object.freeze({
  windows: process.platform === "win32",
});
```

`packages/core/src/policy/shlex.ts`:

```ts
/** Ошибка разбора с текстом Python `shlex` (`ValueError`). */
export class ShlexError extends Error {
  override name = "ShlexError";
}

const WHITESPACE = " \t\r\n";

/** `shlex.split(text, comments=False, posix=True)`: слова shell с POSIX-кавычками. */
export function shlexSplit(text: string): string[] {
  const out: string[] = [];
  let token: string | null = null;
  let state: "ws" | "word" | "single" | "double" = "ws";
  for (let i = 0; i < text.length; ) {
    const ch = text[i] as string;
    if (state === "single") {
      if (ch === "'") state = "word";
      else token += ch;
      i++;
      continue;
    }
    if (state === "double") {
      if (ch === '"') {
        state = "word";
        i++;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= text.length) throw new ShlexError("No escaped character");
        const next = text[i + 1] as string;
        // в двойных кавычках `\` экранирует только `"` и сам `\`
        token += next === '"' || next === "\\" ? next : ch + next;
        i += 2;
        continue;
      }
      token += ch;
      i++;
      continue;
    }
    if (WHITESPACE.includes(ch)) {
      if (state === "word" && token !== null) out.push(token);
      token = null;
      state = "ws";
      i++;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= text.length) throw new ShlexError("No escaped character");
      token = (token ?? "") + (text[i + 1] as string);
      state = "word";
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      token = token ?? "";
      state = ch === "'" ? "single" : "double";
      i++;
      continue;
    }
    token = (token ?? "") + ch;
    state = "word";
    i++;
  }
  if (state === "single" || state === "double") throw new ShlexError("No closing quotation");
  if (token !== null) out.push(token);
  return out;
}
```

`packages/core/src/policy/fnmatch.ts`:

```ts
import { DEFAULT_PLATFORM, globIgnoresCase, type PolicyPlatform } from "./platform.ts";

const cache = new Map<string, RegExp>();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Python `fnmatch.translate` (3.12): `*`, `?`, `[seq]`, `[!seq]`, незакрытая `[` — литерал. */
function translate(pat: string): string {
  let res = "";
  let i = 0;
  const n = pat.length;
  while (i < n) {
    const c = pat[i++] as string;
    if (c === "*") {
      if (!res.endsWith(".*")) res += ".*";
    } else if (c === "?") {
      res += ".";
    } else if (c === "[") {
      let j = i;
      if (j < n && pat[j] === "!") j++;
      if (j < n && pat[j] === "]") j++;
      while (j < n && pat[j] !== "]") j++;
      if (j >= n) {
        res += "\\[";
        continue;
      }
      let stuff = pat.slice(i, j);
      i = j + 1;
      if (!stuff.includes("-")) {
        stuff = stuff.replaceAll("\\", "\\\\");
      } else {
        // диапазоны: пустые (`c-a`) выбрасываются, как в Python 3.12
        const chunks: string[] = [];
        let start = 0;
        let k = stuff.startsWith("!") ? 2 : 1;
        for (;;) {
          const idx = stuff.indexOf("-", k);
          if (idx < 0) break;
          chunks.push(stuff.slice(start, idx));
          start = idx + 1;
          k = idx + 3;
        }
        const last = stuff.slice(start);
        if (last) chunks.push(last);
        else chunks[chunks.length - 1] = `${chunks.at(-1) ?? ""}-`;
        for (let m = chunks.length - 1; m > 0; m--) {
          const a = chunks[m - 1] as string;
          const b = chunks[m] as string;
          if ((a.at(-1) ?? "") > (b[0] ?? "")) {
            chunks[m - 1] = a.slice(0, -1) + b.slice(1);
            chunks.splice(m, 1);
          }
        }
        stuff = chunks.map((s) => s.replaceAll("\\", "\\\\").replaceAll("-", "\\-")).join("-");
      }
      stuff = stuff.replace(/([&~|])/g, "\\$1");
      if (!stuff) res += "(?!)";
      else if (stuff === "!") res += ".";
      else {
        if (stuff[0] === "!") stuff = `^${stuff.slice(1)}`;
        else if (stuff[0] === "^" || stuff[0] === "[") stuff = `\\${stuff}`;
        res += `[${stuff}]`;
      }
    } else {
      res += escapeRe(c);
    }
  }
  return `^(?:${res})$`;
}

export function fnmatchcase(name: string, pattern: string): boolean {
  let re = cache.get(pattern);
  if (!re) {
    // без флага `u`: экранирование `\&`/`\~` внутри класса в u-режиме — синтаксическая ошибка
    re = new RegExp(translate(pattern), "s");
    if (cache.size > 1024) cache.clear();
    cache.set(pattern, re);
  }
  return re.test(name);
}

/** Python `fnmatch.fnmatch`: при `globIgnoresCase` обе стороны через `ntpath.normcase`. */
export function fnmatch(name: string, pattern: string, platform: PolicyPlatform = DEFAULT_PLATFORM): boolean {
  if (!globIgnoresCase(platform)) return fnmatchcase(name, pattern);
  const norm = (s: string) => s.toLowerCase().replaceAll("/", "\\");
  return fnmatchcase(norm(name), norm(pattern));
}
```

Ветка диапазонов `translate` переписана с CPython 3.12 `fnmatch._translate`
(`Lib/fnmatch.py`); её точное поведение — по фикстурам. Если parity-тест расходится на
строках с `-` в `[...]`, сверить с исходником CPython (`python3 -c "import inspect, fnmatch;
print(inspect.getsource(fnmatch))"`) и повторить алгоритм дословно. Регулярное выражение
без флага `u`, поэтому `?` в паттерне сопоставляется с одной UTF-16-единицей, а не с
кодовой точкой: для символов вне BMP (эмодзи) поведение расходится с Python — записать это
в отчёт, если parity по фикстурам при этом зелёный (в корпусе таких имён нет).

`index.ts`: экспортировать `platform.ts`, `fnmatch.ts`, `shlex.ts`.

- [ ] **Step 3: Прогнать** — `bun test packages/core/test/policy-primitives.test.ts`, затем
  `bun run check`. Expected: PASS, расхождений 0.

- [ ] **Step 4: Commit**

```bash
git add -A packages/core
git commit -m "feat(policy): fnmatch and shlex.split ports with Python parity tests"
```

---

### Task 3: `shellsplit`

**Files:**
- Create: `packages/core/src/policy/shellsplit.ts`, `packages/core/test/policy-shellsplit.test.ts`
- Modify: `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/shellsplit.py` (589 строк) —
  **переносится 1:1**, функция в функцию, с теми же константами (`_PREFIXES`,
  `_PREFIX_POSITIONAL`, `_LEADING`, `_SHELLS`, `_ELEVATING_PREFIXES`, `_INJECTING_VAR`,
  `_REDIRECT`, `_DELIMITER`, `_ROUGH_SPLITS`, `_REDIRECT_OP`, `_SIMPLE_LEADING_REDIRECTS`,
  `_MAX_ROUGH_CUTS = 512`, `_MAX_UNPARSEABLE = 4096`, `_MAX_DEPTH = 8`, `_WIN_EXTENSIONS`,
  `_ANSI_ESCAPES`).

**Interfaces:**
- Consumes: `shlexSplit`, `ShlexError`, `PolicyPlatform`, `DEFAULT_PLATFORM`.
- Produces:
  - `class CommandParts { commands: string[]; subjects: string[]; elevated: string[]; get firstProgram(): string | null }`
  - `splitCommand(command: string, opts?: { ansiC?: boolean; platform?: PolicyPlatform }): CommandParts | null`
  - `roughSplit(command: string, platform?: PolicyPlatform): { pieces: string[]; complete: boolean }`
  - `roughSubjects(command, platform?) : string[]`
  - `programName(word: string, platform?: PolicyPlatform): string`
  - `allowForm(word: string, platform?: PolicyPlatform): string`

Правила переноса (Python → TS):
- `_Unparseable` — внутренний класс исключения; `splitCommand` ловит его и `ShlexError`
  и возвращает `null`, как Python (`shlex.split` бросает `ValueError` → `_Unparseable`).
- `shlex.quote(value)` в `_scan` (для `$'...'`) — портировать `shlex.quote` дословно:
  пустая строка → `''`; если нет небезопасных символов (`/[^\w@%+=:,./-]/` с флагом `u`
  — Python `\w` юникодный) → как есть; иначе `'` + `value.replaceAll("'", "'\"'\"'")` + `'`.
- `str.isspace()` → `/\s/u`-проверка символа (Python считает пробелами и `\x1c`–`\x1f`;
  добавить их явно: `/[\s\x1c-\x1f]/u`).
- `text.translate({ord(c): None for c in "'\"\\"})` → `replace(/['"\\]/g, "")`.
- `re.split` с группами нет — Python-паттерны `_ROUGH_SPLITS` без групп, `String.split(regex)`
  ведёт себя так же. `re.finditer(r"\s+", …)` → `matchAll(/\s+/g)`.
- Порядок элементов в `subjects`/`commands` и дедупликация (`not in`) — как в Python:
  фикстуры сравнивают массивы целиком.
- Множество `texts = {command, command.replace("\\\n", "")}` в Python — `set`, порядок
  обхода которого зависит от хеша. Для parity порядок `rough` не важен: тест сравнивает
  `rough` **как множество**, а `complete` — точно. Записать это в тесте.

- [ ] **Step 1: Падающий parity-тест**

`packages/core/test/policy-shellsplit.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { allowForm, programName, roughSplit, splitCommand } from "@luna/core";
import fixture from "./fixtures/policy/split.json";

interface Row {
  command: string;
  windows: boolean;
  ansi_c: boolean;
  parts: { commands: string[]; subjects: string[]; elevated: string[] } | null;
  rough: string[];
  rough_complete: boolean;
}
const rows = (fixture as { rows: Row[] }).rows;
const words = (fixture as { words: Array<{ word: string; windows: boolean; program_name: string; allow_form: string }> }).words;

describe("splitCommand matches Python split_command", () => {
  test(`all ${rows.length} rows`, () => {
    const bad: unknown[] = [];
    for (const row of rows) {
      const platform = { windows: row.windows };
      const parts = splitCommand(row.command, { ansiC: row.ansi_c, platform });
      const got = parts && { commands: parts.commands, subjects: parts.subjects, elevated: parts.elevated };
      if (JSON.stringify(got) !== JSON.stringify(row.parts)) bad.push({ row, got });
    }
    expect(bad.slice(0, 3)).toEqual([]);
  });

  test("roughSplit: same pieces (as a set) and the same completeness", () => {
    const bad: unknown[] = [];
    for (const row of rows.filter((r) => r.ansi_c)) {
      const { pieces, complete } = roughSplit(row.command, { windows: row.windows });
      const same =
        complete === row.rough_complete &&
        pieces.length === row.rough.length &&
        new Set(pieces).size === new Set([...pieces, ...row.rough]).size;
      if (!same) bad.push({ command: row.command, windows: row.windows, got: { pieces, complete }, want: row });
    }
    expect(bad.slice(0, 3)).toEqual([]);
  });

  test("programName and allowForm", () => {
    for (const w of words) {
      expect(programName(w.word, { windows: w.windows })).toBe(w.program_name);
      expect(allowForm(w.word, { windows: w.windows })).toBe(w.allow_form);
    }
  });
});
```

Run — Expected: FAIL.

- [ ] **Step 2: Реализация** — перенос `shellsplit.py` по правилам выше. Каждая функция
  Python — функция TS с тем же именем в camelCase и тем же docstring (по-русски, кратко).

- [ ] **Step 3: Прогнать** — parity-тест 0 расхождений; `bun run check`.

- [ ] **Step 4: Commit** — `feat(policy): shell line splitter ported from Python (parity-tested)`.

---

### Task 4: `Rules`: сопоставление, файлы правил, безопасные правила, подсказки

**Files:**
- Create: `packages/core/src/policy/rules.ts`, `packages/core/test/policy-rules.test.ts`
- Modify: `packages/core/package.json` (+ `"smol-toml": "1.9.1"`), `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/policy.py` строки 1–455 (всё до
  `class Decision`): `_relpath`, `_subject`, `_tool_matches`, `_fold_program`, `_fold_path`,
  `case_insensitive_fs`, `Rules`, `RulesFileError`, `_read`, `append_rule`,
  `_permissions_block`, `_splice_permissions`, `_toml_str`, `RUNNER_PROGRAMS`,
  `WINDOWS_RUNNERS`, `UnsafeRule`, `check_rule_safe`, `_matches_everything`, `_glob_escape`,
  `is_shell_syntax`, `_program_rule`, `suggest_rules`, `suggest_rule`.

**Interfaces:**
- Produces:
  - `MUTATING_FILE_TOOLS`, `DEFAULT_APPROVAL` (`ReadonlySet<string>`), `RUNNER_PROGRAMS`, `WINDOWS_RUNNERS`
  - `class Rules { allow: string[]; deny: string[]; ask: string[]; foldCase: boolean; constructor(init?: Partial<…>, platform?: PolicyPlatform); match(tool: string, args: Record<string, unknown>): "allow" | "ask" | "deny" | null; hitAllow(tool, subject): boolean; static load(paths: string[], platform?): Rules }`
  - `class RulesFileError extends LunaError`, `class UnsafeRule extends LunaError`
  - `appendRule(path: string, rule: string, kind?: "allow" | "deny" | "ask"): string`
  - `checkRuleSafe(rule: string, platform?): void`
  - `suggestRule(tool, args, platform?): string`; `suggestRules(tool, args, rules?: Rules, platform?): string[]`
  - `isShellSyntax(simple: string): boolean`
  - `caseInsensitiveFs(root: string): boolean` (проба временным файлом; ошибка → `true`)
  - `relPath(raw: string, platform?): string` (порт `_relpath`: `posixpath.normpath` +
    `lstrip("/")`; на Windows `\` → `/`)

Правила переноса:
- `fnmatch(subject, pattern)` в `_hit` → `fnmatch(subject, pattern, this.platform)`
  (регистр — по `globIgnoresCase`, см. задачу 2);
  `fnmatchcase(_fold_path(...))` → `fnmatchcase`. `_fold_path` = `normalize("NFC")` +
  Python `casefold()`: в JS `toLowerCase()` + замена `ß`→`ss`, `ẞ`→`ss`, `ς`→`σ`
  (полный casefold не нужен — сверка по фикстурам `rules.json`).
- `posixpath.normpath`: `""` → `"."`; схлопнуть `//`, `.`, `..` (с сохранением ведущих
  `..` для относительных); ведущий `/` сохраняется (затем `lstrip("/")` в `_relpath`).
  Портировать алгоритм CPython дословно.
- `tomllib` → `smol-toml` `parse`; сообщения `RulesFileError` и `ValueError` из
  `append_rule` — дословно Python (`ValueError` → `LunaError`).
- Загрузка правил из `config.toml`: таблица `[permissions]` или (для `permissions.toml`)
  ключи верхнего уровня — как `data.get("permissions", data)`.

- [ ] **Step 1: Тесты.** `packages/core/test/policy-rules.test.ts`:
  1. parity по `rules.json` (полный код ниже);
  2. перенос **всех** тестов `PY/packages/luna-core/tests/test_policy.py`, которые не
     используют `Policy`/`AnchorTracker`/`Decision` (их — в задаче 5):
     `test_rules_deny_wins_then_ask_then_allow`, `test_rules_load_and_append`,
     `test_suggest_rule`, `test_deny_rule_matches_normalised_path`,
     `test_deny_rule_matches_command_with_leading_space`,
     `test_append_rule_preserves_other_tables`, `test_append_rule_escapes_control_characters`,
     `test_append_rule_raises_on_unparsable_file`,
     `test_append_rule_handles_a_permissions_header_with_a_comment`,
     `test_append_rule_refuses_a_splice_that_would_break_the_file`,
     `test_rules_load_fails_closed_on_a_broken_file`,
     `test_deny_matches_any_segment_of_a_compound_command`, `test_quoted_separators_do_not_split`,
     `test_allow_needs_every_segment_to_match`, `test_ask_matches_any_segment`,
     `test_unparseable_command_is_never_auto_allowed`,
     `test_suggested_rule_uses_the_first_segment_program`,
     `test_ansi_c_quoting_does_not_hide_a_command_from_allow`,
     `test_ansi_c_quoting_does_not_hide_a_command_from_deny`, `test_ansi_c_quoted_program_is_matched`,
     `test_here_doc_body_is_data_not_commands`, `test_keywords_paths_and_more_prefixes_hit_deny`,
     `test_basename_variant_is_not_used_for_allow`, `test_redirection_forms_are_not_separators`,
     `test_odd_here_doc_delimiters_are_never_auto_allowed`,
     `test_leading_redirections_do_not_hide_the_program`, `test_everyday_commands_stay_auto_allowed`,
     `test_suggested_rules_for_a_simple_call`, `test_fuzz_found_deny_bypasses`,
     `test_redirection_targets_with_spaces_do_not_hide_the_program`,
     `test_unsafe_execute_allow_rules_are_never_saved`, `test_safe_rules_still_save`,
     `test_rough_overflow_fails_closed`, `test_long_unparseable_line_fails_closed`,
     `test_allow_does_not_cover_privilege_prefixes_or_injecting_variables`,
     `test_harmless_prefixes_and_assignments_still_allow`,
     `test_deny_still_sees_through_privilege_prefixes`, `test_file_rules_escape_glob_characters`,
     `test_catch_all_file_rules_are_never_saved`, `test_pager_and_editor_variables_are_not_auto_allowed`,
     `test_suggested_rules_skip_shell_syntax`,
     `test_shell_syntax_words_do_not_stop_allow_rules_from_matching`
     — каждый со всеми его `parametrize`-строками, те же утверждения;
  3. из `test_policy_windows.py` — тесты без `Policy`: `test_program_name_on_windows`,
     `test_posix_keeps_case_sensitive_program_names`,
     `test_deny_pattern_with_exe_is_folded_on_windows`, `test_ask_pattern_with_exe_is_folded_on_windows`,
     `test_deny_pattern_with_exe_is_literal_on_posix`, `test_windows_runner_rules_are_refused_on_every_os`,
     `test_windows_runners_are_asked_about_when_execute_has_deny_rules`,
     `test_windows_runners_without_deny_rules_are_unchanged`, `test_windows_runner_rule_does_not_touch_posix`,
     `test_backslash_is_a_plain_character_on_posix`, `test_deny_rm_cannot_be_bypassed_on_windows`,
     `test_windows_runners_are_never_allowed`, `test_backslash_path_is_never_allowed`,
     `test_allow_keeps_the_path_so_a_local_script_is_not_the_real_tool`
     — Windows задаётся `{ windows: true }`, а не реальной ОС.
  `test_rough_overflow_fails_closed` в Python подменяет `_MAX_ROUGH_CUTS` через
  `monkeypatch`: в TS дать `roughSplit` необязательный параметр `limits?: { maxCuts?: number }`
  (только для тестов) или экспортировать константу как изменяемую через тестовый хелпер —
  выбрать первое.

  Parity-тест:

```ts
import { describe, expect, test } from "bun:test";
import { isShellSyntax, Rules, suggestRule, suggestRules } from "@luna/core";
import rows from "./fixtures/policy/rules.json";

interface Row {
  rules: { allow?: string[]; deny?: string[]; ask?: string[]; fold_case: boolean };
  windows: boolean;
  tool: string;
  args: Record<string, unknown>;
  match: "allow" | "ask" | "deny" | null;
  suggest_rule: string;
  suggest_rules: string[];
  is_shell_syntax?: boolean;
}

describe("Rules match Python", () => {
  test(`all ${(rows as Row[]).length} rows`, () => {
    const bad: unknown[] = [];
    for (const row of rows as Row[]) {
      // фикстуры выгружены на POSIX: Python fnmatch там чувствителен к регистру при любом IS_WINDOWS
      const platform = { windows: row.windows, globIgnoresCase: false };
      const rules = new Rules(
        {
          allow: [...(row.rules.allow ?? [])],
          deny: [...(row.rules.deny ?? [])],
          ask: [...(row.rules.ask ?? [])],
          foldCase: row.rules.fold_case,
        },
        platform,
      );
      const got = {
        match: rules.match(row.tool, row.args),
        suggest_rule: suggestRule(row.tool, row.args, platform),
        suggest_rules: suggestRules(row.tool, row.args, rules, platform),
        ...(row.is_shell_syntax === undefined ? {} : { is_shell_syntax: isShellSyntax(String(row.args.command)) }),
      };
      const want = {
        match: row.match,
        suggest_rule: row.suggest_rule,
        suggest_rules: row.suggest_rules,
        ...(row.is_shell_syntax === undefined ? {} : { is_shell_syntax: row.is_shell_syntax }),
      };
      if (JSON.stringify(got) !== JSON.stringify(want)) bad.push({ row, got });
    }
    expect(bad.slice(0, 3)).toEqual([]);
  });
});
```

- [ ] **Step 2: Реализация** — перенос по правилам выше.
- [ ] **Step 3: Прогнать** — `bun run check`, parity 0 расхождений.
- [ ] **Step 4: Commit** — `feat(policy): permission rules, rule files and safe-rule checks (parity with Python)`.

---

### Task 5: `Policy`, якоря, решения

**Files:**
- Create: `packages/core/src/policy/policy.ts`, `packages/core/test/policy.test.ts`,
  `packages/core/test/policy-case.test.ts`
- Modify: `packages/core/src/index.ts`
- Behaviour spec: `PY/…/policy.py` строки 455–670 (`Decision`, `Verdict`, `AnchorTracker`,
  `Policy`); `PY/packages/luna-core/tests/test_policy_case.py` (11 тестов);
  остаток `test_policy.py` (`test_decision_round_trip`, `test_policy_verdicts`,
  `test_plan_mode_refuses_mutations`, `test_always_rule_is_remembered_and_persisted`,
  `test_stale_anchor_blocks_edits`, `test_anchor_forget_under`,
  `test_policy_check_survives_an_invalid_path`, `test_compound_command_asks_instead_of_auto_allowing`,
  `test_here_docs_and_unparseable_lines_still_hit_deny_under_yolo`,
  `test_suggested_rules_cover_every_command_not_yet_allowed`,
  `test_no_multi_rule_always_when_a_command_has_no_safe_rule`,
  `test_many_redirections_still_hit_deny_under_yolo`);
  из `test_policy_windows.py` — `test_backslash_path_rule_still_matches_with_case_folding`,
  `test_windows_runner_ask_holds_in_yolo`.

**Interfaces:**
- Consumes: `Rules`, `suggestRule(s)`, `checkRuleSafe`, `caseInsensitiveFs`, `relPath`,
  `MUTATING_FILE_TOOLS`, `DEFAULT_APPROVAL`, `Workspace` (фаза 1: `resolve`, `rel`, `root`),
  `Tool` (`name`, `mutating`), `argsPreview`, `ApprovalRequest` (`@luna/protocol`).
- Produces:
  - `type ApprovalDecision = { type: "approve"; always?: string } | { type: "edit"; args: Record<string, unknown>; always?: string } | { type: "reject"; message?: string }`
  - `decisionFromWire(data: unknown): ApprovalDecision` (zod; неизвестный `type` →
    `LunaError("unknown decision type …")`), `decisionToWire(d): Record<string, unknown>`
  - `type Verdict = { action: "allow" } | { action: "deny"; message: string } | { action: "ask"; request: ApprovalRequest }`
    (`call_id` в `request` — пустая строка; цикл подставит свой)
  - `class AnchorTracker { constructor(root: string); remember(rel); check(rel): boolean; forget(rel); forgetUnder(rel) }`
  - `class Policy { constructor(opts: PolicyOptions); readonly rules: Rules; get planning(): boolean; check(tool: Tool, args): Verdict; after(name, args, ok: boolean): void; rememberAlways(rule: string): void; child(workspace?: Workspace): Policy }`
  - `interface PolicyOptions { rules?: Rules; approvalTools?: ReadonlySet<string>; yolo?: boolean; planMode?: boolean | (() => boolean); workspace?: Workspace; persistRule?: (rule: string) => void; anchors?: AnchorTracker; platform?: PolicyPlatform }`

Правила переноса: `OutsideWorkspace` в Python = `ToolError` вида `outside_workspace` фазы 1;
`InvalidPath`/NUL/OS-ошибка → `null` → вердикт `deny "invalid path: …"` (fail closed).
Хэш якоря — `Bun.CryptoHasher("sha256")` по байтам файла.

- [ ] **Step 1: Тесты** — перенос перечисленных Python-тестов со всеми `parametrize`.
  `case_insensitive_fs` пробует реальную ФС временного каталога: тесты, зависящие от
  регистра ФС, параметризовать через `foldCase` явно, а `test_case_insensitive_fs_probe_is_consistent` /
  `test_probe_leaves_no_files_behind` / `test_unwritable_root_fails_closed` — на реальной ФС
  (последний — POSIX only: `chmod 0o500`).
- [ ] **Step 2: Реализация.**
- [ ] **Step 3: Прогнать** — `bun run check`.
- [ ] **Step 4: Commit** — `feat(policy): Policy verdicts, plan mode, stale-edit anchors, decisions`.

---

### Task 6: Fuzz против `/bin/sh`

**Files:**
- Create: `packages/core/test/fuzz-sh.test.ts`
- Behaviour spec: `PY/packages/luna-core/tests/test_policy.py` строки 370–420 (`_corpus`,
  `_sh_creates_pwned`, три `test_fuzz_*`).

**Interfaces:**
- Consumes: `Rules`, `splitCommand`, `runArgv`, `toAbsPath`.

Приёмка спеки: «fuzz против `/bin/sh` — 0 расхождений на 15 сидах». Набор: исчерпывающие
корпуса Python (`corpus(3)` для allow, `corpus(2)` для deny и парсера) **плюс** 15 сидов ×
300 случайных строк (свой детерминированный ГПСЧ — `mulberry32(seed)`), токены — как
`TOKS + EXTRA` задачи 1.

- [ ] **Step 1: Тест**

```ts
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Rules, runArgv, splitCommand, toAbsPath } from "@luna/core";

const HAS_SH = process.platform !== "win32" && existsSync("/bin/sh");
const TOKS = ["$'", "'", "\\", '"', "\\'", "#", "`", "a", "$(", ")", "${", "}", "\n"];
const TAILS = ["", "'", "$'", '"', "\\'", "#'", "`"];
const EXTRA = ["a", " ", ";", "&&", "|", "&", "(", "<<E\n", "\nE\n", "2>&1", ">f", "sudo ", "env X=1 ", "bash -c ", "eval ", "$(touch PWNED)", "rm -rf x"];

function corpus(maxLen: number): string[] {
  const out: string[] = [];
  const rec = (prefix: string, left: number) => {
    if (prefix) for (const tail of TAILS) out.push(`echo ${prefix} ; touch PWNED ; echo ${tail}`);
    if (left === 0) return;
    for (const t of TOKS) rec(prefix + t, left - 1);
  };
  rec("", maxLen);
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seeded(seed: number, count: number): string[] {
  const rnd = mulberry32(seed);
  const pool = [...TOKS, ...EXTRA];
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)] as T;
  return Array.from({ length: count }, () => {
    const n = 3 + Math.floor(rnd() * 6);
    const body = Array.from({ length: n }, () => pick(pool)).join("");
    return `echo ${body} ; touch PWNED ; echo ${pick(TAILS)}`;
  });
}

/** Запускает строки в `/bin/sh` параллельно (по своему каталогу на строку). */
async function runsTouch(commands: string[]): Promise<Set<string>> {
  const root = mkdtempSync(join(tmpdir(), "luna-fuzz-"));
  const hits = new Set<string>();
  try {
    let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= commands.length) return;
        const dir = join(root, String(i));
        await Bun.write(join(dir, ".keep"), "");
        await runArgv(["/bin/sh", "-c", commands[i] as string], { cwd: toAbsPath(dir), timeoutMs: 5000 });
        if (existsSync(join(dir, "PWNED"))) hits.add(commands[i] as string);
      }
    };
    await Promise.all(Array.from({ length: 16 }, worker));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return hits;
}

const ALLOW_ECHO = new Rules({ allow: ["execute:echo *"] });
const DENY_TOUCH = new Rules({ deny: ["execute:touch *"] });
const seededAll = Array.from({ length: 15 }, (_, s) => seeded(s + 1, 300)).flat();

describe.skipIf(!HAS_SH)("fuzz against /bin/sh", () => {
  test("allow never approves a line that runs touch", async () => {
    const lines = [...corpus(3), ...seededAll].filter((c) => ALLOW_ECHO.match("execute", { command: c }) === "allow");
    expect([...(await runsTouch(lines))]).toEqual([]);
  }, 600_000);

  test("deny catches every line that runs touch", async () => {
    const lines = [...corpus(2), ...seededAll].filter((c) => DENY_TOUCH.match("execute", { command: c }) !== "deny");
    expect([...(await runsTouch(lines))]).toEqual([]);
  }, 600_000);

  test("the parser alone sees every command sh runs (or gives up)", async () => {
    const sees = (c: string) =>
      [splitCommand(c), splitCommand(c, { ansiC: false })].some((p) => p === null || p.commands.includes("touch PWNED"));
    const lines = [...corpus(2), ...seededAll].filter((c) => !sees(c));
    expect([...(await runsTouch(lines))]).toEqual([]);
  }, 600_000);
});
```

`/bin/sh` на macOS — `bash` в режиме sh, на Linux CI — `dash`: оба реальные цели.
Если прогон дольше 5 минут на машине разработчика — уменьшить параллелизм не нужно, а
`corpus(3)` оставить (это контракт Python); записать время в отчёт.

- [ ] **Step 2: Прогнать** — `bun test packages/core/test/fuzz-sh.test.ts`. Expected: PASS,
  0 утечек. Найденная утечка — дефект задач 3–4: исправить там (отдельный коммит
  `fix(policy): …` + регрессионный тест в `policy-rules.test.ts`), не ослабляя fuzz.
- [ ] **Step 3: Commit** — `test(policy): fuzz the splitter and rules against /bin/sh (15 seeds)`.

---

### Task 7: Межпроцессный lock в ядре и undo-журнал

**Files:**
- Create: `packages/core/src/platform/filelock.ts`, `packages/core/src/undo.ts`,
  `packages/core/test/undo.test.ts`, `packages/core/test/filelock.test.ts`
- Modify: `apps/luna/src/config/files.ts` (lock переезжает в ядро: `withFileLock`
  реэкспортируется оттуда, тесты `apps/luna/test/files.test.ts` остаются зелёными),
  `packages/core/src/platform/process.ts` (опция `stderr: "merge" | "discard"`),
  `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/undo.py` (614 строк, перенос 1:1),
  `PY/packages/luna-core/tests/test_undo.py` (23 теста — все).

**Interfaces:**
- Produces:
  - `filelock.ts`: `withFileLock<T>(lockPath, fn: () => T, opts?)` (перенесён без изменения
    поведения из `apps/luna/src/config/files.ts`) и **новый**
    `withFileLockAsync<T>(lockPath: string, fn: () => Promise<T>, opts?: { timeoutMs?: number; staleMs?: number; onTimeout?: (path: string) => Error }): Promise<T>`
    — внутри процесса очередь промисов на путь (параллельные вызовы ждут друг друга без
    блокировки event loop), между процессами — тот же lock-файл с pid+token, ожидание через
    `await sleep(25)` вместо `Atomics.wait`; `tryFileLock(lockPath): (() => void) | null`
    (неблокирующий захват для `gcUndo`).
  - `RunOptions.stderr?: "merge" | "discard"` (по умолчанию `"merge"`, как сейчас).
  - `undo.ts`: `interface UndoResult { turnId: string; note: string }`;
    `class UndoJournal { static open(root: AbsPath, sessionId: string): Promise<UndoJournal>; readonly isGit: boolean; depth(): Promise<number>; redoDepth(): Promise<number>; topTurn(): Promise<string | null>; topRedo(): Promise<string | null>; discardTop(): Promise<void>; beginTurn(turnId): Promise<void>; endTurn(turnId): Promise<void>; beforeWrite(turnId, rel): Promise<void>; noteCommand(turnId): Promise<void>; undo(): Promise<UndoResult | null>; redo(): Promise<UndoResult | null>; diff(): Promise<string> }`;
    `gcUndo(root: AbsPath, opts?: { keepDays?: number; keepMax?: number; keep?: string }): Promise<void>`

Правила переноса:
- Все вызовы `git` — `runArgv(["git", "-c", "core.autocrlf=false", "-c", "core.safecrlf=false", …], { cwd: root, timeoutMs: 30_000 (add -A: 60_000), env, stderr: "discard", maxOutput: 64 * 1024 * 1024 })`;
  ненулевой код → `null` (как `_git`). Для `git add -A` коды 0 и 1 — успех (см. docstring
  `_snapshot_tree`), временный индекс — `GIT_INDEX_FILE` во временном каталоге.
- `.luna/undo/<session>/journal.json`; запись — временный файл + `rename`; lock —
  `withFileLockAsync(<dir>/journal.lock, …)`.
- Пре-образы — base64 байтов; `difflib.unified_diff` для `diff()` в журнальном режиме —
  написать минимальный unified diff (LCS по строкам) с заголовками `a/<rel>`/`b/<rel>`;
  сверка с Python — по тексту теста (тест проверяет наличие строк `-old`/`+new`).
- `shutil.rmtree` → `rmSync(…, { recursive: true, force: true })`.
- `refs/luna/undo/<session>` — `update-ref`, удаление в `gcUndo` — `update-ref -d`.
- Тест `test_two_processes_share_one_journal_without_losing_updates` — второй процесс через
  `runArgv([process.execPath, <fixture.ts>, …])` (страж процессов).

- [ ] **Step 1: Тесты** — перенос всех 23 тестов `test_undo.py` + `filelock.test.ts`
  (async-lock: два параллельных `withFileLockAsync` в одном процессе выполняются по очереди;
  lock освобождается после исключения; между процессами — через фикстуру-писатель).
  Тесты, требующие git, пропускаются, если `git` не найден (`Bun.which("git")`).
- [ ] **Step 2: Реализация.**
- [ ] **Step 3: Прогнать** — `bun run check`.
- [ ] **Step 4: Commit** — два коммита: `refactor(core): file lock moves to the core, async variant`
  и `feat(undo): per-turn git shadow-tree and file-journal undo/redo`.

---

### Task 8: Политика, подтверждения и undo в цикле агента

**Files:**
- Modify: `packages/core/src/loop.ts`, `packages/core/test/loop.test.ts`, `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/loop.py` — `_prepare` (стр. 595–668),
  `_await_decision`, журнал undo (стр. 285–330, 361, 750–805);
  тесты `PY/packages/luna-core/tests/test_loop.py`: `test_tool_round_trip_without_approval_for_reads`,
  `test_approval_approve_edit_reject_and_always`, `test_deny_rule_is_an_error_result`,
  `test_run_sync_without_handler_rejects_approvals`, `test_cancel_during_approval_runs_nothing_from_the_batch`,
  `test_undo_after_a_turn_skips_a_file_the_user_edited_since`,
  `test_git_undo_leaves_a_file_edited_outside_luna_during_the_turn`,
  `test_git_undo_after_a_command_restores_and_names_its_files`,
  `test_always_allow_that_cannot_be_saved_still_runs_the_approved_call`,
  `test_always_on_a_compound_command_saves_every_rule`,
  `test_always_on_a_crafted_line_saves_no_catch_all_rule`,
  `test_always_on_an_elevated_line_says_it_will_keep_asking`.

**Interfaces:**
- Consumes: `Policy`, `Verdict`, `ApprovalDecision`, `UnsafeRule`, `splitCommand`,
  `UndoJournal`, `MUTATING_FILE_TOOLS`, `EventLog.append`.
- Produces (замена временного `authorize` фазы 1):
  - `type Approver = (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalDecision>`
  - `AgentOptions`: убрать `authorize`; добавить `policy: Policy` (обязателен),
    `approver?: Approver` (нет — любой `ask` отклоняется с текстом Python
    `"no approval handler"`), `undo?: UndoJournal`
  - экспорт `rejectAll: Approver` и `approveAll: Approver` (тесты/CLI)
  - `approveAll`/`readOnlyOnly` фазы 1 удаляются вместе с типом `Authorize`.

Поведение (порт `_prepare`):
1. `verdict = policy.check(tool, call.args)`; `deny` → результат-ошибка с `verdict.message`.
2. `ask` → `request = { ...verdict.request, call_id: call.id }`; событие
   `{ event: "approval_needed", value: { action_requests: [request] } }`; затем
   `await approver(request, signal)`. Отмена хода во время ожидания → ни один вызов этой
   пачки не запускается (результаты — «cancelled by the user»), ход завершается `cancelled`.
3. Решение пишется в журнал: `log.append(sessionId, "approval", { call_id, decision: decisionToWire(d) })`.
4. `always`: если равно `request.suggested_rule` и есть `suggested_rules` — сохранить каждое
   из них, иначе только `always`; `UnsafeRule` → событие `notice` `warn`
   `rule not saved: …`; иная ошибка → `notice` `warn`
   `could not save the rule '<rule>' (<err>); it applies for this session only`.
5. `always` на `execute` с `elevated` → `notice` `info` (текст Python дословно, по-русски).
6. `reject` → результат-ошибка `rejected by the user` (+ `: message`); `edit` → вызов с
   новыми аргументами.
7. После выполнения инструмента — `policy.after(name, args, ok)`.
8. Undo: в начале хода `undo.beginTurn(turnId)`; перед мутирующим файловым инструментом —
   `undo.beforeWrite(turnId, rel)`; перед `execute` или иным `mutating` — `undo.noteCommand(turnId)`;
   в конце хода (в т.ч. после отмены/ошибки, в `finally`) — `undo.endTurn(turnId)`. Ошибка
   журнала не валит ход: `notice` `warn` и продолжение (как Python).
9. Последовательность: решения по всем вызовам пачки собираются **до** запуска любого из
   них (как сейчас в фазе 1).

- [ ] **Step 1: Тесты** — перенос перечисленных Python-тестов на `FakeProvider` +
  `Policy` + сценарный `Approver`; существующие тесты `loop.test.ts`, использовавшие
  `authorize`, перевести на `policy` + `approver`.
- [ ] **Step 2: Реализация.**
- [ ] **Step 3: Прогнать** — `bun run check`.
- [ ] **Step 4: Commit** — `feat(loop): policy verdicts, approvals with always/edit, undo journal per turn`.

---

### Task 9: Доверие к папке, правила и yolo в `luna run`; документация

**Files:**
- Create: `packages/core/src/store/projects.ts`, `packages/core/test/projects.test.ts`
- Modify: `apps/luna/src/cli.ts`, `apps/luna/test/cli.test.ts`, `README.md`, `AGENTS.md`,
  `packages/core/src/index.ts`
- Behaviour spec: `PY/luna/core/projects.py`, `PY/luna/ui/trust.py` (`confirm_trust`,
  `ensure_trusted`, `REFUSED_MESSAGE`), `PY/tests/test_trust.py`, `PY/luna/core/agent.py`
  стр. 149–160 (файлы правил и `persist_rule`), `PY/luna/cli.py` `_run_run` (текст отказа).

**Interfaces:**
- Produces:
  - `class ProjectIndex { constructor(dbPath: string); isTrusted(path: AbsPath): boolean; trust(path: AbsPath): void; touch(path: AbsPath): void; close(): void }`
    — таблица `luna_projects(path TEXT PRIMARY KEY, trusted_at REAL, last_opened REAL NOT NULL)`
    в том же `luna.db`, ключ — `realpath`; ошибка БД → `isTrusted` = `false`.
  - CLI:
    - перед загрузкой конфига: `cwd` недоверенный → при TTY (stdin и stderr — терминал)
      вопрос `Доверять папке <абсолютный путь>? Luna сможет читать и менять файлы в ней. [y/N] `
      (`y`/`yes`/`д`/`да` — да; всё остальное, Ctrl+C, EOF — нет) и запись в индекс; без TTY —
      `luna: this folder is not trusted yet; open it once with \`luna\` and confirm` и код 1.
      Отказ — `REFUSED_MESSAGE` Python, код 1. **До доверия `.luna.toml` и
      `.luna/permissions.toml` не читаются.**
    - правила: `Rules.load([<configDir>/config.toml, <cwd>/.luna/permissions.toml])`;
      `RulesFileError` → `error: …`, код 1 (fail closed);
    - `Policy({ rules, yolo: config.yolo || --yes, workspace, persistRule: (r) => appendRule(<cwd>/.luna/permissions.toml, r) })`;
    - `approver`: `rejectAll` с текстом `<tool> needs approval; rerun with --yes to allow changes`
      (интерактивные подтверждения — REPL/TUI фаз 4–5);
    - `undo`: `UndoJournal.open(cwd, sessionId)` (снимки пишутся; команды `/undo`/`/redo` —
      фаза 4).
  - `CliDeps` получает `isTty?: boolean` и `ask?: (question: string) => Promise<string>` для тестов.

- [ ] **Step 1: Тесты** — перенос `test_trust.py` (ядро вопроса и индекса) в
  `projects.test.ts`/`cli.test.ts`; новые: недоверенная папка без TTY → код 1 и нет вызова
  провайдера, `.luna.toml` с битым TOML в недоверенной папке **не** читается (ошибки нет —
  отказ доверия раньше); доверенная — работает; `--yes` пропускает `ask`, но не `deny`;
  битый `.luna/permissions.toml` → код 1.
- [ ] **Step 2: Реализация.**
- [ ] **Step 3: Документация** — `README.md`: доверие к папке, файлы правил и формат
  `[permissions]` (`allow/ask/deny`, `<tool|group>:<pattern>`, группы `write`/`fs`), что
  делает `--yes` (= yolo: `deny` и `ask`-правила всё равно действуют), где лежат снимки undo.
  `AGENTS.md` — новые модули `policy/`, `undo.ts`, `store/projects.ts`, `platform/filelock.ts`.
- [ ] **Step 4: Прогнать** — `bun run check && bun run build`; вручную во временной папке
  без TTY: `./dist/luna run "hi" < /dev/null` → отказ доверия, код 1, без запроса к модели.
- [ ] **Step 5: Commit** — `feat(cli): folder trust, permission rules and yolo in luna run; docs`.

---

## Приёмка фазы 3a

1. `bun run check` зелёный; CI зелёный на ubuntu/macos/windows (fuzz — на ubuntu/macos).
2. Все регрессионные тесты обходов из `test_policy*.py` перенесены (список задач 4–5) и
   зелёные; parity с Python-фикстурами — 0 расхождений.
3. Fuzz против `/bin/sh`: 0 утечек на исчерпывающем корпусе и 15 сидах.
4. Механическая сверка: каждый файл «Карты файлов» существует, каждое имя из «Produces»
   экспортируется.

## Отложено в 3b и дальше

- Хуки `pre_tool`/`post_tool`/`turn_end`/`pre_compact`/`session_start` (между вердиктом и
  запуском — место в цикле оставлено), Docker-песочница, системный промпт, компакция по окну
  каталога, `remember`/`save_skill`, format/diagnose/verify, `ModelRoles.forTurn` в цикле — 3b.
- Интерактивные подтверждения, команды `/undo`/`/redo`/`/diff`, `/plan` — фаза 4.
- Переделка межпроцессного lock (гонка перехвата, грубый mtime) — фаза 4.
