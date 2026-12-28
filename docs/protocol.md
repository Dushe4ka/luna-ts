# Luna wire protocol

This document specifies **protocol v1**: the HTTP + Server-Sent-Events API a
running Luna server (`luna serve`, implemented by the app server) exposes,
and that every client — the TUI, the REPL, `luna_core.client.LunaClient`,
third-party SDK users, and the ACP/MCP bridges that sit in front of a
session — talks. It is the single source of truth for the shape of a turn
event; the generated JSON Schema (`schema/events.schema.json`) and
`luna_core.protocol.EVENT_FIELDS` are derived from the same table and are
kept in lockstep by `packages/luna-core/tests/test_protocol.py`.

If you are writing a client, read "Endpoints", "SSE framing" and "Event
catalogue", then use `luna_core.client.LunaClient` (or port its ~150 lines to
your language) instead of hand-rolling HTTP calls.

## Purpose and scope

A Luna server owns zero or more **sessions** (conversations backed by an
append-only event log) inside one or more **workdirs** (project
directories). A client creates a session, sends it a message, and consumes
the turn as a stream of JSON events over SSE. Tool calls that need a human
decision pause the stream with an `approval_needed` event; the client
answers out-of-band on a second endpoint and the *same* stream continues.
Sessions can also run **detached from any client** ("background runs"); a
client can attach to one later and replay everything it missed.

This document does not cover the server's process lifecycle, config
discovery, or how `workdir` trust is established — those are
implementation details of the app server (Task 30). It covers only the
wire-visible contract.

## Versioning

- `PROTOCOL_VERSION` is `1`, reported by `GET /health` as `"protocol": 1`.
- **Additive** changes — a new optional field, a new event type, a new
  endpoint — ship without bumping the version. A client must ignore fields
  and events it does not recognise (`validate_event` rejects an *unknown
  event name*, but a client built against a later version may still see
  fields beyond what an older `EVENT_FIELDS` table required).
- **Breaking** changes — removing or renaming a field, changing a field's
  type or meaning, changing an endpoint's method/path/status codes — bump
  `PROTOCOL_VERSION` and are called out in `CHANGELOG.md`.
- A client should check `GET /health`'s `"protocol"` value against the
  version it was built for and refuse to proceed (or degrade) on a mismatch
  it cannot handle.

## Authentication

Every request carries:

```
Authorization: Bearer <token>
```

The token is opaque to the client — it is whatever the server was started
with (a local secret for `luna serve`, a per-user token for a hosted
deployment). There is no token refresh or exchange endpoint in v1; a
rejected token is a `401` with the standard error body (see below) and the
client should prompt for a new one rather than retry.

## Error format

Any endpoint can fail with a `4xx`/`5xx` status and a JSON body:

```json
{"error": "no session s9"}
```

Machine-readable codes the app server uses: `unauthorized` (401),
`workdir_required` / `workdir_not_absolute` / `workdir_mismatch` (400 — the
session belongs to another project) / `workdir_not_trusted` (403),
`session_busy` (409 — a turn or a mutating command is running),
`client_command` (400 — a command the client handles itself),
`bad_request` (400 — a malformed body: not JSON, wrong field types, a malformed
decision). Desktop routes add: `confirm_full_required` (400 — `full` access
without `confirm_full: true`), `not_a_directory` (400 — `POST /projects` path is
not an existing folder), `invalid_setting` (400, with `detail` — `PATCH /settings`
refused the whole patch, nothing is written; `PUT /permissions` — an invalid
rule), `invalid_request` (400 —
`POST /providers/check` body), `not_found` (404), `trust_failed` /
`write_failed` / `personal_failed` / `config_invalid` (500, with `detail` — the
trust store, `config.toml` or the personal folder could not be written or read).

`LunaClient` raises `luna_core.client.ServerError` with that message (or the
raw response text/reason when the body is not JSON) for every non-2xx
response, including transport failures (`ServerError` wraps
`httpx.TransportError` too, so "server unreachable" and "server said no"
look the same to calling code).

## Endpoints

