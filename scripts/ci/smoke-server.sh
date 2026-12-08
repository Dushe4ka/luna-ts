#!/usr/bin/env bash
# Смоук собранного бинарника через локальный сервер, без сети: `luna run` запускает фоновый
# `luna serve` во временных HOME/XDG, ход идёт к поддельному OpenAI-совместимому endpoint'у на
# 127.0.0.1 (свой провайдер `[provider.custom.mock]`). Проверяется: ответ и правка с `--yes`,
# отказ с подсказкой `--yes` без терминала, переиспользование того же сервера, сервер жив после
# выхода `luna run`; затем маршруты десктоп-клиента: `/projects`, `/stream`, `/settings`,
# `/providers/check`.
# Использование: scripts/ci/smoke-server.sh [путь к бинарнику, по умолчанию dist/luna]
set -euo pipefail

bin="$(cd "$(dirname "${1:-dist/luna}")" && pwd)/$(basename "${1:-dist/luna}")"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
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

# Поддельный OpenAI-совместимый endpoint. `GET /models` — список моделей. Проверка провайдера
# (`Call the ping tool.`, без стриминга) — обычный JSON с `tool_calls`. Остальное: без
# результата инструмента в истории — вызов write_file, с ним — текст «готово».
cat >"$tmp/mock.ts" <<'EOF'
const port = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname.endsWith("/models")) {
      return Response.json({ data: [{ id: "mock-model" }] });
    }
    const body = (await req.json()) as { messages: { role: string; content?: unknown }[] };
    if (body.messages.some((m) => m.content === "Call the ping tool.")) {
      return Response.json({
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "p1", type: "function", function: { name: "ping", arguments: "{}" } },
              ],
            },
          },
        ],
      });
    }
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
# папка проекта доверена заранее (тем же `ProjectIndex`, что и Luna): без терминала
# `luna run` в недоверенной папке отказывает
bun -e '
const { ProjectIndex, toAbsPath } = await import(process.argv[1]);
const index = new ProjectIndex(process.argv[2]);
index.trust(toAbsPath(process.argv[3]));
index.close();
' "$repo/packages/core/src/index.ts" "$tmp/cfg/luna/luna.db" "$proj"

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

# --- маршруты десктоп-клиента: тот же сервер, токен и порт из server.json
api_port="$(bun -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).port)' "$tmp/cfg/luna/server.json")"
api_token="$(bun -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).token)' "$tmp/cfg/luna/server.json")"
api="http://127.0.0.1:$api_port"
# curl ходит мимо прокси: адрес локальный (--noproxy есть и в curl из Git Bash)
call() {
  curl -sS --noproxy '*' --max-time 10 -H "Authorization: Bearer $api_token" \
    -H "Content-Type: application/json" "$@"
}

# POST /projects: папка добавляется и доверяется (клиент уже спросил человека)
mkdir -p "$tmp/proj2"
proj2="$(cd "$tmp/proj2" && pwd -P)"
added="$(call -X POST "$api/projects" -d "$(bun -e 'console.log(JSON.stringify({workdir: process.argv[1], trust: true}))' "$proj2")")" ||
  fail "POST /projects: curl failed"
[[ "$added" == *'"kind":"project"'* && "$added" == *'"exists":true'* ]] || fail "POST /projects: $added"
listed="$(call "$api/projects")" || fail "GET /projects: curl failed"
[[ "$listed" == *'"projects"'* && "$listed" == *"proj2"* ]] || fail "GET /projects: $listed"

# GET /stream: первым приходит снимок (читаем пару секунд; выход curl по таймауту не ошибка)
call -N --max-time 2 "$api/stream" >"$tmp/stream.txt" 2>/dev/null || true
first_data="$(grep -m1 '^data:' "$tmp/stream.txt" || true)"
[[ "$first_data" == *'"event":"snapshot"'* ]] || fail "GET /stream: first event is not a snapshot: $(cat "$tmp/stream.txt")"

# PATCH /settings: «Без интернета» включается и читается обратно
patched="$(call -X PATCH "$api/settings" -d '{"offline": true}')" || fail "PATCH /settings: curl failed"
[[ "$patched" == *'"offline":true'* ]] || fail "PATCH /settings: $patched"
got="$(call "$api/settings")" || fail "GET /settings: curl failed"
[[ "$got" == *'"offline":true'* ]] || fail "GET /settings: $got"

# POST /providers/check к поддельному endpoint'у (он локальный, офлайн его не блокирует)
checked="$(call -X POST "$api/providers/check" -d "{\"base_url\": \"http://127.0.0.1:$port/v1\"}")" ||
  fail "POST /providers/check: curl failed"
[[ "$checked" == *'"ok":true'* && "$checked" == *'"tools":"yes"'* ]] || fail "POST /providers/check: $checked"
echo "smoke-server: ok"
