"""Генерирует packages/core/src/policy/unicode-py.ts — Unicode-классы Python для shellsplit.

Python `re` (`\\d`, `\\s`, `\\w`), `str.lower()` и `str.casefold()` следуют своей версии Unicode, движок JS — своей;
для паритета берём наборы прямо из Python.

Запуск (из luna-ts):
    uv run --project ~/Desktop/MyProjects/Обучение/Luna_pi \
        python scripts/python/gen_unicode_py.py
"""

from __future__ import annotations

import json
import re
import sys
import unicodedata
from pathlib import Path

OUT = Path(__file__).resolve().parents[2] / "packages/core/src/policy/unicode-py.ts"
CODE_POINTS = [c for c in range(sys.maxunicode + 1) if not 0xD800 <= c <= 0xDFFF]


def ranges(points: list[int]) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for c in points:
        if out and out[-1][1] == c - 1:
            out[-1] = (out[-1][0], c)
        else:
            out.append((c, c))
    return out


def regex_class(points: list[int]) -> str:
    parts = []
    for lo, hi in ranges(points):
        parts.append(
            f"\\\\u{{{lo:x}}}" if lo == hi else f"\\\\u{{{lo:x}}}-\\\\u{{{hi:x}}}"
        )
    return "".join(parts)


def main() -> None:
    digits = [c for c in CODE_POINTS if re.fullmatch(r"\d", chr(c))]
    spaces = [c for c in CODE_POINTS if chr(c).isspace()]
    assert spaces == [c for c in CODE_POINTS if re.fullmatch(r"\s", chr(c))]
    unassigned = [c for c in CODE_POINTS if unicodedata.category(chr(c)) == "Cn"]
    words = [c for c in CODE_POINTS if re.fullmatch(r"\w", chr(c))]
    folds = [(c, chr(c).casefold()) for c in CODE_POINTS if chr(c).casefold() != chr(c)]
    assert all("," not in chr(c) + f for c, f in folds)
    fold_text = json.dumps(",".join(chr(c) + f for c, f in folds), ensure_ascii=True)
    version = sys.version.split()[0]
    OUT.write_text(
        "// Сгенерировано scripts/python/gen_unicode_py.py — не править вручную.\n"
        f"// Python {version}, Unicode {unicodedata.unidata_version}:\n"
        "//   uv run --project ~/Desktop/MyProjects/Обучение/Luna_pi \\\n"
        "//       python scripts/python/gen_unicode_py.py\n\n"
        f"/** Содержимое класса `[...]` (флаг `u`) для Python `\\d`: {len(digits)} кодовых точек. */\n"
        f'export const PY_DIGIT =\n  "{regex_class(digits)}";\n\n'
        f"/** Содержимое класса `[...]` (флаг `u`) для Python `\\s` / `str.isspace()`. */\n"
        f'export const PY_SPACE =\n  "{regex_class(spaces)}";\n\n'
        f"/** Кодовые точки, не назначенные в Unicode Python: `str.lower()` их не меняет. */\n"
        f'export const PY_UNASSIGNED =\n  "{regex_class(unassigned)}";\n\n'
        f"/** Содержимое класса `[...]` (флаг `u`) для Python `\\w` (`str.isalnum()` или `_`). */\n"
        f'export const PY_WORD =\n  "{regex_class(words)}";\n\n'
        "/**\n"
        f" * Python `str.casefold()` по кодовым точкам ({len(folds)} шт.): записи через `,`, в каждой\n"
        " * первая кодовая точка — исходный символ, остальное — его свёртка.\n"
        " */\n"
        f"export const PY_CASEFOLD =\n  {fold_text};\n",
        encoding="utf-8",
    )
    print(
        f"{OUT}: digits={len(digits)} spaces={len(spaces)} unassigned={len(unassigned)}"
        f" words={len(words)} folds={len(folds)}"
    )


if __name__ == "__main__":
    main()