Every path below is relative to the server's base URL. `workdir` is always
an absolute, trusted project path.

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/health` | — | `{"ok": true, "version": str, "protocol": 1}` |
| GET | `/sessions` | `?workdir=` or `?all=1` | `{"sessions": [{"id", "title", "created", "updated", "group", "relative_time", "running", "background", "status"}]}` |
| POST | `/sessions` | `{"workdir"}` (see below for options) | `{"id"}` |
| PATCH | `/sessions/{id}` | `{"title": string}` | `{"ok": true}` |
| DELETE | `/sessions/{id}` | `?files=keep\|delete` | `{"deleted": bool}` |
| POST | `/sessions/{id}/seen` | — | `{"ok": true}` |
| GET | `/stream` | — | SSE of task statuses (desktop) |
| GET | `/projects` | — | `{"projects": [ProjectRow]}` |
| POST | `/projects` | `{"workdir", "trust": true}` | `ProjectRow` |
| DELETE | `/projects` | `?workdir=` | `{"removed": true}` |
| GET | `/settings` | — | `Settings` |
| PATCH | `/settings` | any subset of the settings fields | `Settings` |
| GET | `/settings/profiles` or `/sessions/{id}/profiles` | — | `ProfileCatalog` |
| POST | `/settings/profiles/preview` or `/sessions/{id}/profiles/preview` | `{spec}` | `ProfileCard` |
| POST | `/settings/profiles/save` or `/sessions/{id}/profiles/save` | `ProfileEdit` | `ProfileRecord` |
| POST | `/settings/profiles/remove` or `/sessions/{id}/profiles/remove` | `{ref, revision}` | `{"ok": true}` |
| POST | `/sessions/{id}/profiles/apply` | `{choice, expected, confirmHistory}` | `ProfileCard` |
| GET | `/permissions` | — | `Permissions` |
| PUT | `/permissions` | `{"allow", "ask", "deny"}` (all three lists) | `Permissions` |
| POST | `/providers/check` | `{"provider"}` or `{"base_url", "key"?}`, `"model"?` | `ProviderCheck` |
| POST | `/sessions/{id}/fork` | `{"workdir", "turnId", "mode": "branch" \| "edit", "title"?}` | New session, thread metadata and any draft inputs |
| POST | `/sessions/{id}/branch-trash` | `{"restore": boolean}` | `{"ok":true}` |
| GET | `/sessions/{id}/messages` | `?workdir=&turnIds=1` | `{"messages": [{"role": "user" \| "assistant", "content"} \| {"role": "tool", "name", "args_preview", "ok", "detail"} \| {"role": "notice", "level", "text"}]}` |
| POST | `/sessions/{id}/messages` | `{"workdir", "content", "images"?: [{"media_type", "data"}], "reload_after"?, "expected_profile"?, "literal_summary"?}` | SSE of turn events until `turn_done` / `error` / `cancelled` |
| GET | `/sessions/{id}/canvases` | — | `{canvases: CanvasDoc[]}` |
| POST | `/sessions/{id}/canvases` | `CanvasAction` | `CanvasDoc` |
| GET | `/sessions/{id}/canvases/{canvasId}/versions` | — | `{versions: {version, createdAt}[]}` |
| GET | `/sessions/{id}/canvases/{canvasId}/versions/{version}` | — | `CanvasVersion` |
| GET | `/sessions/{id}/canvases/{canvasId}/history` | — | `{versions: CanvasVersion[]}` |
| POST | `/sessions/{id}/materials` | binary body, `?name=&requestId=` | `202 Material` |
| DELETE | `/sessions/{id}/materials` | `?requestId=` | `204 No Content` |
| GET | `/sessions/{id}/materials` | — | `MaterialList` |
| GET | `/sessions/{id}/materials/{materialId}` | — | `Material` |
| GET | `/sessions/{id}/materials/{materialId}/content` | — | original bytes |
| DELETE | `/sessions/{id}/materials/{materialId}` | — | `204 No Content` |
| GET | `/sessions/{id}/submissions/{key}` | — | `Submission` or `404` |
| POST | `/sessions/{id}/approve` | `{"call_id", "decision"}` | `{"ok": true}` (the open turn stream continues) |
| POST | `/sessions/{id}/cancel` | — | `{"cancelled": bool}` |
| GET | `/sessions/{id}/state` | `?workdir=` | status-bar state |
| GET | `/commands` | `?workdir=` | `{"commands": [...]}` |
| POST | `/sessions/{id}/command` | `{"workdir", "line", "expected_profile"?}` | command result JSON |
| POST | `/sessions/{id}/background` | `{"workdir", "content", "images"?, "reload_after"?}` | run info |
| GET | `/agents` | — | `{"runs": [...], "tasks": [...]}` |
| POST | `/credentials` | `{"workdir"?, "provider", "key"}` | `{"ok": true, "provider"}` |
| GET | `/sessions/{id}/events` | `?after=` | SSE: buffered then live events of a background run |

`/approve`, `/cancel` and `/events` carry no `workdir`: they act only on a
session the server has already loaded through a `workdir`-checked route
(`/messages`, `/background`, `/state`, `/command`, history), so they do not
re-check trust; for a session that is not loaded they answer `404`,
`{"cancelled": false}` and an empty stream. `/events` for an idle session
replays what is buffered (plus pending out-of-turn approvals) and ends — it
does not follow `task(background=true)` work that outlives the run.
`DELETE /sessions/{id}` is refused (`409`) while the session — or any of its
subagent/background child sessions — runs or has background tasks, and no request can load the session while it is deleted.
It also deletes the session's subagent/background child sessions (one
transaction); forks are kept as conversations of their own, with their
parent link cleared.

### `GET /health`

Not authenticated gating, but still answered with the bearer header if
sent. No body.

```json
→ GET /health
← 200 {"ok": true, "version": "0.3.0", "protocol": 1}
```

### Local channels and schedules (D9.1)

The authenticated local client uses `GET /channels` and `POST /channels`. The server owns Telegram polling and never returns the bot token. Public inbound Telegram webhooks are unnecessary. See [the schemas](../packages/protocol/src/channels.ts) for the exact payloads.

- `setup` accepts a token in the JSON body. A temporary `pairing` state includes a private one-time link. `confirm` must echo the candidate account shown on the host. It defaults to `projectMode: "all"`. Set `projectMode: "selected"` to pair with no project grants or desktop chats.
- `GET /channels` returns `projectMode` and the effective list of project grants for a binding. In `all` mode, current and future trusted projects include chats and edits subject to the channel and project policy. Personal chats are available without file tools. A legacy response with no mode represents an explicit selection.
- D9.2 clients request `/channels?control=1` on GET and POST to receive the optional `control` field. Older clients receive the original shape. Only the host can send the `control` action with `binding`, `expectedRevision` and `control` (`limited` by default, `ask` or `full`). Changing control invalidates pending Telegram actions, topics and their grants. See [channel controls](chat-channels.md).
- Return the opaque `call_id` from the current approval request unchanged. After a decision through Telegram, subsequent HTTP requests for that session use distinct IDs even if a provider reuses its tool call ID.
- For the `projects` action, send `projectMode: "all"` with `projects: []` to follow the trusted project index. In `selected` mode, `projects` replaces the grants for the specified binding. An empty selection leaves only conversations with the bot. The `chats` flag controls continuation of local conversations in each granted project. Omitting the mode on this action retains the original `selected` behavior. When editing any settings, pass the displayed status revision as `expectedRevision`. Refresh if the server returns an error, even with HTTP 200. Active chat selection is separate from settings.
- `test`, `disable`, `enable`, `pair` and `unlink` are explicit local actions. In closed mode the status is `closed`, with no token, link, account or projects.
- `GET /planner` lists tasks and runs. Use `POST /sessions/{id}/schedules` to create a schedule and `POST /planner/{id}` to change it. [Delivery](../packages/protocol/src/planner.ts) supports `local`, `telegram`, `both` and `journal`. When selecting Telegram send the reviewed binding ID in `expectedBinding`. A new binding never inherits the previous recipient's grants.
- `POST /planner/runs/{id}/retry` accepts the current `attempt` number. It retries delivery of the stored result only. A revoked address prevents delivery.

### Event rules (D9.3)

Use the existing authenticated local planner routes with `rule.type = "event"`. The same rule powers the chat card, the desktop planner and the TUI. The server persists the observation cursor. Local scripts can call `luna emit --session CHAT_ID --name "сборка" --id build-425 --text "готово" --json` with a running server instead of managing the local server token. A preview never advances it.

```json
{
  "type": "event",
  "source": { "type": "signal", "name": "сборка" },
  "condition": { "type": "contains", "text": "готово" },
  "intervalSeconds": 60
}
```

- `POST /sessions/{id}/schedules/suggest` accepts `{"phrase":"…","zone":"Europe/Moscow"}` for an existing session. The phrase is limited to 1,000 characters. An explicit request uses the configured model once with the phrase and local clock context. It has no tools or conversation history. Token usage is recorded. The response is a validated schedule proposal without a recipient binding. The caller must show it for review, resolve any external recipient separately and submit the ordinary create request. No schedule is created by suggestion. An unparseable result returns 422, a conflicting or busy request returns 409 and the server deadline is 60 seconds.
- `POST /sessions/{id}/schedules/preview` accepts the rule directly and returns `{status, detail, examples}`. Status is `match`, `skip`, `empty` or `error`. The examples array holds at most five entries. Signal previews show the local endpoint and sample JSON without sending anything.
- `condition: {"type":"semantic","text":"New model released, exclude rumours"}` accepts 1–512 characters. This mode may bill the chat's model for a preview with examples or a batch of up to five new items. It sends the criterion and excerpts in an isolated request with no tools or conversation history. Local rules retain their previous behavior. In offline mode use files or signals with a permitted local or internal model. External sources and Telegram remain subject to network policy.
- Model errors and incomplete decisions leave observations unacknowledged for retry. Only matches can trigger delivery or start the scheduled agent. A reminder reuses the classifier's summary. A preview never dispatches actions or delivers messages. Its token usage still counts towards the session.
- `POST /sessions/{id}/schedules/emit` accepts `{"name":"сборка","id":"build-425","text":"готово"}` and returns `{"accepted":1}` if one active rule accepted the event. Use the local server's existing Bearer authentication. Keep the API on loopback. Do not expose a public webhook or put credentials in event text.
- Names are exact and case-sensitive. Give each occurrence a unique ID and reuse it when retrying the same occurrence. The server deduplicates recent IDs per rule. A count of zero can indicate no active matching rule, a duplicate or a full inbox (256 pending per rule). Acceptance precedes condition evaluation and delivery. Signal rules have no polling timer. Set `intervalSeconds` to 60 for this source.
- File sources use `{type:"file", folder:".", pattern:"*", recursive:false, event:"written"}` with `created`, `changed`, `written` (created or changed) or `deleted`. Set the interval to 10–86400 seconds. Web sources use `{type:"web", url:"https://example.com/feed.xml", mode:"posts"}` with `posts` or `change` at 60–604800 seconds. Use `{type:"always"}`, `{type:"contains",text:"…"}`, comma-separated `any` or `all`, or `{type:"csv",threshold:10}` for a readable sales file.

### `GET /sessions`

Lists the conversations of one project, most recently updated first:
top-level sessions that hold at least one user message (subagent,
background-task and fork children, and sessions nobody typed into yet, are
not listed). `group` buckets sessions by local calendar day for UI headers
(`"today"`, `"yesterday"`, `"week"`, `"older"`); `relative_time` is a
pre-rendered label matching the group (`"сейчас"`, `"11м"`, `"3ч"` today,
`"14:02"` yesterday, `"вт"` this week, `"25 сен"` earlier); `running` is
true while a turn is in flight (or waits for an approval); `background` is
true when it runs with no client attached (see `/agents`). An untitled
session shows `"(new session)"`.

```json
→ GET /sessions?workdir=/repo
← 200 {"sessions": [{"id": "s1", "title": "fix the build", "created": 1760000000.0,
                      "updated": 1760000120.0, "group": "today", "relative_time": "2м",
                      "running": false, "background": false}]}
