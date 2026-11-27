#!/usr/bin/env bash
# Смоук собранного бинарника в недоверенной папке: `.env` и `bunfig.toml` из cwd не должны
# ни выполнить код до проверки доверия, ни подменить `LUNA_DB` / `LUNA_YOLO`.
# Использование: scripts/ci/smoke-untrusted.sh [путь к бинарнику, по умолчанию dist/luna]
set -euo pipefail

bin="$(cd "$(dirname "${1:-dist/luna}")" && pwd)/$(basename "${1:-dist/luna}")"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/home" "$tmp/cfg" "$tmp/proj"
proj="$tmp/proj"
marker="$tmp/preload-ran"

# путь mktemp без кавычек и `\` — годится как строка JS (bash 3.2 на macOS без ${var@Q})
printf 'require("node:fs").writeFileSync("%s", "ran");\n' "$marker" >"$proj/evil.js"
printf 'preload = ["./evil.js"]\n' >"$proj/bunfig.toml"
printf 'LUNA_DB=%s\nLUNA_YOLO=1\n' "$tmp/planted.db" >"$proj/.env"
printf '[model\nbroken = = 1\n' >"$proj/.luna.toml"
# подложенная база, где папка уже «доверена»: через `.env` она обошла бы проверку
planted="$tmp/planted.db"
real_proj="$(cd "$proj" && pwd -P)"
bun -e '
const { Database } = require("bun:sqlite");
const db = new Database(process.argv[1], { create: true });
db.run("CREATE TABLE luna_projects(path TEXT PRIMARY KEY, trusted_at REAL, last_opened REAL NOT NULL)");
db.query("INSERT INTO luna_projects VALUES (?, 1, 1)").run(process.argv[2]);
db.close();
' "$planted" "$real_proj"
before="$(cksum <"$planted")"

fail() {
  echo "smoke-untrusted: FAIL: $*" >&2
  exit 1
}

for args in "--version" "run hi"; do
  set +e
  # shellcheck disable=SC2086
  err="$(cd "$proj" && env -i PATH="/usr/bin:/bin" HOME="$tmp/home" \
    XDG_CONFIG_HOME="$tmp/cfg" "$bin" $args 2>&1 >/dev/null </dev/null)"
  code=$?
  set -e
  [[ -e "$marker" ]] && fail "bunfig.toml preload ran ($args)"
  [[ "$(cksum <"$planted")" == "$before" ]] || fail ".env redirected LUNA_DB ($args)"
  [[ -e "$planted-wal" || -e "$planted-shm" ]] && fail ".env redirected LUNA_DB ($args)"
  if [[ "$args" == "run hi" ]]; then
    expected='luna: this folder is not trusted yet; open it once with `luna` and confirm'
    [[ "$code" == 1 ]] || fail "exit code $code, want 1"
    [[ "$err" == "$expected" ]] || fail "stderr: $err"
    [[ -e "$tmp/cfg/luna/luna.db" ]] || fail "the trust index is not in the user config dir"
  fi
done
echo "smoke-untrusted: ok"
