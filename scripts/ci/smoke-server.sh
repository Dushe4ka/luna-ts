#!/usr/bin/env bash
# Смоук собранного бинарника через локальный сервер, без сети: `luna run` запускает фоновый
# `luna serve` во временных HOME/XDG, ход идёт к поддельному OpenAI-совместимому endpoint'у на
# 127.0.0.1 (свой провайдер `[provider.custom.mock]`). Проверяется: ответ и правка с `--yes`,
# отказ с подсказкой `--yes` без терминала, переиспользование того же сервера, сервер жив после
# выхода `luna run`.
# Использование: scripts/ci/smoke-server.sh [путь к бинарнику, по умолчанию dist/luna]
set -euo pipefail

bin="$(cd "$(dirname "${1:-dist/luna}")" && pwd)/$(basename "${1:-dist/luna}")"
tmp="$(mktemp -d)"
mock_pid=""
cleanup() {
  # фоновый сервер общий и `luna run` его не останавливает: смоук гасит его сам
  if [[ -f "$tmp/cfg/luna/server.json" ]]; then
    pid="$(bun -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).pid)' "$tmp/cfg/luna/server.json" 2>/dev/null || true)"
    [[ -n "$pid" ]] && kill "$pid" 2>/dev/null || true
  fi
  [[ -n "$mock_pid" ]] && kill "$mock_pid" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT
mkdir -p "$tmp/home" "$tmp/cfg/luna" "$tmp/state" "$tmp/proj"
proj="$(cd "$tmp/proj" && pwd -P)"

fail() {
  echo "smoke-server: FAIL: $*" >&2
  exit 1
}

# Поддельный chat/completions: без результата инструмента в истории — вызов write_file,
# с ним — текст «готово».
cat >"$tmp/mock.ts" <<'EOF'
const port = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as { messages: { role: string }[] };
    const answered = body.messages.some((m) => m.role === "tool");
    const delta = answered
      ? { content: "готово" }
      : {
          tool_calls: [
            {
              index: 0,
              id: "c1",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ file_path: "hello.txt", content: "hi\n" }),
              },
            },
          ],
        };
    const chunk = { choices: [{ index: 0, delta, finish_reason: answered ? "stop" : "tool_calls" }] };
    const text = `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
    return new Response(text, { headers: { "content-type": "text/event-stream" } });
  },
}).port;
await Bun.write(process.argv[2] as string, String(port));
EOF
bun "$tmp/mock.ts" "$tmp/mock.port" &
mock_pid=$!
disown "$mock_pid"
for _ in $(seq 100); do [[ -s "$tmp/mock.port" ]] && break; sleep 0.05; done
[[ -s "$tmp/mock.port" ]] || fail "the mock provider did not start"
port="$(cat "$tmp/mock.port")"

cat >"$tmp/cfg/luna/config.toml" <<EOF
[model]
provider = "mock"
name = "mock-model"

[provider.custom.mock]
base_url = "http://127.0.0.1:$port/v1"
EOF
# папка проекта доверена заранее: без терминала `luna run` в недоверенной папке отказывает
bun -e '
const { Database } = require("bun:sqlite");
const db = new Database(process.argv[1], { create: true });
db.run("CREATE TABLE IF NOT EXISTS luna_projects(path TEXT PRIMARY KEY, trusted_at REAL, last_opened REAL NOT NULL)");
db.query("INSERT INTO luna_projects VALUES (?, 1, 1)").run(process.argv[2]);
db.close();
' "$tmp/cfg/luna/luna.db" "$proj"

luna() {
  (cd "$proj" && env -i PATH="/usr/bin:/bin" HOME="$tmp/home" XDG_CONFIG_HOME="$tmp/cfg" \
    XDG_STATE_HOME="$tmp/state" "$bin" "$@" </dev/null)
}
server_pid() {
  bun -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).pid)' \
    "$tmp/cfg/luna/server.json"
}

set +e
out="$(luna run --yes "напиши hello" 2>"$tmp/err1")"
code=$?
set -e
[[ "$code" == 0 ]] || fail "run --yes: exit $code: $(cat "$tmp/err1")"
[[ "$out" == "готово" ]] || fail "run --yes: stdout: $out"
[[ "$(cat "$proj/hello.txt")" == "hi" ]] || fail "run --yes: hello.txt was not written"
[[ -f "$tmp/cfg/luna/server.json" ]] || fail "server.json is not in the user config dir"
first="$(server_pid)"
kill -0 "$first" 2>/dev/null || fail "luna run stopped the shared server"

rm "$proj/hello.txt"
set +e
luna run "ещё раз" >/dev/null 2>"$tmp/err2"
code=$?
set -e
[[ "$code" == 0 ]] || fail "run: exit $code: $(cat "$tmp/err2")"
grep -q "write_file needs approval; rerun with --yes to allow changes" "$tmp/err2" ||
  fail "run without a terminal: no --yes hint: $(cat "$tmp/err2")"
[[ ! -e "$proj/hello.txt" ]] || fail "a write without --yes was not rejected"
[[ "$(server_pid)" == "$first" ]] || fail "the running server was not reused"
kill -0 "$first" 2>/dev/null || fail "luna run stopped the shared server"
echo "smoke-server: ok"