```

### `POST /sessions`

Creates a session rooted at `workdir`. The id is opaque — treat it as an
arbitrary string, not a UUID.

Optional fields (a TS addition, used by `luna run --provider/--model/--yes`):
`provider` and `model` (non-empty strings) pin the new session's provider and
model, as `/model` would; `yolo` (boolean) runs the session without approval
prompts — `deny` and `ask` rules still apply. `access` (`ask` / `edits` / `auto` / `full`) pins the access level, like `/access`
(it wins over `yolo`); `full` needs `confirm_full: true`, otherwise `400
confirm_full_required`. `personal: true` creates the session in the personal
workspace (`[personal] dir`; `workdir` is ignored, the answer carries the
`workdir` used); a failure is `500 personal_failed`. `yolo` lives in the server's
memory only, per loaded session runtime: a restarted server forgets it, and
so does a runtime evicted from the server's LRU or dropped (e.g. on
`DELETE`) — the session then asks for approvals again. Any other type is
`400 bad_request`. A Python server ignores these fields.

Project, personal and isolated sessions all accept an optional `profile`
(`ProfileChoice`, see [Lead profiles](#lead-profiles-desktop-d7)). The server
checks the choice before binding it to the new chat. Creating the chat sends
no message. Omit `profile` for the ordinary unbound session.

```json
→ POST /sessions {"workdir": "/repo"}
← 200 {"id": "s1"}
→ POST /sessions {"workdir": "/repo", "provider": "anthropic", "model": "claude-sonnet-5", "yolo": true}
← 200 {"id": "s2"}
```

### `PATCH /sessions/{id}`

Rename a chat in its trusted folder. The server trims surrounding whitespace
and accepts 1–120 Unicode code points without control characters or line and
paragraph separators. Invalid input returns `400 bad_request`, an unknown id
returns `404 not_found`, an untrusted folder returns `403 workdir_not_trusted`
and deletion in progress returns `409 session_busy`. The title persists across
restarts without changing history or the last activity time. A changed visible
row is published as `session_status` on `/stream`.

### Branches and edits

With the optional `turnIds=1` query, history includes the originating
`turnId` on user messages. Use the same ID as `turn_started.turn_id` when
calling `POST /sessions/{id}/fork`. The server checks the workspace, permissions,
and selected turn. Forking a busy session returns HTTP 409.

- `branch` copies history through the selected completed answer.
- `edit` copies history up to the selected question and returns its attachments
  as draft materials. Submit the replacement to the returned session with a fresh
  client message ID, the returned material IDs and `expected_profile` from
  `expectedProfile`. The new version becomes visible after acceptance.

Neither operation calls the model, rolls back commands or isolates project files.
The response includes `id`, `expectedProfile`, `thread` and optionally `title` and
`materials`. In desktop session rows, `thread.chatId` groups versions,
`rootId` groups related branches, `parentId` and `forkTurnId` point to the source
answer. Edits record `editParentId`, `editTurnId` and zero-based `editIndex`.
A row without thread metadata is its own root and chat.

Rename affects all versions of a chat. Moving a branch to trash or restoring it
affects only that branch and its versions. Desktop rows in trash have
`thread.deletedAt` in Unix milliseconds. Restoration is available for 30 days.
Deleting an original chat permanently removes its versions and preserves
independent branches. Use the trash endpoint for branches.

### `DELETE /sessions/{id}`

Deletes a session and its event log. For a personal session with a materials
folder, `?files=keep` (default) leaves the folder and `?files=delete` removes it
(only inside the personal folder); the answer then carries `files_deleted: bool`.
Any other `files` value is `400 bad_request`. Deleting an id that does not exist (or
already ran) returns `{"deleted": false}`, not a `404` — delete is
idempotent. A session whose turn is running is refused with `409
session_busy` (cancel it first).

```json
→ DELETE /sessions/s1
← 200 {"deleted": true}
```

### `GET /sessions?all=1` and session `status`

Desktop clients list every trusted project at once: `?all=1` returns the visible
sessions of all folders, each row also with `workdir`, `access` and, for an
`error` status, `error` (the message). The `access` badge uses the session override
or the user configuration (including `[access.projects]`). The overview skips
project files to avoid permission prompts at startup. Opening a session via
`/state` resolves its project settings. Authorization always uses the full policy.
Every row, in both modes,
carries `status`: `running`, `queued` (waits for a model slot, see
`[model] max_concurrent`), `waiting` (an approval is pending), `done` and `error`
(the last run finished and the result has not been seen), `idle`. `POST
/sessions/{id}/seen` marks the result as seen: `done` / `error` become `idle`
(`404 not_found` for an unknown id). After a server restart interrupted a turn,
`?all=1` and `/stream` include `interrupted: true` on the resulting `idle` row
until the next run. Clients can still warn about possibly completed writes after
reconnecting. Personal sessions may add `materials` fields.

### `GET /stream`

SSE of task statuses across all sessions, for the desktop sidebar. Each message is
one `data:` line with a JSON object that has an `event` field; the first is always
`snapshot`. A `: ping` comment is sent periodically as a keep-alive.

| `event` | Fields | Meaning |
|---|---|---|
| `snapshot` | `sessions: [row]` | every visible session; row = `id`, `workdir`, `title`, `status`, `updated`, `error?`, `interrupted?`, `access` (effective level, as in `?all=1`) |
| `session_status` | `session: row` | one session changed status |
| `session_removed` | `id` | the session was deleted |
| `projects_changed` | — | `/projects` changed: re-read it |
| `settings_changed` | — | `/settings` changed: re-read it |

Clients **must ignore unknown events and unknown fields** — the protocol grows
additively. A client that stops reading is dropped (the queue is bounded);
reconnect and use the new `snapshot`. While at least one `/stream` is open the
server treats a client as attached: a turn waiting for an approval is not
cancelled as unattended.

### `GET /projects`, `POST /projects`, `DELETE /projects`

`ProjectRow`: `{"workdir", "name", "kind": "project" | "personal", "exists",
"counts": {"running", "queued", "waiting", "done", "error"}}`. `GET` lists the
trusted folders; the personal one (`name: "Личное"`) comes first once it exists.
`POST {"workdir", "trust": true}` trusts the folder (the client has already asked
the human; any other body is `400 bad_request`, a missing folder `400
not_a_directory`) and returns its row. `DELETE ?workdir=` removes the folder from
the list: `404 not_found` if unknown, `409 session_busy` while it has a running,
queued or waiting session; removing a folder also forgets its `[access.projects]`
level, so adding it again does not restore `full`. Both change events trigger
`projects_changed`.

### `GET /settings` and `PATCH /settings`

Only the user config (`config.toml`) is read and written; a project `.luna.toml`
never shows here. `Settings`: `provider`, `model` (or `null`), `providers: [{"name",
"kind": "preset" | "custom", "base_url"?, "default_model"?, "vision"?, "has_key"}]`
(a key is never returned, only `has_key`), `offline`, `access`, `max_concurrent`
(`null` = default) and `max_concurrent_effective`, `max_cost` (or `null`),
`personal_dir` — the effective personal folder (`[personal] dir`, else
`LUNA_PERSONAL_DIR`, else `<home>/Documents/Luna`; it may not exist yet) and
`personal_dir_source`: `"config"`, `"env"` or `"default"` — where it came from
(older servers omit the field).

`PATCH` takes any subset of `provider`, `model`, `offline`, `access`,
`confirm_full`, `max_concurrent`, `max_cost` (`null` of the last two restores the
default), `personal_dir` (absolute) and `custom`: `{"name", "base_url",
"default_model"?, "vision"?}` adds or changes a custom model server,
`{"name", "remove": true}` removes it together with its saved key (a new server
with the same name never receives the old key). A new custom server whose key
variable (`LUNA_<NAME>_API_KEY`, `-` becomes `_`) another provider already uses is
`400 invalid_setting`. Unknown fields are refused. The whole
patch is validated before the first write; an invalid one is `400
invalid_setting` with `detail`, `access: "full"` without `confirm_full: true` is
`400 confirm_full_required`, a failed write `500 write_failed`. A successful
patch answers with the new `Settings` and emits `settings_changed` on `/stream`.

### Lead profiles (Desktop D7)

Use `/settings/profiles` without a session (`id = null` in `LunaClient`).
This exposes built-in and user settings without opening a chat. Project
writes require `/sessions/{id}/profiles`, which uses the trusted workspace
from the session. Neither route takes a client-supplied working directory.
Listing and previewing profiles start no model or MCP process. If an older
server lacks the catalog route, keep ordinary chat available and require a
server update for profile selection. A connection failure does not establish
that the route is missing.

- `ProfileRef` is `{scope, id}`. Scopes are `builtin`, `user` and `project`.
  Built-in IDs are `main`, `analyst`, `developer` and `reviewer`.
- `ProfileSpec` contains `name`, `instructions`, `target` (either `"inherit"`
  or `{provider, model}`), `capabilities` (a list drawn from `read`, `write`,
  `shell` and `canvas`), `components`, `plugins` and `delegates`. Each component
  references a skill or MCP server by `{scope, kind: "skill" | "mcp", name}`.
  Plugins and delegates are lists of names. Profiles carry no keys or launch
  commands, install nothing and cannot grant global permissions.
- `ProfileRecord` is `{ref, revision, spec}`. A `ProfileCard` contains the
  `record`, `recipients` (each has `role`, `provider`, `model` and `address`),
  `available` component references, `missing` and `blocked` lists of reasons,
  and a `reviewId`. Treat both `revision` and `reviewId` as opaque strings.
- `ProfileCatalog` contains `cards`, `components` (references with an optional
  `issue`, including disabled items), `delegates` (names) and `providers`
  (pairs of `provider` and `model`).

Preview a draft with `{spec}`. Save a new profile or copy a built-in with
`ProfileEdit` of the form `{scope: "user" | "project", spec}`. To edit an
existing profile, include `previous: {id, revision}`. Removal requires the
current `{ref, revision}` and leaves chats, files, skills and MCP servers intact.

To select a reviewed card, send a `ProfileChoice` containing `ref` and
`revision` from its record and `reviewId` from the card. Only session routes
support `/apply`. Send `expected` as the **current** chat's `lead_profile.reviewId`
or `null` if unbound. `confirmHistory` defaults to `false`. A non-empty chat
requires explicit confirmation to retain history with the same recipients.

```json
{
  "choice": {"ref": {"scope": "builtin", "id": "analyst"}, "revision": "r2", "reviewId": "review-2"},
  "expected": null,
  "confirmHistory": false
}
```

On `profile_conflict`, refresh the state and catalog before another choice.
A busy session returns `profile_busy`. For `profile_new_chat_required`, create
an independent session for the new recipients. Never forward the original
history or attachments automatically.

### Specialist assignments (Desktop D7.1)

`ProfileSpec.assignments` optionally lists up to 64 allowed profile references
(`{scope, id}`). This is separate from legacy `delegates`. For custom leads
an absent list grants no profile assignments. The built-in main lead may also
use temporary read-only roles when dynamic agents are enabled.

`GET /sessions/{id}/profiles` can return `assignable` entries with `ref`, `key`,
`name`, `rights` and an optional blocking `issue`. The picker sends a leading
`@[name](luna-agent:key)` followed by the request. Treat the rest as literal
text, not implicit file references. Revalidate the choice on the server.
An unavailable selection must not silently route to a different specialist.

The lead calls `delegate` with a goal, completion criterion and materials.
The specialist inherits the lead's model and endpoint. Optional
`AgentRun.assignment` records `key`, `name`, `goal`, `done`, `materials`, `rights`,
`provider`, `model`, `address` and, for temporary roles, `temporary` instructions.
Use existing run events, follow-up and cancellation routes. Reassignment
creates a draft. Changing the lead still requires the normal profile checks.

A writer works on a separate snapshot. `apply_assignment` consumes a one-use
ticket held by the current agent for that session (at most 16 outstanding).
The server checks permissions, the branch, the complete patch and the current
files before applying it with undo tracking. Tickets do not survive agent
reconstruction. Clients must not supply Git refs or paths for this operation.

### `GET /permissions` and `PUT /permissions`

The user's access rules: the `[permissions]` table of the user `config.toml` — the
same table the agent loads, so a rule saved here works like one written by hand.
`Permissions`: `{"allow": [rule], "ask": [rule], "deny": [rule]}`, a rule is
`<tool or group>:<pattern>` (`fs:.env`, `execute:rm -rf *`). `PUT` replaces all three
lists (unknown or missing fields are `400 bad_request`). Every rule is checked
before the write: the `tool:pattern` form without control characters, a known
tool or group (`*`, `fs`, `write`, the built-in tools, or `<server>_…` of a server
in the user `mcp.json`), and for `allow` the same safety check as "always allow"
(no rule matching every path or running any command); a rule already stored in
the same list (e.g. written by hand) is kept without re-checking. An invalid rule
is `400 invalid_setting` with `detail`, and the file is not touched. Agents load
rules when they are built: open sessions see a change after `/reload`. Rules are trimmed and de-duplicated; empty lists are
removed from the file; other sections and comments are kept (atomic write). A
successful `PUT` answers with the rules as written and emits `settings_changed`.

### `POST /providers/check`

Probes a model server: body `{"provider": name, "model"?}` for a saved provider,
or `{"base_url", "key"?, "model"?}` for an address not saved yet. It asks `GET
{base}/models` and then calls `POST {base}/chat/completions` with a `ping` tool.
The answer is always `200`: `{"ok", "latency_ms", "models": [...], "tools": "yes"
| "no" | "unknown", "context", "error"}`; a failure is `ok: false` with a
scrubbed `error` (the key never appears). In offline mode a server off the local
network is not contacted. The chat request is made only when a model is known (from
the request, the provider's default, or the first `/models` entry); otherwise
`tools` is `"unknown"`. A malformed body is `400 invalid_request`.

### `GET /sessions/{id}/preview-root`

Returns `{"workdir":"…"}` for a trusted project conversation, including an empty
chat that does not yet appear in the session list. Missing, personal, deleting
and subagent sessions return 404. Revoked trust returns 403. The desktop host
checks the path before and after local consent. This endpoint never runs code.

### `GET /sessions/{id}/messages`

The rendered transcript, oldest first — not the raw event log. A `"tool"`
entry summarises one finished tool call (`args_preview` is the same
truncated, human-readable string a `tool_started` event carries — for a call
approved with edited arguments, the edited ones; `detail` is the first line
of the result). Successful `write_file` and `publish_file` entries can include
`document_path`, the exact path argument after approval edits. Clients must
validate it against the task folder before opening the file.
A `"notice"` entry is either `"прервано"` (level `dim`, where
a turn ended with `cancelled`) or a run's completion notice, logged when the
run finished with no client attached (a background run, or a turn whose client
disconnected), so a client reopening the session sees it after the finished
transcript, or a Luna notice (auto-profiles: a profile saved or turned off)
that a streamed turn delivered — shown even when that turn was undone. The whole conversation is shown — compaction only shortens the
model's context — except undone turns. An id the server has never seen is created (empty) in that `workdir`.

```json
→ GET /sessions/s1/messages?workdir=/repo
← 200 {"messages": [
    {"role": "user", "content": "list the repo root"},
    {"role": "tool", "name": "ls", "args_preview": "path=.", "ok": true, "detail": "3 entries"},
    {"role": "assistant", "content": "The repo root has 3 entries."}
  ]}
