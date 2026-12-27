#!/usr/bin/env bash
# Смоук OpenTUI в собранном бинарнике: `luna __tui-selfcheck` рисует кадр во внеэкранный буфер
# (без терминала, stdin пустой) и загружает темы. Падение означает, что `bun build --compile` не
# встроил нативную библиотеку OpenTUI, React-рендерер или встроенные TOML-темы (нужны все 6).
# Идёт на всех трёх ОС; на Windows — через bash CI,
# бинарник `dist/luna.exe` находится по пути без расширения.
# Использование: scripts/ci/smoke-tui.sh [путь к бинарнику, по умолчанию dist/luna]
set -euo pipefail

path="${1:-dist/luna}"
[[ ! -e "$path" && -e "$path.exe" ]] && path="$path.exe"
bin="$(cd "$(dirname "$path")" && pwd)/$(basename "$path")"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/home" "$tmp/cfg" "$tmp/state"

fail() {
  echo "smoke-tui: FAIL: $*" >&2
  exit 1
}

set +e
out="$(cd "$tmp" && HOME="$tmp/home" XDG_CONFIG_HOME="$tmp/cfg" XDG_STATE_HOME="$tmp/state" \
  "$bin" __tui-selfcheck </dev/null 2>"$tmp/err")"
code=$?
set -e
[[ "$code" == 0 ]] || fail "exit $code: $(cat "$tmp/err")"
[[ "$out" == "tui-selfcheck ok "*" themes=6" ]] || fail "stdout: $out; stderr: $(cat "$tmp/err")"
echo "smoke-tui: ok ($out)"

# Check the real entry point too. The selfcheck bypasses the first-run import graph.
case "$(uname -s)" in
  Linux|Darwin) python3 "$(dirname "$0")/smoke-setup.py" "$bin" ;;
esac
