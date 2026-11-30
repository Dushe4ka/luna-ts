"""Выгружает эталон PyYAML для frontmatter скилов (дифференциальный тест luna-ts).

Файл packages/core/test/fixtures/skills-yaml.json:
  loads: [{text, meta}] — ``meta`` из Python ``parse_frontmatter(text)[0]`` (кодирование ниже;
         ``{"python_error": "ValueError"}`` — Python падает, luna-ts отдаёт ``{}``);
  dumps: [{description, ts, py}] — ``ts``: frontmatter, который пишет luna-ts
         (``pyYamlDump({name, description})``), ``py``: что из него читает PyYAML ``safe_load``
         (``None``, если не читает). Тест требует ``py == description`` и неизменный ``ts``.

Значения: str/bool/None/конечные числа — как есть; inf/nan — {"float": "inf"|"-inf"|"nan"};
date/datetime — {"date": true}; ключи словаря — str() с true/false и "" для None, как в JS.

Запуск (из luna-ts):
    uv run --project ~/Desktop/MyProjects/Обучение/Luna_pi \
        python scripts/python/export_skills_yaml_fixtures.py
"""

from __future__ import annotations

import datetime
import json
import math
import subprocess
import sys
from pathlib import Path

import yaml
from luna_core.skills import parse_frontmatter

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "packages/core/test/fixtures/skills-yaml.json"

SCALARS = [
    "=", "<<", "y", "n", "Y", "N", "yes", "No", "ON", "oFF", "True", "FALSE", "~", "",
    "null", "Null", "NULL", "1:30", "190:20:30", "0b101", "010", "0x1F", "1_000", "1__0",
    "+1", "-0", ".inf", "-.Inf", ".NaN", "1e3", "1.5e3", "1.5e+3", "12e03", "1.", "0.", "-.5",
    ".5", "1_0.5", "0o17", "2024-01-01", "2024-1-1 10:00:00", "2024-01-01T10:00:00Z",
    "2024-1-1", "2024-01-01 10:00:00.", "2024-01-01t10:00:00.5 +03:00", "2024-1-1 1:00:00Z",
    "2024-13-45", "2024-02-30", "2024-01-01 25:00:00",
    "!foo x", "!!python/object:os.system x", "&a x", "*a", "a #b", "x]", "--- x", "...",
    "'q'", '"d"', "|", ">", "it's", "ünï 日本",
]
KEYS = ["y", "n", "yes", "no", "on", "1", "~", "1:30"]

DESCRIPTIONS = [
    'Fix CI: "ruff" + tests # always', "=", "<<", "y", "n", "Y", "N", "yes", "No", "ON",
    "off", "true", "False", "~", "null", "NULL", "1:30", "190:20:30", "0b101", "010", "0x1F",
    "1_000", "+1", "-0", ".inf", "-.Inf", ".NaN", "1e3", "1.5e+3", "1.", "-.5", ".5",
    "1_0.5", "0o17", "2024-01-01", "2024-1-1 10:00:00", "2024-01-01T10:00:00Z",
    "!foo", "&a", "*a", "@x", "`x", "%x", "? x", "?x", "- a", "-", ":x", "a: b", "a :b",
    "a #b", "a#b", "#x", "[x", "{x", "x]", ",x", "|", ">", "--- x", "---", "...", "  lead",
    "trail  ", "'q'", '"d"', "it's: x", "ünïcødé ✓ 日本", "tab\there", "a\tb c",
    "\ufeffbom", "x" * 300, "a\u00a0b", "C:\\path\\x", "100%", "a, b", "{}", "[]",
]


def enc(value: object) -> object:
    if isinstance(value, bool) or value is None or isinstance(value, (str, int)):
        return value
    if isinstance(value, float):
        if math.isnan(value):
            return {"float": "nan"}
        if math.isinf(value):
            return {"float": "inf" if value > 0 else "-inf"}
        return value
    if isinstance(value, (datetime.date, datetime.datetime)):
        return {"date": True}
    if isinstance(value, list):
        return [enc(v) for v in value]
    if isinstance(value, dict):
        return {key(k): enc(v) for k, v in value.items()}
    raise TypeError(type(value))


def key(k: object) -> str:
    if k is True:
        return "true"
    if k is False:
        return "false"
    if k is None:
        return ""  # JS: ключ `null` становится пустой строкой
    return str(k)


def meta_of(text: str) -> object:
    """``parse_frontmatter(text)[0]``; ``ValueError`` конструктора (несуществующая дата)
    Python не ловит — помечается ``{"python_error": "ValueError"}``, luna-ts ждёт ``{}``."""
    try:
        return enc(parse_frontmatter(text)[0])
    except ValueError:
        return {"python_error": "ValueError"}


def ts_dumps(descriptions: list[str]) -> list[str]:
    script = (
        'import { pyYamlDump } from "./packages/core/src/util/pyyaml.ts";'
        "const ds = JSON.parse(await Bun.stdin.text());"
        'console.log(JSON.stringify(ds.map((d) => pyYamlDump({ name: "n", description: d }))));'
    )
    out = subprocess.run(
        ["bun", "-e", script],
        cwd=ROOT,
        input=json.dumps(descriptions),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    return json.loads(out.stdout)


def main() -> None:
    loads = []
    for s in SCALARS:
        texts = [f"---\nname: x\ndescription: {s}\n---\nB\n"]
        loads.extend({"text": t, "meta": meta_of(t)} for t in texts)
    for k in KEYS:
        t = f"---\n{k}: v\nname: {k}\ndescription: d\n---\nB\n"
        loads.append({"text": t, "meta": meta_of(t)})
    for t in (
        "---\nbase: &b {name: x, description: d}\nm:\n  <<: *b\n  extra: 1\nname: x\n"
        "description: d\n---\nB\n",
        "---\nname: x\nname: y\ndescription: d\n---\nB\n",
        "---\nname: x\ndescription: d\n---\n---\nB\n",
        "---\n[x\n---\nB\n",
    ):
        loads.append({"text": t, "meta": meta_of(t)})
    dumps = []
    for d, ts in zip(DESCRIPTIONS, ts_dumps(DESCRIPTIONS), strict=True):
        try:
            py = yaml.safe_load(ts).get("description")
        except yaml.YAMLError:
            py = None
        dumps.append({"description": d, "ts": ts, "py": enc(py)})
    OUT.write_text(json.dumps({"loads": loads, "dumps": dumps}, ensure_ascii=False, indent=2))
    # форма файла — как у остального репозитория (иначе `biome check` в `bun run check`)
    subprocess.run(["bunx", "biome", "format", "--write", str(OUT)], cwd=ROOT, check=True)
    bad = [x["description"] for x in dumps if x["py"] != x["description"]]
    print(f"wrote {OUT} ({len(loads)} loads, {len(dumps)} dumps); not round-tripping: {bad}")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