```

### Isolated tasks and review (Desktop D4)

`POST /sessions` with `{workdir, isolated: true}` creates a Git worktree from
HEAD in a trusted project. The response includes `id`, the new `workdir` and
`projectRoot` for grouping. Use the actual workdir when sending messages.
An isolated task appears in the desktop task list even before its first message.

`GET /sessions/:id/review` returns a bounded working tree snapshot. Fields include
`branch`, `isolated`, `revision`, `files`, `truncated`, `commits`, `canPr` and optional
`prTarget`, `baseBranch`, `prUrl`. A file carries path, status, unified diff and
binary/truncation flags. Comments are ordinary session messages with a path and line.

The same GET endpoint supports three read-only queries.

- `?view=task` compares the working tree with the commit recorded at session creation.
  `base` is empty for an unborn branch. `initialDirty` warns about pre-existing edits.
  Shared folders include other writers. A missing baseline returns 409
  `review_base_missing`. A changed branch or unreachable base returns 409 `review_diverged`.
- `?view=history&offset=0` lists up to 30 reachable commits in `history` (oid, author,
  subject and Unix time in seconds), including earlier work. Offset is optional.
  Use `nextOffset` when present and restart pagination if `historyHead` changes.
- `?view=commit&oid=...` compares a reachable commit with its first parent or the
  empty tree for a root commit. Supply a full lowercase SHA-1 or SHA-256 identifier.
  An invalid or unreachable commit returns 400 `invalid_commit`.

Unknown or repeated parameters and all POST query parameters return 400.
Use the default GET without a query to obtain a revision for writes.

`POST /sessions/:id/review` accepts the last revision with one explicit action.

- `commit` requires a message and a nonempty list of selected paths in `paths`.
- `pr` requires a title and body. It pushes the isolated branch and requests a draft PR.
  On `pr_failed_after_push`, check GitHub before retrying.

Both actions return a new snapshot. A 409 indicates a state conflict. For
`review_changed` refresh before asking for confirmation again. Resolve
`staged_conflict` in Git first. The server derives paths from the trusted
session and checks the selection against its own snapshot.

### Session agent activity (Desktop D3.2)

`GET /sessions/:id/agents` returns a snapshot of the trusted session's subagent
runs and the current `maxParallel` limit. The existing global `GET /agents`
remains unchanged. Reading the snapshot does not start a model or an MCP server.

Each entry in `runs` has a unique run `id` even when a child is resumed.
`sessionId` identifies the owning session. `childId`, `parentId` (parent run)
and `callId` (task tool call) may be null. For task calls, `tool_started` and tool history carry
`run_id` to match cards to runs even when a model reuses `call_id`. The UI shows `name`, `dynamic`, `background`, `steps`
and `maxSteps`. Times `createdAt`, `startedAt` and `endedAt` use Unix milliseconds.
Missing start or end times are null. Status is one of `queued`, `running`,
`done`, `error`, `cancelled`.

`POST /sessions/:id/agents/:runId/stop` requests cancellation and returns a
snapshot. Cancellation is asynchronous. A repeated request for a known run
is safe. Unknown runs and runs belonging to another session return 404.

### Subagent chat

`GET /sessions/:id/agents/:runId/chat` returns an `AgentChat` snapshot for
one run in the trusted parent session. Poll while the run is queued or running
and fetch once more on completion. Replace the previous snapshot on each poll
because an assistant reply may still be streaming.

```json
{
  "messages": [
    { "role": "task", "text": "Inspect the tests" },
    { "role": "assistant", "text": "Checking the fixtures." },
    { "role": "activity", "text": "read_file" },
    { "role": "user", "text": "Include the client tests" }
  ],
  "canSend": true
}
```

Only the task, public assistant text, tool names and user guidance are included.
Thinking, system or hook context, tool arguments and results are excluded.
Resuming a child creates a separate chat. Runs recorded before chat support
have an empty, read-only transcript.

`POST /sessions/:id/agents/:runId/chat` accepts a JSON body such as
`{"text":"Include the client tests"}` and returns the updated snapshot.
Success means the message was queued for this child. Messages are delivered
in order at the next step, after any outstanding tools finish. Guidance during
a text-only reply can trigger another step within the existing limits.
Cancellation or failure can interrupt delivery.

Both endpoints return 404 for unknown or foreign runs and 403 for untrusted
projects. POST returns 400 for missing, non-string or blank text and 409
(`agent_read_only`) when the child cannot take another step, including queued,
stopping and finished runs. Reading never starts or resumes an agent.

### Plugin library (Desktop D7.2)

All routes require a bearer token, a live session and a trusted workspace. The root comes from the session. Paths below are relative to `/sessions/{id}`. Requests and replies use the strict codecs in [plugins.ts](../packages/protocol/src/plugins.ts). A client without these routes must not emulate activation through the profile editor.

| Route | Effect |
| --- | --- |
| GET `/plugins?query=&cursor=0&limit=40` | Local metadata and catalog entries. Up to 100 cards and an optional next cursor. |
| POST `/plugins/local-source` | Desktop main process only. Requires the additional server source secret. Exchange a system picker result for a short-lived single-use ticket. |
| POST `/extensions/probe` | List MCP tools without invoking them. Login and local logout are explicit. A successful draft check returns a scoped probe ID. |
| POST `/plugins/inspect` | Read a source or apply a matching probe to a pending review. Returns a temporary review with parts and issues. Rechecking replaces the previous ID. |
| POST `/plugins/refresh` | Explicitly refresh a catalog by ticket, HTTPS address or source ID. |
| POST `/plugins/preview-change` | Submit the selected part IDs with the review ID, or a management action with the package ID and expected revision. Returns impact and one-use confirmation bound to session, action and review state. |
| POST `/plugins/apply` | Resubmit the same action including `confirmation` within five minutes. Only favorite toggling omits confirmation. Install and enable are separate actions. |

Expired, reused or changed selections require a new review (409). Invalid packages return 400, forbidden actions 403, unavailable sessions 404 and over-limit requests 413. No background catalog refresh. See [offline package format](plugins.md).

### Session extensions (Desktop D3.1)

`GET /sessions/:id/extensions` reads the trusted session's extension list without
starting a model or MCP server. The response contains `offline` and `items`.
Each item identifies a `kind` (`skill` or `mcp`), a `scope` (`user` or `project`)
and a `name`. Use `enabled` for the saved switch and `shadowed` for name
collisions. Optional MCP status is `pending`, `connected`, `error` or `offline`.
Commands, environment variables, URLs and process output are omitted.

`POST /sessions/:id/extensions` accepts one operation and returns the updated
list. All operations require a scope.

| action | other fields |
| --- | --- |
| `toggle` | `kind`, `name`, `enabled` (boolean) |
| `connect` | MCP `name`, `mode` (`command`, `fastmcp` or `url`), `value`, optional `args`, `refs`, `replaceRevision` |
| `install` | skill source in `value` |

For `command`, omitting `args` keeps legacy shell-style splitting. With an array
(even `[]`), `value` is one executable and each element is a literal argument
(no shell splitting). For `fastmcp`, arguments follow `fastmcp run <script>`.
URL connections reject `args`. Up to 256 arguments of 8192 characters each
are allowed, without CR, LF or NUL. The whole config must fit in 1 MiB.

`refs` maps up to 64 environment keys (command or FastMCP) or HTTP header
names (URL) to environment **variable names**. For example,
`{"X-Token":"SERVICE_TOKEN"}` stores `{"X-Token":"${SERVICE_TOKEN}"}` in
`headers`. Use identifiers like `SERVICE_TOKEN`, never actual credentials.
Existing MCP variable expansion applies when loading the saved configuration.

MCP items may include an opaque `revision`, never the configuration.
Without `replaceRevision`, connect only creates a new entry. To fully replace
an entry, submit the same scope and name with its latest revision as
`replaceRevision`. Omitted settings are discarded. A missing entry, stale
revision or different target returns HTTP 409 `extension_conflict`. Refresh
and reconfirm before retrying. Revisions expire on server restart.

Changes apply to subsequent turns. Refresh the list after a lost response
before retrying an installation.

### Canvas documents (Desktop D6)

A trusted conversation can hold up to 16 documents. Creating one makes the task
visible in the Desktop overview even before the first chat message. Deleting
the session removes its documents and their history.

- To refresh a list, pass a URL-encoded JSON array of cached `{id,version}` pairs
  as `known`. The server may return matching pairs in place of unchanged documents.
  Clients retain the original documents and use the order of the returned list.
  Without this parameter every document includes its content.
- `create` takes a title, format (`markdown`, `text`, `html`, or `code`) and content.
- `save` takes the document id, version and replacement content. Restoring a
  snapshot uses this same action and creates a new version.
- The agent uses the `canvas` tool to suggest changes. The editor submits
  `review` with id, version, change ids and an accept flag. When accepting
  one suggestion the editor may also send replacement text.
- All ranges are half-open UTF-16 offsets. A stale write returns HTTP 409.
  Fetch the current document before retrying. Documents hold up to 262144
  UTF-16 units each. History returns up to 64 snapshots, newest first, with
  timestamps in milliseconds. Version numbers can have gaps.

### Session materials and submissions (Desktop D2)

All routes require the same bearer authentication. The server scopes each
operation to the session in the URL and returns `404` for a session or
material outside that scope. A `Material` contains `id` (server-generated UUID),
`sessionId`, `kind` (`input` or `result`), `displayName`, `mediaType`,
`byteSize` (nonnegative integer), `createdAt` (Unix seconds), and `status`
(`processing`, `ready`, or `failed`). It can also contain `locatorCount`
(nonnegative integer) and `errorCode`. Processing failure codes are
`corrupt`, `password_required`, `no_text`, `limit`, `timeout`, and
`interrupted`.

- Supported input extensions are `.txt`, `.log`, `.md`, `.markdown`, `.csv`,
  `.tsv`, `.pdf`, `.docx`, `.xlsx`, `.pptx`, `.html`, `.htm`, `.png`, `.jpg`, and
  `.jpeg`. The per-file limit is 25 MiB for documents and 5 MiB for images.
- Upload sends the original bytes as the request body. Encode `name`
  (1–255 UTF-16 code units) and the operation UUID `requestId` with
  `URLSearchParams`. Use the file's media type in `Content-Type` when known,
  or `application/octet-stream`. A repeated upload with the same operation
  ID and content returns the existing material. Reuse with different
  content returns `409`.
- Cancel by `requestId` when the material ID is unknown. Cancellation is
  scoped to the session. The route requires a UUID in the `requestId`
  query parameter and returns `400 bad_request` if it is missing or invalid.
  A successful cancellation returns `204 No Content`, including on repeats
  and before the upload reaches the server. It stops matching uploads and
  removes the draft if it exists. Replaying a cancelled upload returns
  `409 upload_cancelled`. Cancelling a reserved or accepted input returns
  `409 material_bound`.
- The list returns `{draft, inputs, results}` with material arrays for
  unattached inputs, accepted inputs, and published results. Poll metadata
  while a material is `processing`.
- The content route returns the original bytes with
  `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.
  A single `Range: bytes=start-end` can request up to 1 MiB of the original.
  A successful partial response uses status 206 and `Content-Range`.
  Delete succeeds only for an unattached input. Deleting an attached input
  or a result returns `409`.
- The user row in the transcript can contain `materials`, an ordered array
  of metadata snapshots taken when the message was accepted. Earlier
  rows may omit it. The model message and turn-event schemas stay the same.

`POST /messages` and `POST /background` both accept optional
`material_ids` (up to ten unique material UUIDs in submission order) and
`client_message_id` (a UUID, required whenever `material_ids` is present).
For CSV/TSV inputs, optional `material_readings` maps a subset of those
UUIDs to objects such as `{"encoding":"windows-1251","separator":";","header":true}`.
All three fields are required. Encoding is `utf-8`, `utf-16le`, `utf-16be` or
`windows-1251`. Separator is comma, semicolon, tab or vertical bar. Header
indicates whether the first row contains column names. The agent receives
these settings and the decoded text. Original bytes remain unchanged.
Omitting the map preserves automatic decoding. Changing the settings on
replay counts as a different submission.

A message can have empty text when it has an attachment. A submission
key is scoped to its session. An exact replay of a reserved or accepted
request returns `409 submission_exists`. Use the submission lookup for
its current status. Reusing the key with different text or a different
ordered list returns `409 submission_conflict`. Requests without these
fields retain their existing behavior.

`GET /sessions/{id}/submissions/{key}` returns
`{status: "reserved" | "accepted" | "interrupted", turnId?: string}`.
Acceptance means the user message and its inputs were recorded together.
An open stream, `turn_started`, and text deltas carry no acceptance receipt.
After a disconnect, check the same key before offering an explicit retry.
A missing or reserved key leaves the outcome unresolved. An interrupted
reservation permits an explicit retry with the same key and payload.

Both `/messages` and `/events` can include `turn_started.run_id`. It matches
`noticeRunId` in the session status so the sender can identify its own streamed
reply even when status updates arrive out of order. It is distinct from
`turn_id` and does not confirm acceptance.

Request errors use `400` for invalid fields, `404` for unavailable objects,
`409` for conflicts or inputs that are still processing, `413` for size or
quota, `415` for unsupported formats, and `422` for a model that cannot
accept an image.

### `POST /sessions/{id}/messages`

Runs one turn. The response is `text/event-stream`: a sequence of turn
events (see "Event catalogue") ending in exactly one of `turn_done`,
`error` or `cancelled` — unless the turn pauses on `approval_needed`, in
which case the *same* response keeps the connection open across the
decision (see "Approval flow"). `images` is a list of
`{"media_type": "image/png" | "image/jpeg" | ..., "data": "<base64>"}`.
`reload_after` asks the agent to be rebuilt once the turn finishes (used
after a config or MCP-server change).

Send `expected_profile` with the reviewed chat's `lead_profile.reviewId`,
or explicit `null` for a chat without a binding. This lets the server reject
a send if another window changed the profile. Omitting the field preserves
legacy behavior. `LunaClient.send` maps `expectedProfile` to this field and
omits it only for `undefined`.

For an explicitly approved summary in a new chat, send `literal_summary: true`
(`literalSummary: true` in the client) alongside `content` and the usual
`client_message_id` for duplicate detection. Only the first message may use
this mode, with up to 8,000 characters and no attachments. Send the exact
reviewed text to `/messages` without dispatching slash commands. The server
skips substitutions, so `/reload` and `@private.md` stay literal. Ordinary
messages omit the flag.

The turn runs in the server, not in the request: the stream only
*follows* it. A client that disconnects merely unsubscribes — the turn
finishes, is logged, and can be replayed with `GET /sessions/{id}/events`.
Each event of the run carries an extra `"index"` (see `/events`), so a
dropped client can resume from the last one it saw. A client that stops
reading is not buffered forever: once its stream has a large backlog (TS
server: half the replay buffer — 2 500 of its 5 000 events — or 32 Mi
characters of event JSON) the server ends that stream without a final
event, and the client re-attaches with `/events?after=`. The cap is kept
within the replay buffer, so a prompt re-attach loses nothing. Out-of-turn events of
the session (`background_done` of a `task(background=true)`, an
`approval_needed` asked by a background subagent) are interleaved as they
happen and carry no `index`. A second message while a turn runs is `409
session_busy`; a turn that cannot be prepared (e.g. a broken project
config) streams a single `error` event.

Order of errors (TS server). Request validation answers with a plain HTTP
error *before* the stream opens: `400 bad_request` (body or `images`),
`403 workdir_not_trusted`, `400 workdir_mismatch`, `409 session_busy`. Once
these pass, the server takes the session lock and opens the stream at once
(the first bytes are a `: ping` comment, so headers reach the client
immediately), and only then prepares the turn (project config, `@mentions`,
`git status`, building the agent). A preparation failure — including a
project `.luna.toml` / `permissions.toml` that does not parse: the turn
fails closed instead of running without the project's sandbox, hooks or
pipeline — is the stream's single `error` event
(`"Не удалось подготовить ход: <Type>: <message>"`). A Python server
prepares before answering, so its headers arrive only after preparation;
clients must not put a header or idle timeout on this stream (the TS client
has none). When the session's `/undo` journal is
off (e.g. the state dir is inside the project), the first streamed turn of
the loaded session starts with a `notice` (level `warn`, no `index`) saying
why (TS server).

```json
→ POST /sessions/s1/messages {"workdir": "/repo", "content": "look", "images": [], "reload_after": false}
← 200 text/event-stream
data: {"event": "turn_started", "turn_id": "t1", "index": 0}

data: {"event": "text_delta", "text": "Looking...", "index": 1}

data: {"event": "turn_done", "usage": {"input": 120, "output": 8, "cache_read": 0, "cache_write": 0, "reasoning": 0}, "cost": 0.0003, "stop_reason": "end", "index": 2}

```

### `POST /sessions/{id}/approve`

Answers a pending `approval_needed`. `call_id` is the opaque id the request
carried (see "Approval flow" for its format when it names a subagent's
call). `decision` is the wire form of a `luna_core.policy.Decision` (see
"Decision format"). The call itself only acknowledges receipt — the
decision's effect (more events, or the turn finishing) arrives on the
still-open `/messages` stream (or on `/events`, for a client that
re-attached). `404` when the session is not loaded or nothing is pending
for that `call_id`; `400 {"error": "bad decision: <why>"}` for a missing `call_id` or a malformed decision.

```json
→ POST /sessions/s1/approve {"call_id": "c2", "decision": {"type": "approve"}}
← 200 {"ok": true}
```

An approval nobody can answer is not kept forever (TS server only): when a
run has been waiting for an approval for 30 minutes with no client watching
it (no open `/messages` stream and no `/events` listener), the server ends
the run `cancelled`. Before the `cancelled` event the run's stream gets a
`notice` (level `warn`) with the text
`cancelled: an approval waited 30 minutes with no client watching`;
the same text is the run's `error` in `GET /agents`. A client that re-attaches with `/events` in
time (or answers on `/approve`) stops the countdown.

### `POST /sessions/{id}/cancel`

When cancelling from a task list, pass the row's `activeRunId` from `GET /sessions?all=1` as the optional query parameter `expected_run`. A mismatch returns `{"cancelled":false}` and leaves the new run alone. Background submissions accept `expected_profile` with the same semantics as foreground submissions.

Asks the running turn to stop. Returns `false` when the session was not
running (not an error) — the stream, if one is open, will still end with a
`cancelled` event once the cancellation is observed.

```json
→ POST /sessions/s1/cancel
← 200 {"cancelled": true}
```

### `GET /sessions/{id}/state`

Status-bar state: current provider/model, plan-mode flag, pinned files, a
pre-rendered usage summary line (thousands of tokens, then the cost when one
is known; `""` before the first model call), how many turns `/undo` can
revert, and whether a turn is running.

A bound chat also returns `lead_profile` (`LeadProfile`) with `name`, `ref`,
`revision`, `reviewId` and `status` (`ready`, `changed`, `removed` or `blocked`).
When verified, `recipients` lists sanitized model destinations for the current binding. If a conversation has no verifiable original route, `/apply` requires a fresh chat even with history confirmation.
Unbound chats and older servers omit it.

```json
→ GET /sessions/s1/state?workdir=/repo
← 200 {"provider": "anthropic", "model": "claude-opus-4", "plan": false,
        "pinned": ["src/main.py"], "usage_summary": "12k in · 3k out · $0.04",
        "undo_depth": 1, "running": false, "access": "ask",
        "offline": false, "warnings": []}
```

`access` is the session's level; `offline` mirrors `[network] offline`, and
`warnings` lists (human-readable) what configured will not work offline: a
provider off the local network, MCP servers that need the network. Both are empty
or `false` online.

### `GET /commands`

Built-in and project-defined slash commands, for help text and
autocomplete. `kind` is one of `"ui"` (handled entirely by the client),
`"read"` (safe mid-turn), `"mutate"` (changes session state) or `"prompt"`
(becomes a message to the agent).

```json
→ GET /commands?workdir=/repo
← 200 {"commands": [{"name": "/plan", "help": "toggle plan mode (blocks writes/execute)", "kind": "mutate"}]}
```

### `POST /sessions/{id}/command`

Runs a slash command and returns its structured result — never prints
directly. The shape mirrors `luna.commands.base.CommandResult.to_json()`:
`text`, `notices`, an optional `choice` (pick one of several options) or
`confirm` (yes/no), an optional `prompt` (re-submit as a message) and
`effects` (side effects the client should reflect, e.g. a plan-mode flip).

`LunaClient.runCommand(sessionId, line, workdir, expectedProfile?)` sends
`expected_profile` as the current `lead_profile.reviewId` or explicit `null`
for an unbound chat. Older clients can omit this field. When supplied,
the server checks the binding before preparing the command and again
before dispatch, including for read commands such as `/btw`. A mismatch
returns `409 profile_conflict` and an unreadable binding returns
`409 profile_blocked`. Refresh the session state and review the recipient
before retrying.

#### Command kinds mid-turn

| Kind | Mid-turn | Notes |
|---|---|---|
| `read` | allowed | answers at once, writes no session state |
| `mutate` | `409 session_busy` | changes session state or files |
| `prompt` | `409 session_busy` | becomes a message to the agent |
| unknown command | `409 session_busy` | answers the usual `неизвестная команда <name> — /help` notice when idle |
| `ui` | `400 client_command` | the client runs it itself; never sent here |

`/undo`, `/redo` and `/rewind` additionally answer `409 session_busy` while
the session has queued or running background tasks (a background run may
still be writing its files). Other errors: `400 bad_request` (the body is
not an object or `line` is not a string). A user command file over 256 KiB
is skipped.

Result fields in short: `text` (markdown to show), `notices` (`{level, text}`),
`choice` / `confirm` (a question — see below), `prompt` (send as a message),
`effects` (a dict of what changed).

- `choice`: `{title, options: [[value, label], …], resubmit}`. The client
  asks the user to pick one option and re-sends `resubmit` with `{value}`
  replaced by the chosen value. An option whose value is `""` is a group
  header: shown, never picked. This is the picker of `/model` and
  `/provider`. It is a field of the result (as in Python), **not** an effect.
- `confirm`: `{question, resubmit, cancelled}`. On "yes" the client re-sends
  `resubmit`; on "no" it shows `cancelled`.
- Known `effects` keys: `plan` (bool, `/plan`), `session` (new id, `/fork`),
  `model` / `provider` (a switch), `need_key` (see below), `undo_depth`
  (`/undo`, `/redo`, `/rewind`), `path` (`/export`), `reload_after_turn`
  (`/init`: rebuild the agent after the turn it asks for), `pinned` (count,
  `/add`, `/drop`), `agent_rebuilt` (`/reload`). Clients ignore
  keys they do not know.

Commands of kind `"mutate"` are refused with `409 session_busy` while a
turn runs — except `/access <level>` that lowers the level (`ask` < `edits` <
`auto` < `full`): it applies from the next tool call of the running turn, while
raising stays `409`; `"read"` commands answer mid-turn (`/steer` queues guidance for the
running turn, `/btw` answers a side question without logging it). `/fork`
answers `effects: {"session": "<new id>"}` — the client switches to it.
`/export` writes a project file (refuses existing files without `--force`), so it has kind `"mutate"`. `/background <prompt>` has kind `"ui"`: the client sends the prompt with
`POST /background` instead.

A project command (`.luna/commands/<name>.md`, kind `"prompt"`, loaded only
for a trusted folder) answers `prompt`: its template with `$ARGUMENTS`
replaced by the argument as plain text, and every `` !`cmd` `` of the
template replaced by that command's stdout (no secret variables, 30 s
timeout, at most 4000 characters). The argument is never part of a command
line; inside `` !`cmd` `` it is the environment variable `ARGUMENTS` — write
`"$ARGUMENTS"` in quotes, since an unquoted value is split into words and
glob patterns in it are expanded.

```json
→ POST /sessions/s1/command {"workdir": "/repo", "line": "/plan on"}
← 200 {"text": "", "notices": [{"level": "info", "text": "plan mode: on"}], "choice": null,
        "confirm": null, "prompt": null, "effects": {"plan": true}}
```

#### `/model` and grouped choices

`/model` without an argument returns one `choice` over the models of every
connected provider (a key is set, or a keyless endpoint answers), the
session's provider first. An option whose value is `""` is a **group
header** (its label is the provider key): clients show it and never let it
be picked. Every other value is `"<provider> <model>"`, re-sent as
`/model <provider> <model>`, which switches provider and model in one
rebuild (`effects: {"model": …, "provider": …}`); `/model <model>` alone
keeps the provider. A switched-to provider without a key answers with
`need_key` (below). A successful `/model` or `/provider` also saves the
choice to the user `config.toml` (not for a project `.luna.toml` provider);
a failed save adds a `warn` notice and the switch stays.

#### The `need_key` effect

`/provider` without an argument returns a `choice` listing **every**
provider of the registry (built-in and `[provider.custom.*]`): ready ones
first (a key is set or none is needed), then the ones that need a key;
registry order inside each group. An option's value is the provider key;
its label marks the current provider (`deepseek  ✓ текущий`) and the
providers without a key (`anthropic  · нужен ключ`). A custom provider from
the project's `.luna.toml` is labelled with its host
(`myproxy  · из проекта (api.example.com) · нужен ключ`): its key never comes
from the environment, only from `credentials.toml` under its own name and only
when the `base_url` stored with it (normalised: lowercase scheme and host,
port, path without a trailing slash) equals the provider's. So another project
reusing the name with a different endpoint gets `need_key`, never the key. Its
`need_key` has `"env_var": null` and `"hint": "ключ для <host>"`;
`POST /credentials` for it stores the binding. Skipped project entries come as `warn`
notices.

`/provider <key>` for a provider that needs a key and has none (neither in
its environment variable nor in `credentials.toml`) does not switch. It
answers a neutral `dim` notice suggesting `luna config set-key` (enough for
a client that cannot ask) and an effect:

```json
← 200 {"text": "", "notices": [{"level": "dim", "text": "нужен ключ для anthropic — luna config set-key anthropic"}],
        "choice": null, "confirm": null, "prompt": null,
        "effects": {"need_key": {"provider": "anthropic", "env_var": "ANTHROPIC_API_KEY",
                                 "hint": "Где взять ключ: https://console.anthropic.com/settings/keys",
                                 "path": "~/.config/luna/credentials.toml"}}}
```

An interactive client asks for the key with masked input (it may replace
the notice with its own wording), sends it with `POST /credentials` and
re-runs `/provider <key>`. **The key is never sent as a command line**: a
command line lands in the transcript, the event log and the history.

### `POST /credentials`

Stores a provider's API key in the server's `credentials.toml` (mode
`0600`, the same file as `luna config set-key`). The file is replaced
atomically under an inter-process lock. The key is not exported to
`os.environ` and never logged; error answers carry only a code. The next
switch to that provider (`/provider <key>`) builds the agent with the new
key. `workdir` is optional: when given, it is trust-checked like on every
other route and the project's custom providers (`.luna.toml`) are known too;
without it (a desktop client on a clean install) only the user-level providers
(built-in and the user `config.toml`) are known and no trust is needed.

```json
→ POST /credentials {"workdir": "/repo", "provider": "anthropic", "key": "sk-ant-…"}
← 200 {"ok": true, "provider": "anthropic"}
```

Surrounding whitespace is stripped. Errors: `400 bad_request` (the body is
not a JSON object, `provider`/`key` are not strings), `400 unknown_provider`,
`400 key_not_needed` (e.g. `ollama`), `400 empty_key`, `400 bad_key` (only
printable ASCII without spaces is accepted), `413 too_large` (body over
8 KiB), `500 cannot_store`. Without the bearer token: `401`, as on every
route.

### `GET /sessions/{id}/queue` and `POST /sessions/{id}/queue`

GET returns a snapshot of the shared conversation queue. POST applies one
`QueueAction` and returns the updated `MessageQueue`. See
`packages/protocol/src/queue.ts` for the wire types. Use `_` as the session
ID to read or change the global mode without opening a conversation.

```json
→ POST /sessions/s1/queue {"action":"send","source":"desktop","requestId":"r1","body":{"workdir":"/repo","content":"Only March"}}
← 200 {"sessionId":"s1","mode":"queue","paused":false,"items":[{"id":17,"source":"desktop","content":"Only March","attachments":0,"now":false}]}
→ POST /sessions/s1/queue {"action":"now","id":17}
```

Keep the same request ID, source and session when retrying an uncertain send.
Pending messages survive a restart in the local journal. A snapshot includes
attachment counts only. The client refreshes on a changed `queueRevision` in
the status stream. The server rechecks access and conversation settings
before dispatch.

The default mode is `queue`. The `interrupt` mode, an explicit `now: true`
on send or the `now` action interrupts the active turn, waits for it to stop
and submits the selected text unchanged in the same conversation. No text
is interpreted as a stop command by the queue. Already completed operations
are preserved. Other pending messages pause after an interruption.

### `POST /sessions/{id}/background`

Starts a turn detached from the calling client: the session keeps running
after this request returns, and any client can attach to it later with
`GET /sessions/{id}/events`. The response is run info, not a stream. The
body takes the same optional `images` / `reload_after` and D2 submission fields
as `/messages`. A session that already runs is `409 session_busy`.

```json
→ POST /sessions/s1/background {"workdir": "/repo", "content": "run the full test suite"}
← 200 {"session_id": "s1", "label": "run the full test suite", "status": "running",
        "started": 1760000000.0, "finished": null, "error": "", "cost": 0.0, "text": "",
        "origin": "background"}
```

### `GET /agents`

Every background session run and every background subagent task, across
the whole server — for a dashboard of "what's running". `runs` are detached
sessions (`luna_core.background.RunInfo`: `session_id`, `label`, `status`
— `queued`/`running`/`waiting`/`done`/`failed`/`cancelled` —, `started`,
`finished`, `error`, `cost`, `text`, `origin` — `"background"` for a run started
with `POST /background`, `"message"` for an ordinary streamed turn, which is
listed here too); `tasks` are `task(background=true)`
subagent calls (`luna_core.background.TaskInfo`: `handle`, `label`,
`session_id`, `status`, `started`, `finished`, `ok`, `summary`).

```json
→ GET /agents
← 200 {"runs": [{"session_id": "s1", "label": "run the full test suite", "status": "running",
                  "started": 1760000000.0, "finished": null, "error": "", "cost": 0.0, "text": "",
                  "origin": "background"}],
        "tasks": []}
```

### `GET /sessions/{id}/events`

Attaches to a background run: `after` (default `-1`, meaning "from the
start") is the last `index` the client already has. The response is
`text/event-stream` — every buffered event with `index > after`, replayed
immediately, followed by live events as they happen, until the run ends or
the connection is dropped. Each event carries an extra `"index"` field (a
monotonic counter per session, across runs) so a client can resume with a
later `after` if the connection drops. After the replay come the session's
out-of-turn approvals still waiting for a decision (background subagents;
no `index`), then — while the run is live — new events, until its final
one. For a session that is not running the response ends after the replay.
A run that died without a final event (an unexpected server-side
exception) is closed with a synthetic `error` (or `cancelled`) event. A
listener here keeps a run that waits for an approval alive; with no
listener for 30 minutes the run ends `cancelled` (see
`POST /sessions/{id}/approve`).

The replay buffer holds the last events of the run (TS server: 5 000). When
events of the run with `index > after` have already left it, the replay
starts with a `notice` (level `warn`, no `index`) naming them — e.g.
`"events 0–5 of this run are no longer in the server's replay buffer"` —
and then continues with the oldest retained event; a gap is never silent.
(TS server; a Python server replays what it has without the notice.)

```json
→ GET /sessions/s1/events?after=2
← 200 text/event-stream
data: {"event": "text_delta", "text": "...", "index": 3}

data: {"event": "turn_done", "usage": {...}, "cost": 0.0003, "stop_reason": "end", "index": 4}

```

## SSE framing

Streams use the plain SSE `data:` field only — no `event:`, `id:` or
`retry:` lines, and no multi-line `data:` blocks (each event is one
`json.dumps`, on one line). One event is one frame:

```
data: <json>\n\n
```

A client reads line by line, takes lines starting with `data:`, strips the
prefix and surrounding whitespace, and `json.loads`s the rest; blank lines
are frame separators and are otherwise ignored. This is exactly what
`LunaClient._stream` does, and is deliberately simpler than full SSE (no
reconnection ids, no named events) because reconnection is handled instead
by `GET /sessions/{id}/events?after=`, which replays any run — a dropped
`/messages` stream is resumed there, never by re-sending the message.

## Event catalogue

Every event is a JSON object with a string `"event"` field naming it, plus
the fields below. `luna_core.protocol.EVENT_FIELDS` is the machine-readable
version of this table (required fields and their Python types);
`luna_core.protocol.validate_event` checks an object against it and raises
`ValueError` on any mismatch; `schema/events.schema.json` is the same table
as a JSON Schema `oneOf`. All three are generated from, and tested against,
`luna_core.events.to_wire`.

### `turn_started`

The turn began. Fields: `turn_id` (str) — identifies the turn for undo/redo
and for matching it up in the session's event log.

```json
{"event": "turn_started", "turn_id": "t1"}
```

### `text_delta`

A piece of the assistant's answer text, to append to the message being
built. Fields: `text` (str).

```json
{"event": "text_delta", "text": "hi"}
```

### `thinking_delta`

A piece of the model's reasoning (shown dimmed/collapsed by convention).
Fields: `text` (str). (The provider-level event also carries a `signature`
on its last piece for providers that require it on the next request; the
wire form does not expose it — it is replayed internally, not by clients.)

```json
{"event": "thinking_delta", "text": "hm"}
```

### `tool_started`

A tool call started running. Fields: `call_id` (str, opaque — echo it back
verbatim, never parse it), `name` (str), `args` (dict, the raw call
arguments), `args_preview` (str, a short human-readable rendering of
`args` for a transcript line).

```json
{"event": "tool_started", "call_id": "c1", "name": "ls", "args": {"path": "."}, "args_preview": "."}
```

### `tool_finished`

A tool call finished (successfully or not). Fields: `call_id` (str),
`name` (str), `ok` (bool), `detail` (str, the result text or error
message, possibly truncated), `duration` (number, seconds).

```json
{"event": "tool_finished", "call_id": "c1", "name": "ls", "ok": true, "detail": "3 entries", "duration": 0.1}
```

### `approval_needed`

The turn is paused waiting for a decision on one or more pending tool
calls. Fields: `value` (dict) with an `action_requests` list, each item
`{"call_id", "name", "args", "description", "suggested_rule"}`, plus an
optional `suggested_rules` list.
`call_id` is an **opaque string** — treat it as a bag of bytes to echo
back on `POST /sessions/{id}/approve`, never parse or construct it.
In particular, when the call comes from a subagent the parent session
adopted, the id the client sees is `"<child_session_id>:<call_id>"`
(colon-joined); the parent `Session.decide` strips that prefix itself to
route the decision to the right child. A client never needs to know this
— it only needs to pass the string back unchanged. `suggested_rule` is a
ready-made permission rule (e.g. `"execute:ls *"`) a client can offer to
persist via `"always"` on the decision. For a compound shell command one
rule is not enough (`cd src && ls` needs `execute:cd *` and `execute:ls *`):
then the item also carries `suggested_rules`, every rule the call needs
that is not allowed yet (absent when there is nothing beyond
`suggested_rule`). A client should show them all, and keeps sending just
`"always": <suggested_rule>` — the server treats that exact value as
"always allow this call" and saves every rule in `suggested_rules`; any
other `always` string is saved on its own. Older clients that ignore the
new field therefore get the full behaviour unchanged. `suggested_rules` is
also absent when some command of the line has no safe rule (a glob or
quoted program name, a variable, a command runner such as `bash`, `sudo`
or `xargs`). The server never saves an `execute` allow rule that names
anything but a plain program (`execute:* *`, `execute:bash *`, ...),
whatever `always` says; the call still runs once and the turn gets a
`notice` saying the rule was not saved.

```json
{"event": "approval_needed", "value": {"action_requests": [
  {"call_id": "c2", "name": "execute", "args": {"command": "ls"}, "description": "ls",
   "suggested_rule": "execute:ls *"},
  {"call_id": "c3", "name": "execute", "args": {"command": "cd src && ls"},
   "description": "cd src && ls", "suggested_rule": "execute:cd *",
   "suggested_rules": ["execute:cd *", "execute:ls *"]}
]}}
```

### `todos`

The agent's plan (as written by its `write_todos` tool) changed. Fields:
`todos` (list of `{"content", "status"}`, `status` one of
`"pending"`/`"in_progress"`/`"completed"`).

```json
{"event": "todos", "todos": [{"content": "x", "status": "pending"}]}
```

### `notice`

A short status line for the user (not part of the transcript). Fields:
`level` (str, one of `"dim"`, `"info"`, `"ok"`, `"warn"`, `"error"`),
`text` (str).

Luna notices queued for the user (auto-profiles: a profile saved or turned
off, possibly by another session or a background analysis) are sent by the
next turn started with `POST /messages`, as `notice` events right before its
`turn_done` / `error`; each is sent once and also logged, so
`GET /sessions/{id}/messages` lists it again. A run started with
`POST /background` leaves them queued.

```json
{"event": "notice", "level": "info", "text": "note"}
```

### `usage_delta`

Token usage for the model request that just finished. Fields: `usage`
(dict: `input`, `output`, `cache_read`, `cache_write`, `reasoning`, all
int). A turn can emit several of these (one per model round-trip); sum them
for the turn total, or just use `turn_done`'s `usage`, which already is
that sum.

```json
{"event": "usage_delta", "usage": {"input": 1, "output": 2, "cache_read": 0, "cache_write": 0, "reasoning": 0}}
```

### `compacted`

Older history was summarised to free context room. Fields: `summary`
(str), `removed` (int, how many messages left the model's context — they
are still in the event log, just no longer sent to the model).

```json
{"event": "compacted", "summary": "s", "removed": 3}
```

### `background_done`

A `task(background=true)` subagent call finished while this turn kept
running. Fields: `handle` (str, opaque), `ok` (bool), `summary` (str,
truncated result text). This is distinct from a background *session* run
finishing — that is observed via `/agents` and, if attached, the
`turn_done`/`error`/`cancelled` that ends its own event stream.

```json
{"event": "background_done", "handle": "h", "ok": true, "summary": "ok"}
```

### `reload_requested`

A tool asked for the agent to be rebuilt (e.g. a new MCP server or skill
was registered mid-turn). No fields beyond `"event"`. A client that owns
the agent process should rebuild it once the turn ends (or immediately,
for a server that supports hot reload); `POST /sessions/{id}/messages`'s
`reload_after` flag is how a client pre-arranges this itself.

```json
{"event": "reload_requested"}
```

### `turn_done`

The turn finished normally — the last event of a successful stream.
Fields: `usage` (dict, the turn's total, same shape as `usage_delta`),
`cost` (number or `null` — `null` when no price is known for the model),
`stop_reason` (str, one of `"end"`, `"tool_use"`, `"max_tokens"`,
`"refusal"`), and, optionally, `price_source` (str — where the price of the
model that actually ran the turn, after role switches, came from:
`"override"` for `[model.pricing]`, `"cache"` for the OpenRouter price
cache, `"catalog"` for the built-in `models.toml`; absent when no price is
known; TS server only — clients must tolerate its absence and ignore values
they do not know).

```json
{"event": "turn_done", "usage": {"input": 1, "output": 2, "cache_read": 0, "cache_write": 0, "reasoning": 0}, "cost": 0.01, "stop_reason": "end"}
```

### `error`

The turn failed — the last event of a failed stream; the session's log
stays consistent (any dangling tool call is patched with a synthetic
"cancelled" result). Fields: `message` (str, human-readable), `kind` (str
— a `luna_core.errors.ProviderError` kind: `"auth"`, `"rate_limit"`,
`"context_length"`, `"bad_request"`, `"server"`, `"network"`, or
`"unknown"`; defaults to `"error"` for a non-provider failure).

```json
{"event": "error", "message": "boom", "kind": "server"}
```

### `cancelled`

The turn was cancelled by the user — the last event of a cancelled
stream. No fields beyond `"event"`.

```json
{"event": "cancelled"}
```

## Approval flow

1. The agent wants to run a tool the policy marks `ask` (or always asks
   for, e.g. `execute`). The `POST /sessions/{id}/messages` stream emits
   `approval_needed` and then goes quiet — the HTTP connection stays open,
   it just has nothing more to send yet.
2. The client shows the pending request(s) to the user and lets them
   decide.
3. The client calls `POST /sessions/{id}/approve` with the request's
   `call_id` (opaque — see `approval_needed` above) and a decision (see
   "Decision format" below).
4. The approve call returns `{"ok": true}` immediately — it only
   acknowledges that the decision was recorded.
5. The *original* `/messages` stream resumes: the tool runs (or is
   skipped/edited per the decision) and streaming continues until the next
   `approval_needed`, or the turn ends in `turn_done`/`error`/`cancelled`.

A turn can pause more than once; a turn can also have several pending
requests at once (batched tool calls) — `action_requests` is a list for
exactly that reason, though today's agent asks one at a time in practice.
If the client's connection to the `/messages` stream drops while a
decision is pending, the turn keeps waiting: the decision can still be
submitted (the session holds it), and the client re-attaches with
`GET /sessions/{id}/events?after=<last index seen>` to see what happens
next — every turn runs in the server, streamed or not.

## Cancellation

`POST /sessions/{id}/cancel` asks the running turn to stop at the next safe
point (between tool calls, or by interrupting the model stream). It
returns `true` if a turn was running, `false` if the session was idle —
either way it is safe to call. The in-flight `/messages` stream (if any)
ends with a `cancelled` event; any tool call left dangling gets a synthetic
"cancelled" result in the session's log so the transcript (and the next
turn's context) stays consistent. Cancelling also resolves any pending
approval the turn was waiting on.

## Background runs

A session can run a whole turn **detached from any client**:

- `POST /sessions/{id}/background` starts it and returns immediately with
  run info (`status: "queued"` moving to `"running"`); no client needs to
  stay connected.
- `GET /agents` lists every such run (plus subagent background tasks) on
  the server, for a "what's in flight" view.
- `GET /sessions/{id}/events?after=` attaches to one run's event stream:
  every event the run has produced so far with `index > after` (default
  `-1`, i.e. everything), replayed first, then live events, ending the
  same way a normal turn would (`turn_done`/`error`/`cancelled`). Any
  number of clients can attach at once; none of them owns the run, so
  disconnecting never cancels it — only `POST /sessions/{id}/cancel` does.
- Each buffered/live event carries an extra `"index"` (monotonic per
  session, across every run that session has had) so a client that drops
  and reconnects can resume exactly where it left off by passing the last
  `index` it saw as the new `after`.
- A finished run's info and buffered events are kept for a bounded number
  of most-recently-finished runs (server-side retention), after which an
  old run's id answers `GET /sessions/{id}/events` as if it never
  happened — clients should not rely on indefinite replay.

`LunaClient.background()` starts one; `LunaClient.agents()` lists them;
`LunaClient.attach(session_id, after=...)` replays and follows one.

## Decision format

A decision answers one `approval_needed` request. Wire form (see
`luna_core.policy.Decision.to_dict` / `.from_dict`):

| `type` | Extra fields | Meaning |
|---|---|---|
| `"approve"` | `"always"`? (str, a permission rule) | Run the call as proposed. `always`, when given, persists the rule so future matching calls skip approval. |
| `"edit"` | `"args"` (dict), `"always"`? (str) | Run the call with these arguments instead of the ones proposed. `always`, when given, persists the rule just like on `approve`. |
| `"reject"` | `"message"`? (str) | Do not run the call; the model sees `message` as the tool's result (empty string if omitted). |

```json
{"type": "approve"}
{"type": "approve", "always": "execute:ls *"}
{"type": "edit", "args": {"command": "ls -la"}}
{"type": "reject", "message": "not needed"}
```

`LunaClient.decide(session_id, call_id, decision)` accepts either a
`luna_core.policy.Decision` instance or an already-wire dict.

## See also

- `schema/events.schema.json` — the same event table as a JSON Schema
  (draft 2020-12, `oneOf` of one variant per event), generated by
  `python -m luna_core.protocol` and kept in sync by
  `packages/luna-core/tests/test_protocol.py`.
- `luna_core.protocol` — `PROTOCOL_VERSION`, `EVENT_FIELDS`,
  `validate_event`, `json_schema`.
- `luna_core.client.LunaClient` — the reference client for this API; see
  `packages/luna-core/src/luna_core/client.py` and its tests
  (`packages/luna-core/tests/test_client.py`) for a runnable example of
  every call in this document.
- `luna_core.policy.Decision` — the decision type `LunaClient.decide`
  accepts.
- `luna_core.events.to_wire` — produces every event this document
  describes; it is the actual source of truth, this document and the
  schema are its specification written down.
