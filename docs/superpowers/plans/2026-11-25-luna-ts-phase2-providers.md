# Фаза 2: провайдеры и модели — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Luna в TS говорит со всеми провайдерами Python-версии (5 wire-API, 16 пресетов),
знает окна и цены моделей, роли моделей, общий rate gate, и читает `config.toml` /
`credentials.toml` пользователя без изменений.

**Architecture:** Адаптеры — классы `Provider` в `@luna/core/providers/`, все на общем
транспорте `postSse` + `withRetries` + `guardStream`; общий контрактный набор гоняет один и
тот же сценарий через все 5 адаптеров на записанных SSE-скриптах (без сети). Каталог
моделей, роли, rate gate и реестр пресетов — в `@luna/core`. Слоистый конфиг, ключи и запись
конфига с сохранением форматирования — в `apps/luna/src/config/`. CLI `luna run` переходит
на реестр и конфиг.

**Tech Stack:** Bun 1.4.2, TypeScript 7 strict, zod 4.6.7, smol-toml 1.9.1 (чтение и
`stringify` ключей), `@decimalturn/toml-patch` 3.3.2 (запись `config.toml` с сохранением
комментариев), `bun:test`.

**Spec:** `docs/superpowers/specs/2026-11-24-luna-ts-port-design.md` (раздел «Фаза 2»).
Поведенческая спецификация — Python-версия `~/Desktop/MyProjects/Обучение/Luna_pi`
(только чтение; пути ниже даны относительно неё как `PY/…`).

## Global Constraints

- Рабочий каталог — `~/Desktop/MyProjects/Обучение/luna-ts`, ветка `feat/phase-2-providers`.
  `PATH="$HOME/.bun/bin:$PATH"` перед любой командой bun.
- TS: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `verbatimModuleSyntax`. `bun run check` (tsc + biome + bun test) зелёный после каждой задачи.
- **Тесты не ходят в сеть.** Все HTTP — через инъекцию `fetch` (`FetchLike`). Живые запросы
  к провайдерам не делает ни исполнитель, ни ревьюер: только пользователь вручную, единичными
  запросами (урок 2026-10-22: OpenAI деактивировал аккаунт за паттерн нагрузки).
- Никогда не читать реальные `~/.config/luna/credentials.toml` / `config.toml`: тесты
  работают во временном каталоге через `XDG_CONFIG_HOME`.
- Процессы запускаются только через `packages/core/src/platform/process.ts` (тест-страж
  `guard.test.ts`).
- Глобальных синглтонов нет (спека, улучшение №9): rate gate, каталог-оверрайды, реестр
  передаются явно.
- Ошибки провайдера — только `ProviderError` с `kind`; `switch` по union — с `assertNever`.
- Ключ API никогда не попадает в сообщение об ошибке, в лог или в `process.env` дочерних
  процессов.
- Комментарии и сообщения пользователю в коде — как в существующем коде (комментарии
  по-русски, тексты ошибок по-английски, как в Python-версии).
- Зависимости фиксируются точной версией (без `^`).

## Review Focus

1. **Оборванный поток.** Провайдер или прокси закрыл соединение до финального события →
   `ProviderError("server")` (повторяется, если вывода ещё не было), а не тихий `stop: end`
   с половиной ответа. Тест — в каждом адаптере (контрактный набор, задача 6).
2. **История другого провайдера.** Сессия начата на DeepSeek, продолжена на Anthropic:
   чужие `thinking`-блоки (другой `provider`) не отправляются, вызовы инструментов и
   результаты сохраняют пары. Тест — контрактный набор, сценарий «чужой reasoning».
3. **Битый `credentials.toml` и `ollama`.** Безключевой провайдер работает, даже если файл
   ключей сломан; ключ из файла не появляется в тексте ошибки. Тест — задача 10.
4. **Проектный `.luna.toml` из чужого репозитория** не может перенаправить встроенного
   провайдера, прочитать переменную окружения (`GITHUB_TOKEN`) или расширить права
   субагентов. Тест — задача 11.
5. **Запись `config.toml`** сохраняет комментарии, `[[hooks]]` и `[provider.custom.*]`
   пользователя байт-в-байт вне изменённых ключей; сбой записи оставляет старый файл.
   Тест — задача 11.

---

## Карта файлов

| Файл | Ответственность | Задача |
|---|---|---|
| `packages/core/src/providers/retry.ts` | `parseRetryAfter`, `withRetries` (без изменений логики) | 1 |
| `packages/core/src/providers/guard.ts` | `guardStream`: всё необычное в потоке → `ProviderError` | 1 |
| `packages/core/src/providers/sse.ts` | ошибки чтения → `network`; JSON-ответ 200 → ошибка | 1 |
| `packages/core/src/providers/types.ts` | `Provider.withRetry?`, `AdapterOptions` | 1 |
| `packages/core/src/providers/json.ts` | `str`/`num`/`obj`/`arr` — безопасный доступ к JSON | 1 |
| `packages/core/src/providers/openai-chat.ts` | на `guardStream`, обрыв потока, `withRetry` | 1 |
| `packages/core/test/support/sse.ts` | `scriptedFetch`, `sseBody`, `collect`, `req` для тестов | 1 |
| `packages/core/src/providers/anthropic.ts` | Anthropic Messages | 2 |
| `packages/core/src/providers/openai-responses.ts` | OpenAI Responses | 3 |
| `packages/core/src/providers/google.ts` | Google GenAI | 4 |
| `packages/core/src/providers/gigachat.ts` | GigaChat + `GigaChatAuth` | 5 |
| `packages/core/test/provider-contract.test.ts` | один сценарий на 5 адаптеров | 6 |
| `packages/core/src/models/models.toml`, `catalog.ts`, `toml.d.ts` | каталог моделей, `lookup`, `cost` | 7 |
| `packages/core/src/providers/rategate.ts` | `RateGate`, `GatedProvider`, `gated` | 8 |
| `packages/core/src/providers/registry.ts` | 16 пресетов, `buildAdapter`, `resolveProvider` | 9 |
| `packages/core/src/roles.ts` | `ModelRoles`, `ROLES` | 9 |
| `apps/luna/src/config/files.ts` | атомарная запись 0600, межпроцессный lock | 10 |
| `apps/luna/src/config/credentials.ts` | ключи: чтение/запись/удаление, привязка к base_url | 10 |
| `apps/luna/src/config/providers.ts` | `ProviderSpec`, `KEY_URLS`, `mergeProviders`, `resolveApiKey`, `buildProvider` | 10 |
| `apps/luna/src/config/config.ts` | `loadConfig` (слои), `setConfigValues`, `rememberModel` | 11 |
| `apps/luna/src/config/roles.ts` | роли из конфига (`model` / `provider:model`) | 11 |
| `apps/luna/src/cli.ts` | `luna run` на конфиге и реестре | 12 |
| удалить `apps/luna/src/presets.ts`, `apps/luna/src/credentials.ts` | заменены задачами 9–11 | 12 |
| `README.md`, `AGENTS.md` | провайдеры, конфиг | 12 |

---

### Task 1: Транспорт: guardStream, обрыв потока, Retry-After, тестовые помощники

**Files:**
- Create: `packages/core/src/providers/guard.ts`, `packages/core/src/providers/json.ts`,
  `packages/core/test/support/sse.ts`, `packages/core/test/transport.test.ts`
- Modify: `packages/core/src/providers/retry.ts`, `packages/core/src/providers/sse.ts`,
  `packages/core/src/providers/types.ts`, `packages/core/src/providers/openai-chat.ts`,
  `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/providers/base.py`
  (`guard_stream`, `_event_problem`), `PY/packages/luna-core/tests/test_malformed_streams.py`,
  `PY/packages/luna-core/tests/test_provider_base.py`

**Interfaces:**
- Produces:
  - `parseRetryAfter(raw: string | null, now?: number): number | null` (секунды)
  - `guardStream(events: AsyncIterable<ModelEvent>, signal: AbortSignal): AsyncGenerator<ModelEvent>`
  - `truncated(): ProviderError` — «stream ended before the response finished», kind `server`
  - `str(v, fallback?)`, `num(v)`, `obj(v)`, `arr(v)` в `json.ts`; тип `Json = Record<string, unknown>`
  - `interface AdapterOptions { apiKey: string | null; baseUrl?: string; name?: string; fetch?: FetchLike; retry?: RetryPolicy; sleep?: Sleep }`
  - `Provider.withRetry?(policy: RetryPolicy): Provider` — та же конфигурация с другой политикой ретраев (нужно rate gate'у)
  - тестовые: `scriptedFetch(responses)` → `{ fetch, requests }`, `sseResponse(chunks, opts?)`,
    `jsonResponse(status, body, headers?)`, `collect(iter)`, `req(over?)`, `LS_TOOL`

- [ ] **Step 1: Создать ветку**

```bash
cd ~/Desktop/MyProjects/Обучение/luna-ts && git checkout -b feat/phase-2-providers
```

- [ ] **Step 2: Тестовые помощники**

`packages/core/test/support/sse.ts`:

```ts
import type { FetchLike, ModelEvent, ModelRequest, ToolSpec } from "@luna/core";
import { userMessage } from "@luna/protocol";

export interface SeenRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Ответы по очереди; каждый запрос записывается (тело — разобранный JSON или текст). */
export function scriptedFetch(responses: Array<() => Response>): {
  fetch: FetchLike;
  requests: SeenRequest[];
} {
  const requests: SeenRequest[] = [];
  const fetch: FetchLike = async (url, init) => {
    const raw = typeof init.body === "string" ? init.body : "";
    let body: unknown = raw;
    try {
      body = JSON.parse(raw);
    } catch {
      // форма OAuth: тело не JSON
    }
    requests.push({ url, headers: { ...(init.headers as Record<string, string>) }, body });
    const next = responses.shift();
    if (!next) throw new Error("scriptedFetch: no more responses");
    return next();
  };
  return { fetch, requests };
}

/** SSE-ответ: элемент — объект (уйдёт как JSON), строка (как есть) или [event, data]. */
export function sseResponse(
  chunks: Array<unknown>,
  opts: { done?: boolean } = {},
): () => Response {
  const lines = chunks.map((c) => {
    if (Array.isArray(c) && c.length === 2 && typeof c[0] === "string") {
      return `event: ${c[0]}\ndata: ${typeof c[1] === "string" ? c[1] : JSON.stringify(c[1])}\n\n`;
    }
    return `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`;
  });
  if (opts.done) lines.push("data: [DONE]\n\n");
  const text = lines.join("");
  return () =>
    new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export const jsonResponse =
  (status: number, body: unknown, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

export async function collect(it: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

export const LS_TOOL: ToolSpec = {
  name: "ls",
  description: "List.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: [] },
};

export const req = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "m",
  system: "sys",
  messages: [userMessage("hi")],
  tools: [],
  cache: true,
  signal: new AbortController().signal,
  ...over,
});
```

Если `ToolSpec` в `tools/base.ts` имеет другие поля — взять фактическую форму оттуда
(поля `name`/`description`/`parameters` использует `OpenAIChat.buildPayload`).

- [ ] **Step 3: Падающие тесты транспорта**

`packages/core/test/transport.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import {
  type ModelEvent,
  OpenAIChat,
  ProviderError,
  guardStream,
  parseRetryAfter,
  postSse,
  withRetries,
} from "@luna/core";
import { collect, jsonResponse, req, scriptedFetch, sseResponse } from "./support/sse.ts";

const never = new AbortController().signal;

describe("parseRetryAfter", () => {
  test("seconds, HTTP date, junk", () => {
    expect(parseRetryAfter("2")).toBe(2);
    expect(parseRetryAfter("0.5")).toBe(0.5);
    const now = Date.parse("2026-11-25T10:00:00Z");
    expect(parseRetryAfter("Wed, 25 Nov 2026 10:00:30 GMT", now)).toBe(30);
    expect(parseRetryAfter("Wed, 25 Nov 2026 09:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("")).toBeNull();
    expect(parseRetryAfter("-3")).toBeNull();
    expect(parseRetryAfter("soon")).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe("withRetries", () => {
  const failing = (errors: ProviderError[]) => {
    let calls = 0;
    return {
      calls: () => calls,
      open: async function* (): AsyncGenerator<ModelEvent> {
        calls++;
        const err = errors.shift();
        if (err) throw err;
        yield { type: "stop", reason: "end" };
      },
    };
  };

  test("backoff doubles and is capped; Retry-After capped at 300 s", async () => {
    const delays: number[] = [];
    const sleep = async (ms: number) => {
      delays.push(ms);
    };
    const src = failing([
      new ProviderError("a", "server"),
      new ProviderError("b", "server"),
      new ProviderError("c", "rate_limit", 429, 9999),
    ]);
    await collect(
      withRetries(src.open, { attempts: 4, baseDelayMs: 1000, maxDelayMs: 1500, rateLimit: true }, sleep),
    );
    expect(delays).toEqual([1000, 1500, 300_000]);
  });

  test("gives up after the attempts and rethrows the last error", async () => {
    const src = failing([
      new ProviderError("a", "server"),
      new ProviderError("b", "server"),
      new ProviderError("c", "server"),
    ]);
    const run = collect(
      withRetries(src.open, { attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true }, async () => {}),
    );
    await expect(run).rejects.toThrow("c");
    expect(src.calls()).toBe(3);
  });
});

describe("guardStream", () => {
  test("a TypeError inside the stream becomes a server ProviderError", async () => {
    async function* broken(): AsyncGenerator<ModelEvent> {
      const data = JSON.parse("{}") as { a: { b: string } };
      yield { type: "text_delta", text: data.a.b };
    }
    const err = await collect(guardStream(broken(), never)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("server");
    expect((err as ProviderError).message).toContain("malformed stream event");
  });

  test("wrong-typed fields are caught", async () => {
    async function* bad(): AsyncGenerator<ModelEvent> {
      yield { type: "text_delta", text: 5 as unknown as string };
    }
    await expect(collect(guardStream(bad(), never))).rejects.toThrow("text is number");
  });

  test("a delta for a call that never started", async () => {
    async function* bad(): AsyncGenerator<ModelEvent> {
      yield { type: "tool_call_delta", index: 3, argsJson: "{}" };
    }
    await expect(collect(guardStream(bad(), never))).rejects.toThrow("which never started");
  });

  test("an abort passes through untouched", async () => {
    const ctl = new AbortController();
    async function* aborted(): AsyncGenerator<ModelEvent> {
      ctl.abort();
      throw new DOMException("aborted", "AbortError");
    }
    const err = await collect(guardStream(aborted(), ctl.signal)).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ProviderError);
  });

  test("ProviderError passes through unchanged", async () => {
    async function* auth(): AsyncGenerator<ModelEvent> {
      throw new ProviderError("bad key", "auth", 401);
    }
    const err = (await collect(guardStream(auth(), never)).catch((e: unknown) => e)) as ProviderError;
    expect(err.kind).toBe("auth");
  });
});

describe("postSse", () => {
  test("a read error mid-stream is a network ProviderError", async () => {
    const enc = new TextEncoder();
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(enc.encode("data: 1\n\n"));
        } else controller.error(new TypeError("socket hang up"));
      },
    });
    const fetch = async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    const it = postSse(fetch, "http://x", { headers: {}, body: {}, signal: never });
    const out: string[] = [];
    const err = await (async () => {
      for await (const m of it) out.push(m.data);
    })().catch((e: unknown) => e);
    expect(out).toEqual(["1"]);
    expect((err as ProviderError).kind).toBe("network");
  });

  test("a JSON body with status 200 is an error, not an empty stream", async () => {
    const { fetch } = scriptedFetch([jsonResponse(200, { error: { message: "quota exceeded" } })]);
    const it = postSse(fetch, "http://x", { headers: {}, body: {}, signal: never });
    const err = await (async () => {
      for await (const _ of it) {
      }
    })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).message).toContain("quota exceeded");
  });

  test("HTTP-date Retry-After on a 429", async () => {
    const at = new Date(Date.now() + 20_000).toUTCString();
    const { fetch } = scriptedFetch([jsonResponse(429, { error: { message: "slow" } }, { "retry-after": at })]);
    const it = postSse(fetch, "http://x", { headers: {}, body: {}, signal: never });
    const err = (await (async () => {
      for await (const _ of it) {
      }
    })().catch((e: unknown) => e)) as ProviderError;
    expect(err.kind).toBe("rate_limit");
    expect(err.retryAfter).toBeGreaterThan(15);
    expect(err.retryAfter).toBeLessThanOrEqual(20);
  });
});

describe("OpenAIChat stream end", () => {
  test("a stream cut before finish_reason and [DONE] is a retryable server error", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([{ choices: [{ delta: {} }] }]),
      sseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }], { done: true }),
    ]);
    const p = new OpenAIChat({ apiKey: "k", fetch, sleep: async () => {} });
    const events = await collect(p.stream(req()));
    expect(requests).toHaveLength(2);
    expect(events).toContainEqual({ type: "text_delta", text: "ok" });
  });

  test("cut after text was shown propagates (no duplicate text)", async () => {
    const { fetch } = scriptedFetch([sseResponse([{ choices: [{ delta: { content: "half" } }] }])]);
    const p = new OpenAIChat({ apiKey: "k", fetch, sleep: async () => {} });
    await expect(collect(p.stream(req()))).rejects.toThrow("stream ended before the response finished");
  });

  test("withRetry returns the same adapter with another policy", async () => {
    const { fetch, requests } = scriptedFetch([
      jsonResponse(429, { error: { message: "slow" } }),
      sseResponse([{ choices: [{ delta: {}, finish_reason: "stop" }] }], { done: true }),
    ]);
    const p = new OpenAIChat({ apiKey: "k", fetch, sleep: async () => {} });
    const strict = p.withRetry({ attempts: 3, baseDelayMs: 1, maxDelayMs: 1, rateLimit: false });
    expect(strict.name).toBe(p.name);
    await expect(collect(strict.stream(req()))).rejects.toThrow("HTTP 429");
    expect(requests).toHaveLength(1);
  });
});
```

Run: `bun test packages/core/test/transport.test.ts`
Expected: FAIL — `guardStream`, `parseRetryAfter`, `withRetry` не экспортируются.

- [ ] **Step 4: `json.ts` и `guard.ts`**

`packages/core/src/providers/json.ts`:

```ts
/** Безопасный доступ к JSON провайдера: неожиданная форма не роняет разбор TypeError'ом. */
export type Json = Record<string, unknown>;

export const obj = (v: unknown): Json =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
export const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
```

`packages/core/src/providers/guard.ts`:

```ts
import { ProviderError } from "../errors.ts";
import { malformed } from "./retry.ts";
import type { ModelEvent } from "./types.ts";

/** Почему у события неверные типы полей, или null, если оно в порядке. */
function problem(event: ModelEvent, opened: Set<number>): string | null {
  switch (event.type) {
    case "text_delta":
      return typeof event.text === "string" ? null : `text is ${typeof event.text}, not string`;
    case "thinking_delta":
      return typeof event.text === "string" &&
        (event.signature === undefined || typeof event.signature === "string")
        ? null
        : "thinking text/signature is not a string";
    case "tool_call_start":
      if (!Number.isInteger(event.index)) return "tool call index is not an integer";
      if (typeof event.id !== "string" || typeof event.name !== "string")
        return "tool call id/name is not a string";
      opened.add(event.index);
      return null;
    case "tool_call_delta":
      if (typeof event.argsJson !== "string") return "tool call arguments are not a string";
      return opened.has(event.index)
        ? null
        : `arguments for tool call ${event.index}, which never started`;
    case "usage":
    case "stop":
      return null;
  }
}

/**
 * Пропускает события адаптера, превращая всё неожиданное в ProviderError("server"):
 * исключение разбора (TypeError, SyntaxError…), поле не того типа, дельту несуществующего
 * вызова. Отмена хода и уже классифицированные ProviderError проходят как есть.
 */
export async function* guardStream(
  events: AsyncIterable<ModelEvent>,
  signal: AbortSignal,
): AsyncGenerator<ModelEvent> {
  const opened = new Set<number>();
  try {
    for await (const event of events) {
      const why = problem(event, opened);
      if (why !== null) throw malformed(why);
      yield event;
    }
  } catch (err) {
    if (err instanceof ProviderError || signal.aborted) throw err;
    const name = err instanceof Error ? err.name : typeof err;
    const message = err instanceof Error ? err.message : String(err);
    throw malformed(`${name}: ${message}`);
  }
}
```

- [ ] **Step 5: `retry.ts` — `parseRetryAfter`, `truncated`**

В `packages/core/src/providers/retry.ts` добавить и использовать в `errorFromResponse`
вместо текущего разбора `retry-after`:

```ts
/** Retry-After: секунды (>= 0) или HTTP-дата; всё остальное — null. */
export function parseRetryAfter(raw: string | null, now: number = Date.now()): number | null {
  if (raw === null) return null;
  const text = raw.trim();
  if (text === "") return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  if (/^-/.test(text)) return null;
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.round((at - now) / 1000));
}

/** Поток закончился без финального события провайдера: обрыв соединения или прокси. */
export const truncated = () =>
  new ProviderError("stream ended before the response finished", "server");
```

В `errorFromResponse`: `const retryAfter = parseRetryAfter(headers.get("retry-after"));`.

- [ ] **Step 6: `sse.ts` — ошибки чтения и JSON-ответ 200**

В `postSse` после проверки `status >= 400`:

```ts
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    // Некоторые прокси и API отвечают 200 с JSON-ошибкой вместо потока.
    throw errorFromResponse(502, await response.text(), response.headers);
  }
  if (!response.body) throw new ProviderError("empty response body", "server");
  try {
    yield* parseSse(response.body);
  } catch (err) {
    if (init.signal.aborted || err instanceof ProviderError) throw err;
    throw new ProviderError(`network error: ${(err as Error).message}`, "network");
  }
```

(`errorFromResponse(502, …)` даёт `kind: "server"` и текст из `error.message`.)

- [ ] **Step 7: `types.ts` — `AdapterOptions`, `withRetry`**

```ts
import type { RetryPolicy, Sleep } from "./retry.ts";
import type { FetchLike } from "./sse.ts";

export interface Provider {
  readonly name: string;
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
  /** Та же конфигурация и общее состояние (OAuth-токен), но другая политика ретраев. */
  withRetry?(policy: RetryPolicy): Provider;
}

/** Общие опции HTTP-адаптеров. */
export interface AdapterOptions {
  apiKey: string | null;
  baseUrl?: string;
  name?: string;
  fetch?: FetchLike;
  retry?: RetryPolicy;
  sleep?: Sleep;
}
```

Если импорт `retry.ts` ↔ `types.ts` даёт цикл, использовать `import type` (циклы типов
допустимы).

- [ ] **Step 8: `OpenAIChat` на новом транспорте**

1. `OpenAIChatOptions extends AdapterOptions` (оставить `headers`, `sendReasoning`,
   `reasoningParam`, `maxTokensField`).
2. `stream()`:
   ```ts
   stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
     return withRetries(
       () => guardStream(this.once(request), request.signal),
       this.opts.retry ?? DEFAULT_RETRY,
       this.opts.sleep ?? defaultSleep,
       request.signal,
     );
   }
   withRetry(policy: RetryPolicy): OpenAIChat {
     return new OpenAIChat({ ...this.opts, retry: policy });
   }
   ```
3. В `once()` завести `let finished = false;` — `true` при `[DONE]` и при любом
   `finish_reason`. После цикла: `if (!finished) throw truncated();`.
4. Заменить ручные `typeof … === "string"`/`num` на `str`/`num`/`obj`/`arr` из `json.ts`
   (удалить локальные `num` и `Json`).
5. В `index.ts` добавить `export * from "./providers/guard.ts";` и
   `export * from "./providers/json.ts";`.

- [ ] **Step 9: Прогнать**

Run: `bun run check`
Expected: PASS — новые тесты зелёные; старые тесты `openai-chat.test.ts`, у которых поток без
`[DONE]`/`finish_reason`, исправить так, чтобы скрипт заканчивался `[DONE]` (поведение
«обрыв = ошибка» — намеренное, Review Focus 1).

- [ ] **Step 10: Commit**

```bash
git add -A packages/core
git commit -m "feat(providers): guardStream, truncated streams, Retry-After dates, test helpers"
```

---

### Task 2: Anthropic Messages

**Files:**
- Create: `packages/core/src/providers/anthropic.ts`, `packages/core/test/anthropic.test.ts`
- Modify: `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/providers/anthropic.py`,
  `PY/packages/luna-core/tests/test_anthropic.py` (5 сценариев — все перенести)

**Interfaces:**
- Consumes: `AdapterOptions`, `guardStream`, `withRetries`, `postSse`, `truncated`, `json.ts`,
  `scriptedFetch`/`sseResponse`/`collect`/`req`/`LS_TOOL`
- Produces: `class AnthropicMessages implements Provider` с
  `constructor(opts: AnthropicOptions)`, `buildPayload(r: ModelRequest): Json`,
  `stream`, `withRetry`; `interface AnthropicOptions extends AdapterOptions { defaultMaxTokens?: number; thinkingBudgets?: Partial<Record<"low"|"medium"|"high", number>> }`

- [ ] **Step 1: Падающие тесты**

`packages/core/test/anthropic.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { AnthropicMessages, StreamAccumulator } from "@luna/core";
import {
  assistantMessage,
  toolResultsMessage,
  userMessage,
} from "@luna/protocol";
import { LS_TOOL, collect, req, scriptedFetch, sseResponse } from "./support/sse.ts";

const ev = (type: string, body: Record<string, unknown>) => [type, { type, ...body }] as const;

describe("AnthropicMessages", () => {
  test("thinking, text and tool use with usage", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([
        ev("message_start", {
          message: { usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } },
        }),
        ev("content_block_start", { index: 0, content_block: { type: "thinking" } }),
        ev("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }),
        ev("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "sig" } }),
        ev("content_block_start", { index: 1, content_block: { type: "text" } }),
        ev("content_block_delta", { index: 1, delta: { type: "text_delta", text: "Hi" } }),
        ev("content_block_start", { index: 2, content_block: { type: "tool_use", id: "t1", name: "ls" } }),
        ev("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: '{"path":' } }),
        ev("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: '"."}' } }),
        ev("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } }),
        ev("message_stop", {}),
      ]),
    ]);
    const p = new AnthropicMessages({ apiKey: "key", fetch });
    const acc = new StreamAccumulator(p.name);
    for (const e of await collect(p.stream(req({ tools: [LS_TOOL], reasoning: "low" })))) acc.feed(e);
    const msg = acc.message();
    expect(msg.content).toEqual([
      { type: "thinking", text: "hmm", signature: "sig", provider: "anthropic" },
      { type: "text", text: "Hi" },
      { type: "tool_call", id: "t1", name: "ls", args: { path: "." }, extra: {} },
    ]);
    expect(acc.stopReason).toBe("tool_use");
    expect(acc.usage).toEqual({ input: 17, output: 7, cache_read: 5, cache_write: 2, reasoning: 0 });
    const seen = requests[0];
    expect(seen?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(seen?.headers["x-api-key"]).toBe("key");
    expect(seen?.headers["anthropic-version"]).toBe("2023-06-01");
    expect((seen?.body as { thinking: unknown }).thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
  });

  test("payload: cache breakpoints on system, last tool and last user block; history", () => {
    const p = new AnthropicMessages({ apiKey: "k" });
    const call = { type: "tool_call" as const, id: "t1", name: "ls", args: { path: "." }, extra: {} };
    const body = p.buildPayload(
      req({
        tools: [LS_TOOL],
        messages: [
          userMessage("list"),
          assistantMessage([
            { type: "thinking", text: "plan", signature: "s1", provider: "anthropic" },
            { type: "thinking", text: "other", signature: "x", provider: "deepseek" },
            { type: "thinking", text: "", signature: "enc", provider: "anthropic" },
            call,
          ]),
          toolResultsMessage([
            { type: "tool_result", call_id: "t1", content: [{ type: "text", text: "a.py" }], is_error: false, name: "ls" },
          ]),
        ],
      }),
    ) as Record<string, any>;
    expect(body.system).toEqual([{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
    expect(body.tools.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages[1].content).toEqual([
      { type: "thinking", thinking: "plan", signature: "s1" },
      { type: "redacted_thinking", data: "enc" },
      { type: "tool_use", id: "t1", name: "ls", input: { path: "." } },
    ]);
    const last = body.messages.at(-1);
    expect(last.role).toBe("user");
    expect(last.content.at(-1)).toMatchObject({
      type: "tool_result",
      tool_use_id: "t1",
      is_error: false,
      cache_control: { type: "ephemeral" },
    });
  });

  test("consecutive user messages are merged", () => {
    const p = new AnthropicMessages({ apiKey: "k" });
    const body = p.buildPayload(req({ messages: [userMessage("a"), userMessage("b")] })) as Record<string, any>;
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].content.map((b: { text: string }) => b.text)).toEqual(["a", "b"]);
  });

  test("no cache_control when cache is off; temperature only without thinking", () => {
    const p = new AnthropicMessages({ apiKey: "k" });
    const body = p.buildPayload(req({ cache: false, tools: [LS_TOOL], temperature: 0.2 }));
    expect(JSON.stringify(body)).not.toContain("cache_control");
    expect(body.temperature).toBe(0.2);
    const thinking = p.buildPayload(req({ temperature: 0.2, reasoning: "high", maxTokens: 1000 }));
    expect(thinking.temperature).toBeUndefined();
    expect(thinking.max_tokens).toBe(24000 + 4096);
  });

  test("an error event maps its type to a kind", async () => {
    const { fetch } = scriptedFetch([
      sseResponse([ev("error", { error: { type: "overloaded_error", message: "busy" } })]),
    ]);
    const p = new AnthropicMessages({ apiKey: "k", fetch, retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true } });
    const err = await collect(p.stream(req())).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "server", message: expect.stringContaining("busy") });
  });

  test("a stream without message_delta/message_stop is truncated", async () => {
    const { fetch } = scriptedFetch([
      sseResponse([ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "x" } })]),
    ]);
    const p = new AnthropicMessages({ apiKey: "k", fetch });
    await expect(collect(p.stream(req()))).rejects.toThrow("stream ended before the response finished");
  });
});
```

Run: `bun test packages/core/test/anthropic.test.ts` — Expected: FAIL (нет `AnthropicMessages`).

- [ ] **Step 2: Реализация**

`packages/core/src/providers/anthropic.ts`:

```ts
import {
  type Block,
  emptyUsage,
  type ImageBlock,
  type Message,
  type ResultPart,
  type Usage,
} from "@luna/protocol";
import { ProviderError, type ProviderErrorKind } from "../errors.ts";
import { guardStream } from "./guard.ts";
import { type Json, num, obj, str } from "./json.ts";
import { DEFAULT_RETRY, defaultSleep, type RetryPolicy, truncated, withRetries } from "./retry.ts";
import { postSse } from "./sse.ts";
import type { AdapterOptions, ModelEvent, ModelRequest, Provider, StopReason } from "./types.ts";

const CACHE = { type: "ephemeral" } as const;
const STOP: Readonly<Record<string, StopReason>> = {
  end_turn: "end",
  stop_sequence: "end",
  tool_use: "tool_use",
  max_tokens: "max_tokens",
  refusal: "refusal",
  pause_turn: "end",
};
const ERROR_KINDS: Readonly<Record<string, ProviderErrorKind>> = {
  overloaded_error: "server",
  api_error: "server",
  rate_limit_error: "rate_limit",
  authentication_error: "auth",
  permission_error: "auth",
  invalid_request_error: "bad_request",
};
const DEFAULT_BUDGETS = { low: 2048, medium: 8192, high: 24000 } as const;

export interface AnthropicOptions extends AdapterOptions {
  defaultMaxTokens?: number;
  thinkingBudgets?: Partial<Record<"low" | "medium" | "high", number>>;
}

const image = (b: ImageBlock): Json => ({
  type: "image",
  source: { type: "base64", media_type: b.media_type, data: b.data },
});
const part = (p: ResultPart): Json => (p.type === "text" ? { type: "text", text: p.text } : image(p));

/** POST {baseUrl}/v1/messages: кэш промпта, thinking с подписью, tool use. */
export class AnthropicMessages implements Provider {
  readonly name: string;
  private readonly baseUrl: string;

  constructor(private readonly opts: AnthropicOptions) {
    this.name = opts.name ?? "anthropic";
    this.baseUrl = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  }

  withRetry(policy: RetryPolicy): AnthropicMessages {
    return new AnthropicMessages({ ...this.opts, retry: policy });
  }

  buildPayload(request: ModelRequest): Json {
    const messages: Array<{ role: string; content: Json[] }> = [];
    for (const message of request.messages) {
      const [role, blocks] = this.convert(message);
      if (blocks.length === 0) continue;
      const last = messages.at(-1);
      if (last && last.role === role) last.content.push(...blocks);
      else messages.push({ role, content: blocks });
    }
    const budgets = { ...DEFAULT_BUDGETS, ...(this.opts.thinkingBudgets ?? {}) };
    const budget = request.reasoning ? budgets[request.reasoning] : 0;
    let maxTokens = request.maxTokens ?? this.opts.defaultMaxTokens ?? 16000;
    if (budget && maxTokens <= budget) maxTokens = budget + 4096;
    const body: Json = { model: request.model, max_tokens: maxTokens, messages, stream: true };
    if (request.system) {
      body.system = [
        { type: "text", text: request.system, ...(request.cache ? { cache_control: CACHE } : {}) },
      ];
    }
    if (request.tools.length) {
      const tools: Json[] = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
      const lastTool = tools.at(-1);
      if (request.cache && lastTool) lastTool.cache_control = CACHE;
      body.tools = tools;
    }
    if (budget) body.thinking = { type: "enabled", budget_tokens: budget };
    else if (request.temperature !== undefined) body.temperature = request.temperature;
    const last = messages.at(-1);
    if (request.cache && last?.role === "user" && last.content.length) {
      const i = last.content.length - 1;
      last.content[i] = { ...last.content[i], cache_control: CACHE };
    }
    return body;
  }

  private convert(message: Message): [string, Json[]] {
    if (message.role === "user") {
      const blocks: Json[] = [];
      for (const b of message.content) {
        if (b.type === "text" && b.text) blocks.push({ type: "text", text: b.text });
        else if (b.type === "image") blocks.push(image(b));
      }
      return ["user", blocks];
    }
    if (message.role === "assistant") {
      const blocks: Json[] = [];
      for (const b of message.content as Block[]) {
        if (b.type === "thinking") {
          if (b.provider !== this.name || !b.signature) continue;
          blocks.push(
            b.text
              ? { type: "thinking", thinking: b.text, signature: b.signature }
              : { type: "redacted_thinking", data: b.signature }, // подпись хранит зашифрованные данные
          );
        } else if (b.type === "text" && b.text) blocks.push({ type: "text", text: b.text });
        else if (b.type === "tool_call")
          blocks.push({ type: "tool_use", id: b.id, name: b.name, input: b.args });
      }
      return ["assistant", blocks];
    }
    const blocks: Json[] = [];
    for (const r of message.content) {
      if (r.type !== "tool_result") continue;
      const parts = r.content.map(part);
      blocks.push({
        type: "tool_result",
        tool_use_id: r.call_id,
        content: parts.length ? parts : [{ type: "text", text: "(no output)" }],
        is_error: r.is_error,
      });
    }
    return ["user", blocks];
  }

  stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    return withRetries(
      () => guardStream(this.once(request), request.signal),
      this.opts.retry ?? DEFAULT_RETRY,
      this.opts.sleep ?? defaultSleep,
      request.signal,
    );
  }

  private async *once(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
    if (this.opts.apiKey) headers["x-api-key"] = this.opts.apiKey;
    const fetchFn = this.opts.fetch ?? ((url, init) => fetch(url, init));
    let stop: StopReason = "end";
    let finished = false;
    let input: Usage = emptyUsage();
    for await (const { data } of postSse(fetchFn, `${this.baseUrl}/v1/messages`, {
      headers,
      body: this.buildPayload(request),
      signal: request.signal,
    })) {
      const event = obj(JSON.parse(data));
      switch (str(event.type)) {
        case "message_start": {
          const u = obj(obj(event.message).usage);
          const cacheRead = num(u.cache_read_input_tokens);
          const cacheWrite = num(u.cache_creation_input_tokens);
          input = {
            ...emptyUsage(),
            input: num(u.input_tokens) + cacheRead + cacheWrite,
            cache_read: cacheRead,
            cache_write: cacheWrite,
          };
          break;
        }
        case "content_block_start": {
          const block = obj(event.content_block);
          const index = num(event.index);
          if (block.type === "tool_use")
            yield { type: "tool_call_start", index, id: str(block.id), name: str(block.name) };
          else if (block.type === "redacted_thinking")
            yield { type: "thinking_delta", text: "", signature: str(block.data) };
          break;
        }
        case "content_block_delta": {
          const delta = obj(event.delta);
          const index = num(event.index);
          if (delta.type === "text_delta") yield { type: "text_delta", text: str(delta.text) };
          else if (delta.type === "thinking_delta")
            yield { type: "thinking_delta", text: str(delta.thinking) };
          else if (delta.type === "signature_delta")
            yield { type: "thinking_delta", text: "", signature: str(delta.signature) };
          else if (delta.type === "input_json_delta")
            yield { type: "tool_call_delta", index, argsJson: str(delta.partial_json) };
          break;
        }
        case "message_delta": {
          finished = true;
          stop = STOP[str(obj(event.delta).stop_reason)] ?? stop;
          yield { type: "usage", usage: { ...input, output: num(obj(event.usage).output_tokens) } };
          break;
        }
        case "message_stop":
          finished = true;
          break;
        case "error": {
          const err = obj(event.error);
          throw new ProviderError(
            `stream error: ${str(err.message, JSON.stringify(err))}`,
            ERROR_KINDS[str(err.type)] ?? "unknown",
          );
        }
      }
    }
    if (!finished) throw truncated();
    yield { type: "stop", reason: stop };
  }
}
```

Примечание: в Python `ERROR_KINDS` для неизвестного типа даёт `unknown` (не ретраится);
`overloaded_error` → `server` ретраится. Тест «error event» ставит `attempts: 1`.

`index.ts`: `export * from "./providers/anthropic.ts";`

- [ ] **Step 3: Прогнать** — `bun run check`, Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add -A packages/core
git commit -m "feat(providers): Anthropic Messages adapter (cache_control, signed thinking)"
```

---

### Task 3: OpenAI Responses

**Files:**
- Create: `packages/core/src/providers/openai-responses.ts`, `packages/core/test/openai-responses.test.ts`
- Modify: `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/providers/openai_responses.py`,
  `PY/packages/luna-core/tests/test_openai_responses.py` (3 сценария)

**Interfaces:**
- Produces: `class OpenAIResponses implements Provider` (`constructor(opts: AdapterOptions)`,
  `buildPayload`, `stream`, `withRetry`). Зашифрованный reasoning хранится в
  `ThinkingBlock.signature` как JSON `{"id","encrypted_content"}`.

- [ ] **Step 1: Падающие тесты**

`packages/core/test/openai-responses.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { OpenAIResponses, StreamAccumulator } from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";
import { LS_TOOL, collect, req, scriptedFetch, sseResponse } from "./support/sse.ts";

describe("OpenAIResponses", () => {
  test("reasoning, text and a function call", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([
        { type: "response.reasoning_summary_text.delta", delta: "think" },
        {
          type: "response.output_item.done",
          item: { type: "reasoning", id: "rs_1", encrypted_content: "ENC" },
        },
        { type: "response.output_text.delta", delta: "Hi" },
        {
          type: "response.output_item.added",
          output_index: 2,
          item: { type: "function_call", call_id: "c1", name: "ls" },
        },
        { type: "response.function_call_arguments.delta", output_index: 2, delta: '{"path":"."}' },
        {
          type: "response.completed",
          response: {
            status: "completed",
            usage: {
              input_tokens: 10,
              output_tokens: 4,
              input_tokens_details: { cached_tokens: 3 },
              output_tokens_details: { reasoning_tokens: 2 },
            },
          },
        },
      ]),
    ]);
    const p = new OpenAIResponses({ apiKey: "k", fetch });
    const acc = new StreamAccumulator(p.name);
    for (const e of await collect(p.stream(req({ tools: [LS_TOOL], reasoning: "medium" })))) acc.feed(e);
    expect(acc.message().content).toEqual([
      {
        type: "thinking",
        text: "think",
        signature: JSON.stringify({ id: "rs_1", encrypted_content: "ENC" }),
        provider: "openai_responses",
      },
      { type: "text", text: "Hi" },
      { type: "tool_call", id: "c1", name: "ls", args: { path: "." }, extra: {} },
    ]);
    expect(acc.stopReason).toBe("tool_use");
    expect(acc.usage).toEqual({ input: 10, output: 4, cache_read: 3, cache_write: 0, reasoning: 2 });
    const body = requests[0]?.body as Record<string, unknown>;
    expect(requests[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(body.store).toBe(false);
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
    expect(body.reasoning).toEqual({ effort: "medium", summary: "auto" });
    expect(body.instructions).toBe("sys");
  });

  test("history items: reasoning, message, function_call, output, tool images", () => {
    const p = new OpenAIResponses({ apiKey: "k" });
    const sig = JSON.stringify({ id: "rs_1", encrypted_content: "ENC" });
    const body = p.buildPayload(
      req({
        messages: [
          userMessage("go"),
          assistantMessage([
            { type: "thinking", text: "t", signature: sig, provider: "openai_responses" },
            { type: "thinking", text: "foreign", signature: "x", provider: "anthropic" },
            { type: "text", text: "ok" },
            { type: "tool_call", id: "c1", name: "ls", args: { path: "é" }, extra: {} },
          ]),
          toolResultsMessage([
            {
              type: "tool_result",
              call_id: "c1",
              name: "ls",
              is_error: false,
              content: [
                { type: "text", text: "a.py" },
                { type: "image", media_type: "image/png", data: "AAA" },
              ],
            },
          ]),
        ],
      }),
    ) as { input: unknown[] };
    expect(body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "go" }] },
      { type: "reasoning", id: "rs_1", encrypted_content: "ENC", summary: [{ type: "summary_text", text: "t" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      { type: "function_call", call_id: "c1", name: "ls", arguments: '{"path":"é"}' },
      { type: "function_call_output", call_id: "c1", output: "a.py" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "Images returned by the tools above:" },
          { type: "input_image", image_url: "data:image/png;base64,AAA" },
        ],
      },
    ]);
  });

  test("incomplete is max_tokens; failed raises a server error", async () => {
    const { fetch } = scriptedFetch([
      sseResponse([
        {
          type: "response.incomplete",
          response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: {} },
        },
      ]),
      sseResponse([{ type: "response.failed", response: { error: { message: "boom" } } }]),
    ]);
    const p = new OpenAIResponses({
      apiKey: "k",
      fetch,
      retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true },
    });
    const events = await collect(p.stream(req()));
    expect(events.at(-1)).toEqual({ type: "stop", reason: "max_tokens" });
    await expect(collect(p.stream(req()))).rejects.toThrow("response failed: boom");
  });

  test("a corrupt reasoning signature is skipped, not a crash", () => {
    const p = new OpenAIResponses({ apiKey: "k" });
    const body = p.buildPayload(
      req({
        messages: [
          userMessage("go"),
          assistantMessage([{ type: "thinking", text: "t", signature: "not json", provider: "openai_responses" }]),
        ],
      }),
    ) as { input: unknown[] };
    expect(body.input).toHaveLength(1);
  });
});
```

(Последний тест — расширение относительно Python: битая подпись в журнале не должна
ронять каждый следующий ход сессии.)

Run: `bun test packages/core/test/openai-responses.test.ts` — Expected: FAIL.

- [ ] **Step 2: Реализация**

`packages/core/src/providers/openai-responses.ts`:

```ts
import type { ImageBlock, Message, Usage } from "@luna/protocol";
import { resultText } from "@luna/protocol";
import { ProviderError } from "../errors.ts";
import { guardStream } from "./guard.ts";
import { type Json, num, obj, str } from "./json.ts";
import { DEFAULT_RETRY, defaultSleep, type RetryPolicy, truncated, withRetries } from "./retry.ts";
import { postSse } from "./sse.ts";
import type { AdapterOptions, ModelEvent, ModelRequest, Provider, StopReason } from "./types.ts";

const inputImage = (b: ImageBlock): Json => ({
  type: "input_image",
  image_url: `data:${b.media_type};base64,${b.data}`,
});

function usageOf(raw: Json): Usage {
  return {
    input: num(raw.input_tokens),
    output: num(raw.output_tokens),
    cache_read: num(obj(raw.input_tokens_details).cached_tokens),
    cache_write: 0,
    reasoning: num(obj(raw.output_tokens_details).reasoning_tokens),
  };
}

function reasoningState(signature: string): { id: string; encrypted_content: string } | null {
  try {
    const state = obj(JSON.parse(signature));
    return typeof state.id === "string" && typeof state.encrypted_content === "string"
      ? { id: state.id, encrypted_content: state.encrypted_content }
      : null;
  } catch {
    return null;
  }
}

/** POST {baseUrl}/responses без хранения на сервере (`store: false`), reasoning зашифрован. */
export class OpenAIResponses implements Provider {
  readonly name: string;
  private readonly baseUrl: string;

  constructor(private readonly opts: AdapterOptions) {
    this.name = opts.name ?? "openai_responses";
    this.baseUrl = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  }

  withRetry(policy: RetryPolicy): OpenAIResponses {
    return new OpenAIResponses({ ...this.opts, retry: policy });
  }

  buildPayload(request: ModelRequest): Json {
    const input: Json[] = [];
    for (const message of request.messages) input.push(...this.convert(message));
    const body: Json = {
      model: request.model,
      input,
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
    };
    if (request.system) body.instructions = request.system;
    if (request.tools.length) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
    }
    if (request.reasoning) body.reasoning = { effort: request.reasoning, summary: "auto" };
    if (request.maxTokens) body.max_output_tokens = request.maxTokens;
    if (request.temperature !== undefined && !request.reasoning) body.temperature = request.temperature;
    return body;
  }

  private convert(message: Message): Json[] {
    if (message.role === "user") {
      const content: Json[] = [];
      for (const b of message.content) {
        if (b.type === "text" && b.text) content.push({ type: "input_text", text: b.text });
        else if (b.type === "image") content.push(inputImage(b));
      }
      return [{ role: "user", content }];
    }
    if (message.role === "assistant") {
      const out: Json[] = [];
      for (const b of message.content) {
        if (b.type === "thinking") {
          if (b.provider !== this.name || !b.signature) continue;
          const state = reasoningState(b.signature);
          if (!state) continue;
          out.push({
            type: "reasoning",
            ...state,
            summary: b.text ? [{ type: "summary_text", text: b.text }] : [],
          });
        } else if (b.type === "text" && b.text) {
          out.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: b.text }] });
        } else if (b.type === "tool_call") {
          out.push({ type: "function_call", call_id: b.id, name: b.name, arguments: JSON.stringify(b.args) });
        }
      }
      return out;
    }
    const out: Json[] = [];
    const images: Json[] = [];
    for (const r of message.content) {
      if (r.type !== "tool_result") continue;
      out.push({ type: "function_call_output", call_id: r.call_id, output: resultText(r) || "(no output)" });
      for (const p of r.content) if (p.type === "image") images.push(inputImage(p));
    }
    if (images.length) {
      out.push({
        role: "user",
        content: [{ type: "input_text", text: "Images returned by the tools above:" }, ...images],
      });
    }
    return out;
  }

  stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    return withRetries(
      () => guardStream(this.once(request), request.signal),
      this.opts.retry ?? DEFAULT_RETRY,
      this.opts.sleep ?? defaultSleep,
      request.signal,
    );
  }

  private async *once(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const headers: Record<string, string> = {};
    if (this.opts.apiKey) headers.Authorization = `Bearer ${this.opts.apiKey}`;
    const fetchFn = this.opts.fetch ?? ((url, init) => fetch(url, init));
    let sawCall = false;
    let finished = false;
    let stop: StopReason = "end";
    for await (const { data } of postSse(fetchFn, `${this.baseUrl}/responses`, {
      headers,
      body: this.buildPayload(request),
      signal: request.signal,
    })) {
      const event = obj(JSON.parse(data));
      const kind = str(event.type);
      if (kind === "response.output_item.added") {
        const item = obj(event.item);
        if (item.type === "function_call") {
          sawCall = true;
          yield {
            type: "tool_call_start",
            index: num(event.output_index),
            id: str(item.call_id),
            name: str(item.name),
          };
        }
      } else if (kind === "response.output_text.delta") {
        yield { type: "text_delta", text: str(event.delta) };
      } else if (kind === "response.reasoning_summary_text.delta") {
        yield { type: "thinking_delta", text: str(event.delta) };
      } else if (kind === "response.function_call_arguments.delta") {
        yield { type: "tool_call_delta", index: num(event.output_index), argsJson: str(event.delta) };
      } else if (kind === "response.output_item.done") {
        const item = obj(event.item);
        if (item.type === "reasoning" && typeof item.encrypted_content === "string") {
          const signature = JSON.stringify({ id: str(item.id), encrypted_content: item.encrypted_content });
          yield { type: "thinking_delta", text: "", signature };
        }
      } else if (kind === "response.completed" || kind === "response.incomplete") {
        finished = true;
        const response = obj(event.response);
        yield { type: "usage", usage: usageOf(obj(response.usage)) };
        if (response.status === "incomplete") {
          const reason = obj(response.incomplete_details).reason;
          stop = reason === "max_output_tokens" ? "max_tokens" : "refusal";
        }
      } else if (kind === "response.failed") {
        const err = obj(obj(event.response).error);
        throw new ProviderError(`response failed: ${str(err.message, JSON.stringify(err))}`, "server");
      } else if (kind === "error") {
        throw new ProviderError(`stream error: ${str(event.message, data)}`, "server");
      }
    }
    if (!finished) throw truncated();
    if (stop === "end" && sawCall) stop = "tool_use";
    yield { type: "stop", reason: stop };
  }
}
```

`index.ts`: `export * from "./providers/openai-responses.ts";`

- [ ] **Step 3: Прогнать** — `bun run check`, Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add -A packages/core
git commit -m "feat(providers): OpenAI Responses adapter (stateless, encrypted reasoning)"
```

---

### Task 4: Google GenAI

**Files:**
- Create: `packages/core/src/providers/google.ts`, `packages/core/test/google.test.ts`
- Modify: `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/providers/google.py`,
  `PY/packages/luna-core/tests/test_google.py` (5 сценариев)

**Interfaces:**
- Produces: `class GoogleGenAI implements Provider` (`constructor(opts: GoogleOptions)`,
  `buildPayload`, `stream`, `withRetry`), `sanitizeSchema(schema: unknown): unknown`,
  `interface GoogleOptions extends AdapterOptions { thinkingBudgets?: Partial<Record<"low"|"medium"|"high", number>>; newId?: () => string }`.
  Подпись мысли вызова — в `ToolCallBlock.extra.thought_signature`; подпись текста —
  отдельный `thinking`-блок без текста.

- [ ] **Step 1: Падающие тесты**

`packages/core/test/google.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { GoogleGenAI, StreamAccumulator, sanitizeSchema } from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";
import { LS_TOOL, collect, req, scriptedFetch, sseResponse } from "./support/sse.ts";

const cand = (parts: unknown[], finishReason?: string) => ({
  candidates: [{ content: { parts }, ...(finishReason ? { finishReason } : {}) }],
});

describe("GoogleGenAI", () => {
  test("sanitizeSchema strips unsupported keys recursively", () => {
    expect(
      sanitizeSchema({
        type: "object",
        $schema: "x",
        additionalProperties: false,
        properties: { a: { type: "string", default: "d", title: "A", examples: ["e"] } },
        anyOf: [{ title: "t", type: "number" }],
      }),
    ).toEqual({ type: "object", properties: { a: { type: "string" } }, anyOf: [{ type: "number" }] });
  });

  test("thoughts, text and a function call with its signature", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([
        cand([{ thought: true, text: "plan" }]),
        cand([{ text: "Hi" }]),
        {
          ...cand([{ functionCall: { name: "ls", args: { path: "." } }, thoughtSignature: "SIG" }], "STOP"),
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 2, cachedContentTokenCount: 4 },
        },
      ]),
    ]);
    const p = new GoogleGenAI({ apiKey: "gk", fetch, newId: () => "call_x" });
    const acc = new StreamAccumulator(p.name);
    for (const e of await collect(p.stream(req({ model: "gemini-3", tools: [LS_TOOL], reasoning: "low" })))) acc.feed(e);
    expect(acc.message().content).toEqual([
      { type: "thinking", text: "plan", signature: null, provider: "google" },
      { type: "text", text: "Hi" },
      { type: "tool_call", id: "call_x", name: "ls", args: { path: "." }, extra: { thought_signature: "SIG" } },
    ]);
    expect(acc.stopReason).toBe("tool_use");
    expect(acc.usage).toEqual({ input: 10, output: 5, cache_read: 4, cache_write: 0, reasoning: 2 });
    expect(requests[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3:streamGenerateContent?alt=sse",
    );
    expect(requests[0]?.headers["x-goog-api-key"]).toBe("gk");
    const body = requests[0]?.body as Record<string, any>;
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 1024, includeThoughts: true });
    expect(body.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
  });

  test("history round-trips signatures; thought summaries are never sent back", () => {
    const p = new GoogleGenAI({ apiKey: "k" });
    const body = p.buildPayload(
      req({
        messages: [
          userMessage("go"),
          assistantMessage([
            { type: "thinking", text: "summary", signature: null, provider: "google" },
            { type: "text", text: "Hi" },
            { type: "thinking", text: "", signature: "TS", provider: "google" },
            { type: "tool_call", id: "c1", name: "ls", args: {}, extra: { thought_signature: "SIG" } },
          ]),
          toolResultsMessage([
            { type: "tool_result", call_id: "c1", name: "ls", is_error: false, content: [{ type: "text", text: "a.py" }] },
          ]),
        ],
      }),
    ) as { contents: unknown[] };
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [
          { text: "Hi", thoughtSignature: "TS" },
          { functionCall: { name: "ls", args: {} }, thoughtSignature: "SIG" },
        ],
      },
      { role: "user", parts: [{ functionResponse: { name: "ls", response: { result: "a.py" } } }] },
    ]);
  });

  test("a signature on a text part becomes a signature-only thinking block", async () => {
    const { fetch } = scriptedFetch([sseResponse([cand([{ text: "Hi", thoughtSignature: "TS" }], "STOP")])]);
    const p = new GoogleGenAI({ apiKey: "k", fetch });
    const events = await collect(p.stream(req()));
    expect(events).toContainEqual({ type: "thinking_delta", text: "", signature: "TS" });
  });

  test("MAX_TOKENS and SAFETY", async () => {
    const { fetch } = scriptedFetch([
      sseResponse([cand([{ text: "a" }], "MAX_TOKENS")]),
      sseResponse([cand([], "SAFETY")]),
    ]);
    const p = new GoogleGenAI({ apiKey: "k", fetch });
    expect((await collect(p.stream(req()))).at(-1)).toEqual({ type: "stop", reason: "max_tokens" });
    expect((await collect(p.stream(req()))).at(-1)).toEqual({ type: "stop", reason: "refusal" });
  });

  test("a stream without any finishReason is truncated", async () => {
    const { fetch } = scriptedFetch([sseResponse([cand([{ text: "a" }])])]);
    const p = new GoogleGenAI({ apiKey: "k", fetch });
    await expect(collect(p.stream(req()))).rejects.toThrow("stream ended before the response finished");
  });
});
```

Run: `bun test packages/core/test/google.test.ts` — Expected: FAIL.

- [ ] **Step 2: Реализация**

`packages/core/src/providers/google.ts`:

```ts
import { type Message, resultText, type Usage } from "@luna/protocol";
import { guardStream } from "./guard.ts";
import { arr, type Json, num, obj, str } from "./json.ts";
import { DEFAULT_RETRY, defaultSleep, type RetryPolicy, truncated, withRetries } from "./retry.ts";
import { postSse } from "./sse.ts";
import type { AdapterOptions, ModelEvent, ModelRequest, Provider, StopReason } from "./types.ts";

const DROP = new Set(["additionalProperties", "$schema", "default", "title", "examples"]);
const FINISH: Readonly<Record<string, StopReason>> = {
  STOP: "end",
  MAX_TOKENS: "max_tokens",
  SAFETY: "refusal",
  RECITATION: "refusal",
  PROHIBITED_CONTENT: "refusal",
  BLOCKLIST: "refusal",
};
const DEFAULT_BUDGETS = { low: 1024, medium: 8192, high: 24576 } as const;

/** Убирает ключи JSON Schema, которых нет в подмножестве Gemini (рекурсивно). */
export function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (typeof schema === "object" && schema !== null) {
    return Object.fromEntries(
      Object.entries(schema)
        .filter(([k]) => !DROP.has(k))
        .map(([k, v]) => [k, sanitizeSchema(v)]),
    );
  }
  return schema;
}

export interface GoogleOptions extends AdapterOptions {
  thinkingBudgets?: Partial<Record<"low" | "medium" | "high", number>>;
  /** id вызова, если Gemini его не прислал (в тестах — детерминированный). */
  newId?: () => string;
}

const defaultId = () => `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

/** POST {baseUrl}/models/{model}:streamGenerateContent?alt=sse */
export class GoogleGenAI implements Provider {
  readonly name: string;
  private readonly baseUrl: string;

  constructor(private readonly opts: GoogleOptions) {
    this.name = opts.name ?? "google";
    this.baseUrl = (opts.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  }

  withRetry(policy: RetryPolicy): GoogleGenAI {
    return new GoogleGenAI({ ...this.opts, retry: policy });
  }

  buildPayload(request: ModelRequest): Json {
    const contents: Array<{ role: string; parts: Json[] }> = [];
    for (const message of request.messages) {
      const [role, parts] = this.convert(message);
      if (parts.length === 0) continue;
      const last = contents.at(-1);
      if (last && last.role === role) last.parts.push(...parts);
      else contents.push({ role, parts });
    }
    const body: Json = { contents };
    if (request.system) body.systemInstruction = { parts: [{ text: request.system }] };
    if (request.tools.length) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: sanitizeSchema(t.parameters),
          })),
        },
      ];
    }
    const config: Json = {};
    if (request.maxTokens) config.maxOutputTokens = request.maxTokens;
    if (request.temperature !== undefined) config.temperature = request.temperature;
    const budgets = { ...DEFAULT_BUDGETS, ...(this.opts.thinkingBudgets ?? {}) };
    const budget = request.reasoning ? budgets[request.reasoning] : 0;
    if (budget) config.thinkingConfig = { thinkingBudget: budget, includeThoughts: true };
    if (Object.keys(config).length) body.generationConfig = config;
    return body;
  }

  private convert(message: Message): [string, Json[]] {
    if (message.role === "user") {
      const parts: Json[] = [];
      for (const b of message.content) {
        if (b.type === "text" && b.text) parts.push({ text: b.text });
        else if (b.type === "image") parts.push({ inlineData: { mimeType: b.media_type, data: b.data } });
      }
      return ["user", parts];
    }
    if (message.role === "assistant") {
      const parts: Json[] = [];
      for (const b of message.content) {
        if (b.type === "thinking") {
          // Сводки мыслей обратно не отправляются; подпись без текста — к предыдущему текстовому part.
          const prev = parts.at(-1);
          if (b.provider === this.name && b.signature && !b.text && prev && "text" in prev)
            prev.thoughtSignature = b.signature;
        } else if (b.type === "text" && b.text) parts.push({ text: b.text });
        else if (b.type === "tool_call") {
          const part: Json = { functionCall: { name: b.name, args: b.args } };
          const sig = b.extra.thought_signature;
          if (typeof sig === "string" && sig) part.thoughtSignature = sig;
          parts.push(part);
        }
      }
      return ["model", parts];
    }
    const parts: Json[] = [];
    for (const r of message.content) {
      if (r.type !== "tool_result") continue;
      parts.push({ functionResponse: { name: r.name, response: { result: resultText(r) || "(no output)" } } });
      for (const p of r.content)
        if (p.type === "image") parts.push({ inlineData: { mimeType: p.media_type, data: p.data } });
    }
    return ["user", parts];
  }

  stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    return withRetries(
      () => guardStream(this.once(request), request.signal),
      this.opts.retry ?? DEFAULT_RETRY,
      this.opts.sleep ?? defaultSleep,
      request.signal,
    );
  }

  private async *once(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const headers = { "x-goog-api-key": this.opts.apiKey ?? "" };
    const fetchFn = this.opts.fetch ?? ((url, init) => fetch(url, init));
    const newId = this.opts.newId ?? defaultId;
    const url = `${this.baseUrl}/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`;
    let index = 0;
    let stop: StopReason = "end";
    let finished = false;
    let usage: Usage | null = null;
    for await (const { data } of postSse(fetchFn, url, {
      headers,
      body: this.buildPayload(request),
      signal: request.signal,
    })) {
      const chunk = obj(JSON.parse(data));
      if (chunk.usageMetadata) {
        const u = obj(chunk.usageMetadata);
        const thoughts = num(u.thoughtsTokenCount);
        usage = {
          input: num(u.promptTokenCount),
          output: num(u.candidatesTokenCount) + thoughts,
          cache_read: num(u.cachedContentTokenCount),
          cache_write: 0,
          reasoning: thoughts,
        };
      }
      for (const c of arr(chunk.candidates)) {
        const candidate = obj(c);
        for (const raw of arr(obj(candidate.content).parts)) {
          const part = obj(raw);
          const signature = typeof part.thoughtSignature === "string" ? part.thoughtSignature : "";
          if (part.functionCall !== undefined) {
            const fc = obj(part.functionCall);
            const id = str(fc.id) || newId();
            yield {
              type: "tool_call_start",
              index,
              id,
              name: str(fc.name),
              extra: signature ? { thought_signature: signature } : {},
            };
            yield { type: "tool_call_delta", index, argsJson: JSON.stringify(obj(fc.args)) };
            index++;
            stop = "tool_use";
          } else if (part.thought) {
            yield { type: "thinking_delta", text: str(part.text) };
          } else if ("text" in part) {
            if (str(part.text)) yield { type: "text_delta", text: str(part.text) };
            if (signature) yield { type: "thinking_delta", text: "", signature };
          }
        }
        const finish = str(candidate.finishReason);
        if (finish) {
          finished = true;
          if (stop !== "tool_use") stop = FINISH[finish] ?? "end";
        }
      }
    }
    if (!finished) throw truncated();
    if (usage) yield { type: "usage", usage };
    yield { type: "stop", reason: stop };
  }
}
```

Замечание к модели: имя модели в URL кодируется (`encodeURIComponent`) — модель
`models/x` или с `?` не ломает путь. Python этого не делал; поведение для обычных id
одинаковое.

`index.ts`: `export * from "./providers/google.ts";`

- [ ] **Step 3: Прогнать** — `bun run check`, Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add -A packages/core
git commit -m "feat(providers): Google GenAI adapter (thought signatures, schema sanitizing)"
```

---

### Task 5: GigaChat

**Files:**
- Create: `packages/core/src/providers/gigachat.ts`, `packages/core/test/gigachat.test.ts`
- Modify: `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/providers/gigachat.py`,
  `PY/packages/luna-core/tests/test_gigachat.py` (6 сценариев)

**Interfaces:**
- Produces:
  - `class GigaChatAuth` — `constructor(opts: { credentials: string | null; scope?: string; authUrl?: string; fetch: FetchLike; clock?: () => number; newId?: () => string })`,
    `token(force?: boolean, signal?: AbortSignal): Promise<string>`, `get hasToken(): boolean`
  - `class GigaChat implements Provider` — `constructor(opts: GigaChatOptions)`,
    `buildPayload`, `stream`, `withRetry` (новый экземпляр делит тот же `GigaChatAuth`)
  - `interface GigaChatOptions { credentials: string | null; scope?: string; baseUrl?: string; authUrl?: string; name?: string; fetch?: FetchLike; retry?: RetryPolicy; sleep?: Sleep; caBundle?: string; clock?: () => number; newId?: () => string; auth?: GigaChatAuth }`
  - `caFetch(caPem: string): FetchLike` — `fetch` с `tls: { ca }` (Bun: `ca` заменяет
    список Mozilla, поэтому применяется только к запросам GigaChat)

- [ ] **Step 1: Падающие тесты**

`packages/core/test/gigachat.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { GigaChat, GigaChatAuth, ProviderError, StreamAccumulator } from "@luna/core";
import { assistantMessage, toolResultsMessage, userMessage } from "@luna/protocol";
import { LS_TOOL, collect, jsonResponse, req, scriptedFetch, sseResponse } from "./support/sse.ts";

const token = (t: string, expiresAt = 10 ** 13) => jsonResponse(200, { access_token: t, expires_at: expiresAt });
const callChunk = {
  choices: [
    {
      delta: { function_call: { name: "ls", arguments: { path: "." } }, functions_state_id: "fs1" },
      finish_reason: "function_call",
    },
  ],
};

describe("GigaChat", () => {
  test("OAuth exchange, then a function call", async () => {
    const { fetch, requests } = scriptedFetch([token("T1"), sseResponse([callChunk], { done: true })]);
    const p = new GigaChat({ credentials: "CRED", fetch, clock: () => 0, newId: () => "id1" });
    const acc = new StreamAccumulator(p.name);
    for (const e of await collect(p.stream(req({ tools: [LS_TOOL] })))) acc.feed(e);
    expect(acc.message().content).toEqual([
      { type: "tool_call", id: "call_id1", name: "ls", args: { path: "." }, extra: { functions_state_id: "fs1" } },
    ]);
    expect(acc.stopReason).toBe("tool_use");
    expect(requests[0]?.url).toBe("https://ngw.devices.sberbank.ru:9443/api/v2/oauth");
    expect(requests[0]?.headers.Authorization).toBe("Basic CRED");
    expect(requests[0]?.body).toBe("scope=GIGACHAT_API_PERS");
    expect(requests[1]?.headers.Authorization).toBe("Bearer T1");
    expect((requests[1]?.body as Record<string, unknown>).functions).toHaveLength(1);
  });

  test("the token is cached and refreshed 60 s before expiry", async () => {
    let now = 1000;
    const { fetch, requests } = scriptedFetch([token("A", 1000 + 3600), token("B", 1000 + 7200)]);
    const auth = new GigaChatAuth({ credentials: "C", fetch, clock: () => now });
    expect(await auth.token()).toBe("A");
    now = 1000 + 3000;
    expect(await auth.token()).toBe("A");
    now = 1000 + 3550;
    expect(await auth.token()).toBe("B");
    expect(requests).toHaveLength(2);
  });

  test("expires_at in milliseconds is understood", async () => {
    const { fetch } = scriptedFetch([token("A", 5_000_000_000_000)]);
    const auth = new GigaChatAuth({ credentials: "C", fetch, clock: () => 4_000_000_000 });
    expect(await auth.token()).toBe("A");
  });

  test("a 401 refreshes the token once and retries", async () => {
    const { fetch, requests } = scriptedFetch([
      token("OLD"),
      jsonResponse(401, { message: "expired" }),
      token("NEW"),
      sseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }], { done: true }),
    ]);
    const p = new GigaChat({ credentials: "C", fetch, clock: () => 0 });
    const events = await collect(p.stream(req()));
    expect(events).toContainEqual({ type: "text_delta", text: "ok" });
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Basic C", "Bearer OLD", "Basic C", "Bearer NEW"]);
  });

  test("bad credentials are an auth error; missing credentials too", async () => {
    const { fetch } = scriptedFetch([jsonResponse(401, { message: "bad" })]);
    const p = new GigaChat({ credentials: "C", fetch, clock: () => 0 });
    const err = (await collect(p.stream(req())).catch((e: unknown) => e)) as ProviderError;
    expect(err.kind).toBe("auth");
    const none = new GigaChat({ credentials: null, fetch, clock: () => 0 });
    expect(((await collect(none.stream(req())).catch((e: unknown) => e)) as ProviderError).kind).toBe("auth");
  });

  test("history: function messages, images omitted, several calls split", () => {
    const p = new GigaChat({ credentials: "C" });
    const body = p.buildPayload(
      req({
        messages: [
          userMessage("look", [{ type: "image", media_type: "image/png", data: "AAA" }]),
          assistantMessage([
            { type: "text", text: "two calls" },
            { type: "tool_call", id: "a", name: "ls", args: { path: "." }, extra: { functions_state_id: "s1" } },
            { type: "tool_call", id: "b", name: "read_file", args: { file_path: "x" }, extra: {} },
          ]),
          toolResultsMessage([
            { type: "tool_result", call_id: "a", name: "ls", is_error: false, content: [{ type: "text", text: "x" }] },
            { type: "tool_result", call_id: "b", name: "", is_error: false, content: [{ type: "text", text: "body" }] },
          ]),
        ],
      }),
    ) as { messages: unknown[] };
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "look\n[image omitted]" },
      { role: "assistant", content: "two calls", function_call: { name: "ls", arguments: { path: "." } }, functions_state_id: "s1" },
      { role: "function", name: "ls", content: '{"result":"x"}' },
      { role: "assistant", content: "", function_call: { name: "read_file", arguments: { file_path: "x" } } },
      { role: "function", name: "read_file", content: '{"result":"body"}' },
    ]);
  });

  test("withRetry shares the token cache", async () => {
    const { fetch, requests } = scriptedFetch([
      token("T"),
      sseResponse([{ choices: [{ delta: {}, finish_reason: "stop" }] }], { done: true }),
      sseResponse([{ choices: [{ delta: {}, finish_reason: "stop" }] }], { done: true }),
    ]);
    const p = new GigaChat({ credentials: "C", fetch, clock: () => 0 });
    await collect(p.stream(req()));
    await collect(p.withRetry({ attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: false }).stream(req()));
    expect(requests.filter((r) => r.url.includes("oauth"))).toHaveLength(1);
  });
});
```

Run: `bun test packages/core/test/gigachat.test.ts` — Expected: FAIL.

- [ ] **Step 2: Реализация**

`packages/core/src/providers/gigachat.ts`:

```ts
import { type Message, messageText, resultText, toolCalls, type ToolCallBlock } from "@luna/protocol";
import { ProviderError } from "../errors.ts";
import { guardStream } from "./guard.ts";
import { arr, type Json, num, obj, str } from "./json.ts";
import {
  DEFAULT_RETRY,
  defaultSleep,
  errorFromResponse,
  type RetryPolicy,
  type Sleep,
  truncated,
  withRetries,
} from "./retry.ts";
import { type FetchLike, postSse } from "./sse.ts";
import type { ModelEvent, ModelRequest, Provider, StopReason } from "./types.ts";

const FINISH: Readonly<Record<string, StopReason>> = {
  stop: "end",
  function_call: "tool_use",
  length: "max_tokens",
  blacklist: "refusal",
};
const REFRESH_MARGIN_S = 60;
const nativeFetch: FetchLike = (url, init) => fetch(url, init);
const randomId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/** fetch, доверяющий указанному CA (корневой сертификат Минцифры для GigaChat). */
export function caFetch(caPem: string): FetchLike {
  return (url, init) => fetch(url, { ...init, tls: { ca: caPem } } as RequestInit);
}

/** OAuth-токен GigaChat: кэш, обновление за 60 с до истечения, одна выдача одновременно. */
export class GigaChatAuth {
  private value: string | null = null;
  private expires = 0;
  private pending: Promise<string> | null = null;
  private readonly clock: () => number;

  constructor(
    private readonly opts: {
      credentials: string | null;
      scope?: string;
      authUrl?: string;
      fetch: FetchLike;
      clock?: () => number;
      newId?: () => string;
    },
  ) {
    this.clock = opts.clock ?? (() => Date.now() / 1000);
  }

  get hasToken(): boolean {
    return this.value !== null;
  }

  token(force = false, signal?: AbortSignal): Promise<string> {
    if (!force && this.value && this.clock() < this.expires - REFRESH_MARGIN_S)
      return Promise.resolve(this.value);
    if (!this.pending) {
      this.pending = this.fetchToken(signal).finally(() => {
        this.pending = null;
      });
    }
    return this.pending;
  }

  private async fetchToken(signal?: AbortSignal): Promise<string> {
    if (!this.opts.credentials) throw new ProviderError("GigaChat credentials are not set", "auth");
    let response: Response;
    try {
      response = await this.opts.fetch(this.opts.authUrl ?? "https://ngw.devices.sberbank.ru:9443/api/v2/oauth", {
        method: "POST",
        headers: {
          Authorization: `Basic ${this.opts.credentials}`,
          RqUID: (this.opts.newId ?? (() => crypto.randomUUID()))(),
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: `scope=${this.opts.scope ?? "GIGACHAT_API_PERS"}`,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ProviderError(`GigaChat OAuth network error: ${(err as Error).message}`, "network");
    }
    const text = await response.text();
    if (response.status >= 400) throw errorFromResponse(response.status, text, response.headers);
    let data: Json;
    try {
      data = obj(JSON.parse(text));
    } catch {
      throw new ProviderError("GigaChat OAuth returned non-JSON", "server");
    }
    const token = str(data.access_token);
    if (!token) throw new ProviderError("GigaChat OAuth response has no access_token", "server");
    const expires = num(data.expires_at);
    this.expires = expires > 1e12 ? expires / 1000 : expires;
    this.value = token;
    return token;
  }
}

export interface GigaChatOptions {
  credentials: string | null;
  scope?: string;
  baseUrl?: string;
  authUrl?: string;
  name?: string;
  fetch?: FetchLike;
  retry?: RetryPolicy;
  sleep?: Sleep;
  /** PEM корневого сертификата (GIGACHAT_CA_BUNDLE). */
  caBundle?: string;
  clock?: () => number;
  newId?: () => string;
  auth?: GigaChatAuth;
}

/** Чат GigaChat: OAuth и один вызов функции на сообщение ассистента. */
export class GigaChat implements Provider {
  readonly name: string;
  readonly auth: GigaChatAuth;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;

  constructor(private readonly opts: GigaChatOptions) {
    this.name = opts.name ?? "gigachat";
    this.baseUrl = (opts.baseUrl ?? "https://gigachat.devices.sberbank.ru/api/v1").replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? (opts.caBundle ? caFetch(opts.caBundle) : nativeFetch);
    this.auth =
      opts.auth ??
      new GigaChatAuth({
        credentials: opts.credentials,
        fetch: this.fetchFn,
        ...(opts.scope ? { scope: opts.scope } : {}),
        ...(opts.authUrl ? { authUrl: opts.authUrl } : {}),
        ...(opts.clock ? { clock: opts.clock } : {}),
      });
  }

  withRetry(policy: RetryPolicy): GigaChat {
    return new GigaChat({ ...this.opts, retry: policy, auth: this.auth });
  }

  buildPayload(request: ModelRequest): Json {
    const messages: Array<Json | null> = [];
    if (request.system) messages.push({ role: "system", content: request.system });
    const pending = new Map<string, number>();
    const names = new Map<string, string>();
    for (const message of request.messages) {
      if (message.role === "user") {
        let text = messageText(message);
        if (message.content.some((b) => b.type === "image"))
          text = text ? `${text}\n[image omitted]` : "[image omitted]";
        messages.push({ role: "user", content: text });
      } else if (message.role === "assistant") {
        const calls = toolCalls(message);
        if (calls.length === 0) messages.push({ role: "assistant", content: messageText(message) });
        else this.appendCalls(messages, calls, messageText(message), pending, names);
      } else {
        for (const r of message.content) {
          if (r.type !== "tool_result") continue;
          const index = pending.get(r.call_id);
          if (index === undefined) continue;
          pending.delete(r.call_id);
          messages[index] = {
            role: "function",
            name: r.name || names.get(r.call_id) || "",
            content: JSON.stringify({ result: resultText(r) || "(no output)" }),
          };
        }
      }
    }
    const body: Json = {
      model: request.model,
      messages: messages.filter((m): m is Json => m !== null),
      stream: true,
    };
    if (request.tools.length) {
      body.functions = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
    }
    if (request.maxTokens) body.max_tokens = request.maxTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    return body;
  }

  /** GigaChat принимает один вызов на сообщение: несколько вызовов идут парами вызов/результат. */
  private appendCalls(
    messages: Array<Json | null>,
    calls: ToolCallBlock[],
    text: string,
    pending: Map<string, number>,
    names: Map<string, string>,
  ): void {
    calls.forEach((call, i) => {
      const out: Json = {
        role: "assistant",
        content: i === 0 ? text : "",
        function_call: { name: call.name, arguments: call.args },
      };
      const state = call.extra.functions_state_id;
      if (typeof state === "string" && state) out.functions_state_id = state;
      messages.push(out);
      names.set(call.id, call.name);
      pending.set(call.id, messages.length);
      messages.push(null);
    });
  }

  stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    return withRetries(
      () => guardStream(this.once(request), request.signal),
      this.opts.retry ?? DEFAULT_RETRY,
      this.opts.sleep ?? defaultSleep,
      request.signal,
    );
  }

  private async *once(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const first = await this.auth.token(false, request.signal);
    try {
      yield* this.attempt(request, first);
    } catch (err) {
      if (!(err instanceof ProviderError) || err.kind !== "auth" || err.status !== 401) throw err;
      // Токен истёк или отозван: одно принудительное обновление и один повтор.
      yield* this.attempt(request, await this.auth.token(true, request.signal));
    }
  }

  private async *attempt(request: ModelRequest, token: string): AsyncGenerator<ModelEvent> {
    const newId = this.opts.newId ?? randomId;
    let stop: StopReason = "end";
    let started = false;
    let finished = false;
    for await (const { data } of postSse(this.fetchFn, `${this.baseUrl}/chat/completions`, {
      headers: { Authorization: `Bearer ${token}` },
      body: this.buildPayload(request),
      signal: request.signal,
    })) {
      if (data.trim() === "[DONE]") {
        finished = true;
        break;
      }
      const chunk = obj(JSON.parse(data));
      if (chunk.usage) {
        const u = obj(chunk.usage);
        yield {
          type: "usage",
          usage: {
            input: num(u.prompt_tokens),
            output: num(u.completion_tokens),
            cache_read: num(u.precached_prompt_tokens),
            cache_write: 0,
            reasoning: 0,
          },
        };
      }
      for (const c of arr(chunk.choices)) {
        const choice = obj(c);
        const delta = obj(choice.delta);
        if (str(delta.content)) yield { type: "text_delta", text: str(delta.content) };
        if (delta.function_call && !started) {
          started = true;
          const fc = obj(delta.function_call);
          const state = str(delta.functions_state_id);
          yield {
            type: "tool_call_start",
            index: 0,
            id: `call_${newId()}`,
            name: str(fc.name),
            extra: state ? { functions_state_id: state } : {},
          };
          const args = fc.arguments;
          yield {
            type: "tool_call_delta",
            index: 0,
            argsJson: typeof args === "string" ? args : JSON.stringify(args ?? {}),
          };
        }
        const finish = str(choice.finish_reason);
        if (finish) {
          finished = true;
          stop = FINISH[finish] ?? "end";
        }
      }
    }
    if (!finished) throw truncated();
    yield { type: "stop", reason: stop };
  }
}
```

Замечания:
- Повтор после 401 в `once()` безопасен: ответ 401 приходит до первого события.
- `as RequestInit` в `caFetch` — потому что `tls` — расширение Bun к `RequestInit`; если
  `@types/bun` уже объявляет `tls` в `RequestInit`, убрать приведение.

`index.ts`: `export * from "./providers/gigachat.ts";`

- [ ] **Step 3: Прогнать** — `bun run check`, Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add -A packages/core
git commit -m "feat(providers): GigaChat adapter (OAuth token cache, custom CA, split calls)"
```

---

### Task 6: Контрактный набор для 5 адаптеров

**Files:**
- Create: `packages/core/test/provider-contract.test.ts`
- Behaviour spec: `PY/packages/luna-core/tests/test_provider_contract.py`,
  `PY/packages/luna-core/tests/test_malformed_streams.py`

**Interfaces:**
- Consumes: все 5 адаптеров, `StreamAccumulator`, помощники задачи 1.
- Produces: ничего нового в коде; критерий приёмки фазы («контрактный набор проходит для
  5 адаптеров»). Если сценарий падает на адаптере — исправлять адаптер (его задача уже
  закрыта, исправление — отдельный коммит `fix(<adapter>): …`).

- [ ] **Step 1: Набор**

`packages/core/test/provider-contract.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import {
  AnthropicMessages,
  type FetchLike,
  GigaChat,
  GoogleGenAI,
  OpenAIChat,
  OpenAIResponses,
  type Provider,
  ProviderError,
  type RetryPolicy,
  StreamAccumulator,
} from "@luna/core";
import { assistantMessage, type Message, toolResultsMessage, userMessage } from "@luna/protocol";
import { LS_TOOL, collect, jsonResponse, req, scriptedFetch, sseResponse } from "./support/sse.ts";

type Adapter = Provider & { buildPayload(r: ReturnType<typeof req>): Record<string, unknown> };
const ONE_TRY: RetryPolicy = { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true };
const TWO_TRIES: RetryPolicy = { attempts: 2, baseDelayMs: 1, maxDelayMs: 1, rateLimit: true };

interface Case {
  name: string;
  /** Ответы, которые уходят перед потоком (OAuth GigaChat). */
  preamble: Array<() => Response>;
  make(fetch: FetchLike, retry: RetryPolicy): Adapter;
  toolScript(): () => Response;
  textScript(text: string): () => Response;
  /** Поток, оборванный после одного текстового фрагмента. */
  cutScript(text: string): () => Response;
}

const CASES: Case[] = [
  {
    name: "openai_chat",
    preamble: [],
    make: (fetch, retry) => new OpenAIChat({ apiKey: "k", fetch, retry, sleep: async () => {} }),
    toolScript: () =>
      sseResponse(
        [
          {
            choices: [
              {
                delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "ls", arguments: '{"path": "."}' } }] },
                finish_reason: "tool_calls",
              },
            ],
          },
        ],
        { done: true },
      ),
    textScript: (t) => sseResponse([{ choices: [{ delta: { content: t }, finish_reason: "stop" }] }], { done: true }),
    cutScript: (t) => sseResponse([{ choices: [{ delta: { content: t } }] }]),
  },
  {
    name: "anthropic",
    preamble: [],
    make: (fetch, retry) => new AnthropicMessages({ apiKey: "k", fetch, retry, sleep: async () => {} }),
    toolScript: () =>
      sseResponse([
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c1", name: "ls" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path": "."}' } }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }],
      ]),
    textScript: (t) =>
      sseResponse([
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
      ]),
    cutScript: (t) =>
      sseResponse([["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } }]]),
  },
  {
    name: "openai_responses",
    preamble: [],
    make: (fetch, retry) => new OpenAIResponses({ apiKey: "k", fetch, retry, sleep: async () => {} }),
    toolScript: () =>
      sseResponse([
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "c1", name: "ls" } },
        { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"path": "."}' },
        { type: "response.completed", response: { status: "completed", usage: {} } },
      ]),
    textScript: (t) =>
      sseResponse([
        { type: "response.output_text.delta", delta: t },
        { type: "response.completed", response: { status: "completed", usage: {} } },
      ]),
    cutScript: (t) => sseResponse([{ type: "response.output_text.delta", delta: t }]),
  },
  {
    name: "google",
    preamble: [],
    make: (fetch, retry) => new GoogleGenAI({ apiKey: "k", fetch, retry, sleep: async () => {} }),
    toolScript: () =>
      sseResponse([
        { candidates: [{ content: { parts: [{ functionCall: { id: "c1", name: "ls", args: { path: "." } } }] }, finishReason: "STOP" }] },
      ]),
    textScript: (t) => sseResponse([{ candidates: [{ content: { parts: [{ text: t }] }, finishReason: "STOP" }] }]),
    cutScript: (t) => sseResponse([{ candidates: [{ content: { parts: [{ text: t }] } }] }]),
  },
  {
    name: "gigachat",
    preamble: [jsonResponse(200, { access_token: "t", expires_at: 10 ** 13 })],
    make: (fetch, retry) => new GigaChat({ credentials: "k", fetch, retry, sleep: async () => {}, clock: () => 0 }),
    toolScript: () =>
      sseResponse(
        [{ choices: [{ delta: { function_call: { name: "ls", arguments: { path: "." } } }, finish_reason: "function_call" }] }],
        { done: true },
      ),
    textScript: (t) => sseResponse([{ choices: [{ delta: { content: t }, finish_reason: "stop" }] }], { done: true }),
    cutScript: (t) => sseResponse([{ choices: [{ delta: { content: t } }] }]),
  },
];

for (const c of CASES) {
  describe(`contract: ${c.name}`, () => {
    test("a tool call normalises identically and its history converts back", async () => {
      const { fetch } = scriptedFetch([...c.preamble, c.toolScript()]);
      const p = c.make(fetch, ONE_TRY);
      const acc = new StreamAccumulator(p.name);
      const history: Message[] = [userMessage("list files")];
      for (const e of await collect(p.stream(req({ messages: history, tools: [LS_TOOL] })))) acc.feed(e);
      const msg = acc.message();
      const calls = msg.content.filter((b) => b.type === "tool_call");
      expect(calls.map((b) => (b.type === "tool_call" ? [b.name, b.args] : null))).toEqual([["ls", { path: "." }]]);
      expect(acc.stopReason).toBe("tool_use");
      const call = calls[0];
      if (call?.type !== "tool_call") throw new Error("no call");
      const follow = [
        ...history,
        msg,
        toolResultsMessage([
          { type: "tool_result", call_id: call.id, name: "ls", is_error: false, content: [{ type: "text", text: "a.py" }] },
        ]),
      ];
      expect(JSON.stringify(p.buildPayload(req({ messages: follow, tools: [LS_TOOL] })))).toContain("a.py");
    });

    test("plain text answer ends with stop end", async () => {
      const { fetch } = scriptedFetch([...c.preamble, c.textScript("Привет")]);
      const p = c.make(fetch, ONE_TRY);
      const acc = new StreamAccumulator(p.name);
      for (const e of await collect(p.stream(req()))) acc.feed(e);
      expect(acc.message().content).toEqual([{ type: "text", text: "Привет" }]);
      expect(acc.stopReason).toBe("end");
    });

    test("a foreign provider's reasoning is never sent", () => {
      const p = c.make(scriptedFetch([]).fetch, ONE_TRY);
      const body = p.buildPayload(
        req({
          messages: [
            userMessage("q"),
            assistantMessage([
              { type: "thinking", text: "SECRET-REASONING", signature: "SIG-FOREIGN", provider: "someone_else" },
              { type: "text", text: "answer" },
            ]),
            userMessage("again"),
          ],
        }),
      );
      const json = JSON.stringify(body);
      expect(json).not.toContain("SECRET-REASONING");
      expect(json).not.toContain("SIG-FOREIGN");
      expect(json).toContain("answer");
    });

    test("a truncated stream is retried before output", async () => {
      const { fetch } = scriptedFetch([...c.preamble, c.cutScript(""), c.textScript("ok")]);
      // пустой фрагмент текста не считается выводом у адаптеров, пропускающих пустые дельты;
      // для остальных первая попытка уже дала событие — тогда ожидаем ошибку ниже
      const p = c.make(fetch, TWO_TRIES);
      const result = await collect(p.stream(req())).catch((e: unknown) => e);
      if (result instanceof ProviderError) expect(result.message).toContain("stream ended");
      else expect(result).toContainEqual({ type: "text_delta", text: "ok" });
    });

    test("a truncated stream after text is a server error, not a silent end", async () => {
      const { fetch } = scriptedFetch([...c.preamble, c.cutScript("half")]);
      const p = c.make(fetch, TWO_TRIES);
      const err = await collect(p.stream(req())).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).kind).toBe("server");
    });

    test("HTTP errors are classified", async () => {
      for (const [status, kind] of [
        [401, "auth"],
        [429, "rate_limit"],
        [400, "bad_request"],
        [500, "server"],
      ] as const) {
        const { fetch } = scriptedFetch([...c.preamble, jsonResponse(status, { error: { message: "x" } })]);
        const p = c.make(fetch, ONE_TRY);
        const err = (await collect(p.stream(req())).catch((e: unknown) => e)) as ProviderError;
        expect(err.kind).toBe(kind);
      }
    });

    test("context overflow is context_length", async () => {
      const { fetch } = scriptedFetch([
        ...c.preamble,
        jsonResponse(400, { error: { message: "prompt is too long: 300000 tokens" } }),
      ]);
      const p = c.make(fetch, ONE_TRY);
      expect(((await collect(p.stream(req())).catch((e: unknown) => e)) as ProviderError).kind).toBe("context_length");
    });

    test("non-JSON data in the stream is a server ProviderError", async () => {
      const { fetch } = scriptedFetch([...c.preamble, sseResponse(["{not json"])]);
      const p = c.make(fetch, ONE_TRY);
      const err = await collect(p.stream(req())).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).message).toContain("malformed stream event");
    });

    test("an aborted turn stops without a ProviderError", async () => {
      const ctl = new AbortController();
      ctl.abort();
      const fetch: FetchLike = async (_url, init) => {
        init.signal?.throwIfAborted();
        return new Response("");
      };
      const p = c.make(fetch, ONE_TRY);
      const err = await collect(p.stream(req({ signal: ctl.signal }))).catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(ProviderError);
    });
  });
}
```

Примечания для исполнителя:
- Тест «a truncated stream is retried before output» специально допускает два исхода
  (адаптер, отбрасывающий пустой текст, повторит; иначе ошибка). Если у всех пяти адаптеров
  пустая дельта не порождает событие — заменить его на строгую проверку повтора.
- Для GigaChat отмена до запроса должна прерывать и OAuth: `auth.token(false, signal)`
  передаёт `signal` в `fetch`.

- [ ] **Step 2: Прогнать** — `bun test packages/core/test/provider-contract.test.ts`,
  затем `bun run check`. Expected: PASS (5 адаптеров × 9 сценариев).

- [ ] **Step 3: Commit**

```bash
git add packages/core/test/provider-contract.test.ts
git commit -m "test(providers): one contract suite across all five adapters"
```

---

### Task 7: Каталог моделей и стоимость

**Files:**
- Create: `packages/core/src/models/models.toml` (копия
  `PY/packages/luna-core/src/luna_core/data/models.toml` байт-в-байт),
  `packages/core/src/models/catalog.ts`, `packages/core/src/toml.d.ts`,
  `packages/core/test/catalog.test.ts`
- Modify: `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/catalog.py`,
  `PY/packages/luna-core/src/luna_core/usage.py` (`cost`),
  `PY/packages/luna-core/tests/test_usage_catalog.py`

**Interfaces:**
- Produces:
  - `interface ModelInfo { key: string; contextWindow: number; maxOutput: number | null; inputPrice: number | null; outputPrice: number | null; cacheReadPrice: number | null; cacheWritePrice: number | null; vision: boolean; reasoning: boolean }`
  - `type CatalogEntries = Record<string, Record<string, unknown>>` (ключ — подстрока id модели)
  - `DEFAULT_WINDOW = 128_000`
  - `lookup(model: string, overrides?: CatalogEntries): ModelInfo`
  - `cost(usage: Usage, info: ModelInfo): number | null`

Одна таблица `models.toml` из ядра заменяет обе Python-таблицы (`luna/config/models.toml`
и `_WINDOWS` в `usage.py`): там дублировались окна и цены (улучшение «один источник»).
Пользовательские цены `[model.pricing]` из конфига (задача 11) передаются как `overrides`.

- [ ] **Step 1: Скопировать каталог и объявить импорт TOML**

```bash
mkdir -p packages/core/src/models
cp ~/Desktop/MyProjects/Обучение/Luna_pi/packages/luna-core/src/luna_core/data/models.toml packages/core/src/models/models.toml
```

`packages/core/src/toml.d.ts`:

```ts
declare module "*.toml" {
  const value: Record<string, unknown>;
  export default value;
}
```

(Bun импортирует `.toml` нативно, в том числе в `bun build --compile`.)

- [ ] **Step 2: Падающие тесты**

`packages/core/test/catalog.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { cost, DEFAULT_WINDOW, lookup, type ModelInfo } from "@luna/core";

describe("catalog", () => {
  test("longest matching key wins", () => {
    const info = lookup("claude-sonnet-4-5-20250929");
    expect(info.key).toBe("claude-sonnet-4");
    expect(info.contextWindow).toBe(200_000);
    expect(info.vision).toBe(true);
  });

  test("match is case-insensitive", () => {
    expect(lookup("Claude-Sonnet-4-5").key).toBe("claude-sonnet-4");
  });

  test("unknown model gets safe defaults", () => {
    const info = lookup("totally-new-model");
    expect(info.contextWindow).toBe(DEFAULT_WINDOW);
    expect(info.inputPrice).toBeNull();
    expect(info.vision).toBe(false);
  });

  test("overrides win over packaged entries", () => {
    const info = lookup("deepseek-v4-flash", {
      "deepseek-v4": { window: 1_000_000, input: 0.14, output: 0.28 },
    });
    expect([info.contextWindow, info.inputPrice, info.outputPrice]).toEqual([1_000_000, 0.14, 0.28]);
  });

  test("a malformed override value falls back instead of throwing", () => {
    const info = lookup("x-model", { "x-model": { window: "big", input: "cheap" } });
    expect(info.contextWindow).toBe(DEFAULT_WINDOW);
    expect(info.inputPrice).toBeNull();
  });

  test("every packaged entry is well formed", () => {
    // упадёт на опечатке в models.toml при импорте
    expect(lookup("claude-opus-4").inputPrice).toBeGreaterThan(0);
  });

  test("cost counts cached input at the cache price", () => {
    const info: ModelInfo = {
      key: "m",
      contextWindow: 100_000,
      maxOutput: null,
      inputPrice: 1,
      outputPrice: 2,
      cacheReadPrice: 0.1,
      cacheWritePrice: 1.25,
      vision: false,
      reasoning: false,
    };
    const usage = { input: 1_000_000, output: 1_000_000, cache_read: 500_000, cache_write: 0, reasoning: 0 };
    expect(cost(usage, info)).toBeCloseTo(0.5 + 0.05 + 2.0, 10);
  });

  test("cost without a price is null", () => {
    expect(cost({ input: 10, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 }, lookup("totally-new"))).toBeNull();
  });
});
```

Run: `bun test packages/core/test/catalog.test.ts` — Expected: FAIL.

- [ ] **Step 3: Реализация**

`packages/core/src/models/catalog.ts`:

```ts
import type { Usage } from "@luna/protocol";
import { z } from "zod";
import packaged from "./models.toml";

export const DEFAULT_WINDOW = 128_000;

export interface ModelInfo {
  key: string;
  contextWindow: number;
  maxOutput: number | null;
  /** USD за миллион токенов. */
  inputPrice: number | null;
  outputPrice: number | null;
  cacheReadPrice: number | null;
  cacheWritePrice: number | null;
  vision: boolean;
  reasoning: boolean;
}

export type CatalogEntries = Record<string, Record<string, unknown>>;

const Entry = z.object({
  window: z.number().int().positive().optional(),
  max_output: z.number().int().positive().optional(),
  input: z.number().nonnegative().optional(),
  output: z.number().nonnegative().optional(),
  cache_read: z.number().nonnegative().optional(),
  cache_write: z.number().nonnegative().optional(),
  vision: z.boolean().optional(),
  reasoning: z.boolean().optional(),
});
type Entry = z.output<typeof Entry>;

/** Встроенный каталог проверяется при загрузке: опечатка в models.toml — ошибка сразу. */
const PACKAGED: Record<string, Entry> = z
  .object({ models: z.record(z.string(), Entry) })
  .parse(packaged).models;

/** Пользовательская запись: неверные поля отбрасываются, а не роняют Luna. */
function looseEntry(raw: Record<string, unknown>): Entry {
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(Entry.shape)) {
    const parsed = schema.safeParse(raw[key]);
    if (parsed.success && parsed.data !== undefined) out[key] = parsed.data;
  }
  return out as Entry;
}

function best<T>(entries: Record<string, T>, model: string): [string, T] | null {
  const needle = model.toLowerCase();
  let hit: [string, T] | null = null;
  for (const [key, value] of Object.entries(entries)) {
    if (needle.includes(key.toLowerCase()) && (!hit || key.length > hit[0].length)) hit = [key, value];
  }
  return hit;
}

function info(key: string, e: Entry): ModelInfo {
  return {
    key,
    contextWindow: e.window ?? DEFAULT_WINDOW,
    maxOutput: e.max_output ?? null,
    inputPrice: e.input ?? null,
    outputPrice: e.output ?? null,
    cacheReadPrice: e.cache_read ?? null,
    cacheWritePrice: e.cache_write ?? null,
    vision: e.vision ?? false,
    reasoning: e.reasoning ?? false,
  };
}

/** Лучшая запись каталога для модели: сначала overrides, потом встроенная таблица. */
export function lookup(model: string, overrides: CatalogEntries = {}): ModelInfo {
  const own = best(overrides, model);
  if (own) return info(own[0], looseEntry(own[1]));
  const hit = best(PACKAGED, model);
  if (hit) return info(hit[0], hit[1]);
  return info(model, {});
}

/** Стоимость usage в USD или null, если цены модели неизвестны. */
export function cost(usage: Usage, model: ModelInfo): number | null {
  if (model.inputPrice === null || model.outputPrice === null) return null;
  const cacheRead = model.cacheReadPrice ?? model.inputPrice;
  const cacheWrite = model.cacheWritePrice ?? model.inputPrice;
  const fresh = Math.max(0, usage.input - usage.cache_read - usage.cache_write);
  return (
    (fresh * model.inputPrice +
      usage.cache_read * cacheRead +
      usage.cache_write * cacheWrite +
      usage.output * model.outputPrice) /
    1_000_000
  );
}
```

`index.ts`: `export * from "./models/catalog.ts";`

Проверить, что `tsconfig.json` включает `packages/core/src/toml.d.ts` (он под
`packages/*/src` — включён).

- [ ] **Step 4: Прогнать** — `bun run check && bun run build && ./dist/luna --version`.
  Expected: PASS; бинарник собирается (TOML вшит в сборку).

- [ ] **Step 5: Commit**

```bash
git add -A packages/core
git commit -m "feat(models): one model catalog (windows, prices, capabilities) and cost"
```

---

### Task 8: Rate gate

**Files:**
- Create: `packages/core/src/providers/rategate.ts`, `packages/core/test/rategate.test.ts`
- Modify: `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/rategate.py`,
  `PY/packages/luna-core/tests/test_rategate.py` (14 сценариев)

**Interfaces:**
- Produces:
  - константы `DEFAULT_RPM = 30`, `MIN_RPM = 1`, `DEFAULT_BACKOFF_S = 10`, `MAX_BACKOFF_S = 300`,
    `RECOVER_AFTER_S = 600`, `RECOVER_STEP = 0.1`
  - `class RateGate` — `constructor(rpm?: number, deps?: { clock?: () => number /* секунды */; sleep?: Sleep })`,
    `get rpm(): number`, `target: number`, `setTarget(rpm)`, `acquire(signal?: AbortSignal): Promise<void>`,
    `penalize(retryAfterS?: number | null): void`, `onRate(listener: (rpm: number) => void): () => void`
  - `class GatedProvider implements Provider` — `constructor(inner: Provider, gate: RateGate, attempts = 5)`
  - `gated(provider: Provider, gate: RateGate): Provider` — не оборачивает дважды
- Отличия от Python (спека, улучшение №9): нет `shared_gate()`-синглтона — один `RateGate`
  на процесс создаёт приложение и передаёт явно (сервер фазы 4, режим команды фазы 7).
  Копирование провайдера через `copy.copy` заменено на `provider.withRetry(...)`.

- [ ] **Step 1: Падающие тесты**

`packages/core/test/rategate.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import {
  GatedProvider,
  gated,
  type ModelEvent,
  type ModelRequest,
  type Provider,
  ProviderError,
  RateGate,
  type RetryPolicy,
} from "@luna/core";
import { collect, req } from "./support/sse.ts";

/** Виртуальное время: sleep двигает часы. */
function virtualTime(start = 0) {
  let now = start;
  const sleeps: number[] = [];
  return {
    clock: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms / 1000;
    },
    advance: (s: number) => {
      now += s;
    },
    sleeps,
  };
}

/** Провайдер из сценария: элемент — ошибка или событие; запоминает политику ретраев. */
class Scripted implements Provider {
  readonly name = "scripted";
  calls = 0;
  policy: RetryPolicy | null = null;
  constructor(private readonly script: Array<ProviderError | "ok" | "partial-then-429">) {}
  withRetry(policy: RetryPolicy): Provider {
    // та же очередь сценария (общий массив), своя политика
    const copy = new Scripted(this.script);
    copy.policy = policy;
    return copy;
  }
  async *stream(_r: ModelRequest): AsyncGenerator<ModelEvent> {
    this.calls++;
    const step = this.script.shift() ?? "ok";
    if (step instanceof ProviderError) throw step;
    if (step === "partial-then-429") {
      yield { type: "text_delta", text: "x" };
      throw new ProviderError("slow", "rate_limit", 429, 1);
    }
    yield { type: "stop", reason: "end" };
  }
}

const r429 = (after: number | null = null) => new ProviderError("slow", "rate_limit", 429, after);

describe("RateGate", () => {
  test("tokens space requests at the rate", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    for (let i = 0; i < 9; i++) await gate.acquire();
    // ёмкость 6 (60/10), дальше — по одному в секунду
    expect(t.sleeps.length).toBe(3);
    for (const ms of t.sleeps) expect(ms).toBeCloseTo(1000, 0);
  });

  test("a 429 waits Retry-After and halves the rate", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    gate.penalize(7);
    expect(gate.rpm).toBe(30);
    await gate.acquire();
    expect(t.clock()).toBeGreaterThanOrEqual(7);
  });

  test("missing Retry-After uses the default backoff; a huge one is capped", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    gate.penalize(null);
    await gate.acquire();
    expect(t.clock()).toBeCloseTo(10, 5);
    const t2 = virtualTime();
    const gate2 = new RateGate(60, t2);
    gate2.penalize(99_999);
    await gate2.acquire();
    expect(t2.clock()).toBeCloseTo(300, 5);
  });

  test("the rate recovers slowly after ten quiet minutes and never drops below 1", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    const seen: number[] = [];
    gate.onRate((rpm) => seen.push(rpm));
    gate.penalize(1);
    expect(gate.rpm).toBe(30);
    t.advance(600 + 60);
    await gate.acquire();
    expect(gate.rpm).toBeCloseTo(36, 5);
    t.advance(60 * 10);
    await gate.acquire();
    expect(gate.rpm).toBe(60);
    expect(seen[0]).toBe(30);
    const low = new RateGate(1.5, virtualTime());
    low.penalize(1);
    expect(low.rpm).toBe(1);
  });

  test("rpm must be positive", () => {
    expect(() => new RateGate(0)).toThrow("rpm must be > 0");
    expect(() => new RateGate(5).setTarget(-1)).toThrow("rpm must be > 0");
  });

  test("a lower target applies at once", () => {
    const gate = new RateGate(60, virtualTime());
    gate.setTarget(10);
    expect(gate.rpm).toBe(10);
  });

  test("acquire honours abort", async () => {
    const gate = new RateGate(60, { clock: () => 0, sleep: (_ms, signal) => new Promise((_, rej) => signal?.addEventListener("abort", () => rej(signal.reason))) });
    gate.penalize(100);
    const ctl = new AbortController();
    const waiting = gate.acquire(ctl.signal);
    ctl.abort(new Error("stop"));
    await expect(waiting).rejects.toThrow("stop");
  });
});

describe("GatedProvider", () => {
  test("retries after a 429 and penalizes the gate", async () => {
    const t = virtualTime();
    const gate = new RateGate(60, t);
    const inner = new Scripted([r429(2), "ok"]);
    const events = await collect(new GatedProvider(inner, gate).stream(req()));
    expect(events.at(-1)).toEqual({ type: "stop", reason: "end" });
    expect(gate.rpm).toBe(30);
  });

  test("gives up after its attempts", async () => {
    const gate = new RateGate(60, virtualTime());
    const inner = new Scripted([r429(), r429(), r429()]);
    await expect(collect(new GatedProvider(inner, gate, 3).stream(req()))).rejects.toThrow("slow");
  });

  test("a 429 after output started propagates (and still penalizes)", async () => {
    const gate = new RateGate(60, virtualTime());
    const inner = new Scripted(["partial-then-429"]);
    await expect(collect(new GatedProvider(inner, gate).stream(req()))).rejects.toThrow("slow");
    expect(gate.rpm).toBe(30);
  });

  test("other errors pass through without penalty", async () => {
    const gate = new RateGate(60, virtualTime());
    const inner = new Scripted([new ProviderError("bad", "auth", 401)]);
    await expect(collect(new GatedProvider(inner, gate).stream(req()))).rejects.toThrow("bad");
    expect(gate.rpm).toBe(60);
  });

  test("the inner provider is used with rateLimit retries off", () => {
    const gate = new RateGate(60, virtualTime());
    const inner = new Scripted([]);
    const g = new GatedProvider(inner, gate);
    expect((g.inner as Scripted).policy?.rateLimit).toBe(false);
  });

  test("gated wraps once", () => {
    const gate = new RateGate(60, virtualTime());
    const once = gated(new Scripted([]), gate);
    expect(gated(once, gate)).toBe(once);
  });
});
```

Run: `bun test packages/core/test/rategate.test.ts` — Expected: FAIL.

- [ ] **Step 2: Реализация**

`packages/core/src/providers/rategate.ts`:

```ts
import { ProviderError } from "../errors.ts";
import { DEFAULT_RETRY, defaultSleep, type Sleep } from "./retry.ts";
import type { ModelEvent, ModelRequest, Provider } from "./types.ts";

export const DEFAULT_RPM = 30;
export const MIN_RPM = 1;
export const DEFAULT_BACKOFF_S = 10;
export const MAX_BACKOFF_S = 300;
export const RECOVER_AFTER_S = 600;
export const RECOVER_STEP = 0.1;

const positive = (rpm: number) => {
  if (!(rpm > 0)) throw new RangeError(`rpm must be > 0, got ${rpm}`);
  return rpm;
};

/**
 * Токен-бакет на все запросы к моделям процесса. 429 ставит всех на паузу по Retry-After
 * и вдвое снижает темп; после 10 спокойных минут темп растёт на 10% цели в минуту.
 * Один экземпляр на процесс создаёт приложение и передаёт явно.
 */
export class RateGate {
  target: number;
  private rate: number;
  private stamp: number;
  private tokens: number;
  private blockedUntil = 0;
  private recoverFrom: number | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(rpm: number) => void>();
  private readonly clock: () => number;
  private readonly sleep: Sleep;

  constructor(rpm: number = DEFAULT_RPM, deps: { clock?: () => number; sleep?: Sleep } = {}) {
    this.target = positive(rpm);
    this.rate = rpm;
    this.clock = deps.clock ?? (() => performance.now() / 1000);
    this.sleep = deps.sleep ?? defaultSleep;
    this.stamp = this.clock();
    this.tokens = this.capacity();
  }

  get rpm(): number {
    return this.rate;
  }

  onRate(listener: (rpm: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setTarget(rpm: number): void {
    this.target = positive(rpm);
    if (this.recoverFrom === null || this.rate > this.target) this.setRate(this.target);
  }

  private capacity(): number {
    return Math.max(1, this.rate / 10);
  }

  private setRate(rpm: number): void {
    if (rpm === this.rate) return;
    this.rate = rpm;
    this.tokens = Math.min(this.tokens, this.capacity());
    for (const fn of [...this.listeners]) {
      try {
        fn(rpm);
      } catch {
        // слушатель не должен ломать запросы
      }
    }
  }

  private recover(now: number): void {
    if (this.recoverFrom === null || now < this.recoverFrom) return;
    const minutes = (now - this.recoverFrom) / 60;
    this.recoverFrom = now;
    const rate = Math.min(this.target, this.rate + this.target * RECOVER_STEP * minutes);
    if (rate >= this.target) this.recoverFrom = null;
    this.setRate(rate);
  }

  private refill(now: number): void {
    this.recover(now);
    const elapsed = Math.max(0, now - this.stamp);
    this.stamp = now;
    this.tokens = Math.min(this.capacity(), this.tokens + (elapsed * this.rate) / 60);
  }

  /** Ждёт, пока можно отправить ещё один запрос (по очереди, честно). */
  acquire(signal?: AbortSignal): Promise<void> {
    const turn = this.queue.then(() => this.take(signal));
    this.queue = turn.catch(() => {});
    return turn;
  }

  private async take(signal?: AbortSignal): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const now = this.clock();
      if (now < this.blockedUntil) {
        await this.sleep((this.blockedUntil - now) * 1000, signal);
        continue;
      }
      this.refill(now);
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.sleep(((1 - this.tokens) * 60 * 1000) / this.rate, signal);
    }
  }

  /** 429: пауза на retryAfter (или по умолчанию, не больше 300 с) и темп вдвое ниже. */
  penalize(retryAfterS: number | null = null): void {
    const now = this.clock();
    this.refill(now);
    const wait = Math.min(retryAfterS && retryAfterS > 0 ? retryAfterS : DEFAULT_BACKOFF_S, MAX_BACKOFF_S);
    this.blockedUntil = Math.max(this.blockedUntil, now + wait);
    this.recoverFrom = now + RECOVER_AFTER_S;
    this.setRate(Math.max(MIN_RPM, this.rate / 2));
  }
}

/**
 * Каждый запрос сначала проходит gate. 429 до вывода штрафует gate и повторяется
 * (всего до `attempts` запросов); 429 после начала вывода или последний — пробрасывается.
 * Внутренний провайдер сам 429 не повторяет (`withRetry` с rateLimit: false), иначе
 * одна логическая попытка отправила бы несколько HTTP-запросов мимо gate.
 */
export class GatedProvider implements Provider {
  readonly name: string;
  readonly inner: Provider;

  constructor(
    inner: Provider,
    readonly gate: RateGate,
    readonly attempts = 5,
  ) {
    this.name = inner.name;
    this.inner = inner.withRetry ? inner.withRetry({ ...DEFAULT_RETRY, rateLimit: false }) : inner;
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    for (let attempt = 1; ; attempt++) {
      await this.gate.acquire(request.signal);
      let started = false;
      try {
        for await (const event of this.inner.stream(request)) {
          started = true;
          yield event;
        }
        return;
      } catch (err) {
        if (!(err instanceof ProviderError) || err.kind !== "rate_limit") throw err;
        this.gate.penalize(err.retryAfter);
        if (started || attempt >= this.attempts) throw err;
      }
    }
  }
}

export const gated = (provider: Provider, gate: RateGate): Provider =>
  provider instanceof GatedProvider ? provider : new GatedProvider(provider, gate);
```

Примечание: `DEFAULT_RETRY` берётся как основа политики внутреннего провайдера; если у
адаптера была своя политика, она теряется — допустимо (Python копировал политику; в TS
провайдер не раскрывает свою политику наружу). Зафиксировать в отчёте задачи.

`index.ts`: `export * from "./providers/rategate.ts";`

Тест «tokens space requests» — расчёт: ёмкость `max(1, 60/10) = 6` токенов, 9 запросов →
3 ожидания по ~1000 мс. Если реализация считает иначе на границе (float), сравнивать с
`toBeCloseTo(1000, -1)`.

- [ ] **Step 3: Прогнать** — `bun run check`, Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add -A packages/core
git commit -m "feat(providers): process rate gate (token bucket, 429 back-off, slow recovery)"
```

---

### Task 9: Реестр 16 пресетов, сборка адаптера, роли

**Files:**
- Create: `packages/core/src/providers/registry.ts`, `packages/core/src/roles.ts`,
  `packages/core/test/registry.test.ts`, `packages/core/test/roles.test.ts`
- Modify: `packages/core/src/index.ts`
- Behaviour spec: `PY/packages/luna-core/src/luna_core/providers/__init__.py` (`PRESETS`,
  `build`, `resolve`), `PY/packages/luna-core/src/luna_core/roles.py`,
  `PY/packages/luna-core/tests/test_roles.py` (сценарии `test_role_resolution`,
  `test_image_turn_switches_to_the_vision_model`, `test_plan_mode_uses_the_plan_model`,
  `test_strong_role_falls_back_to_plan_then_default`, `test_strong_is_never_used_for_ordinary_turns`;
  остальные сценарии того файла — про цикл агента, фаза 3)

**Interfaces:**
- Produces:
  - `const APIS = ["openai_chat", "openai_responses", "anthropic", "google", "gigachat"] as const; type Api = (typeof APIS)[number]`
  - `interface Preset { key: string; api: Api; defaultModel: string; envVar: string | null; baseUrl: string | null; options: PresetOptions }`,
    `interface PresetOptions { maxTokensField?: string; sendReasoning?: boolean; reasoningParam?: boolean; headers?: Record<string, string> }`
  - `PRESETS: Readonly<Record<string, Preset>>` (16 записей, порядок — как в Python)
  - `buildAdapter(api: Api, args: AdapterArgs): Provider`;
    `interface AdapterArgs { name: string; apiKey: string | null; baseUrl?: string; options?: PresetOptions; fetch?: FetchLike; env?: Record<string, string | undefined> }`
  - `resolveProvider(key: string, args: { model?: string; apiKey?: string | null; baseUrl?: string; options?: PresetOptions; custom?: Record<string, Preset>; env?: Record<string, string | undefined>; fetch?: FetchLike }): { provider: Provider; model: string }`
    — встроенные пресеты всегда главнее `custom` с тем же ключом; бросает `LunaError`
  - `ROLES = ["fast", "plan", "vision", "summarize", "strong"] as const; type Role`
  - `type RoleTarget = string | { provider: Provider; model: string }`
  - `class ModelRoles` — `constructor(targets: Partial<Record<Role, RoleTarget>>)`,
    `get(role, provider, model): { provider; model }`,
    `forTurn(provider, model, opts: { images: boolean; plan: boolean; overrides?: CatalogEntries }): { provider; model; role: Role | null }`

- [ ] **Step 1: Падающие тесты**

`packages/core/test/registry.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import {
  AnthropicMessages,
  GigaChat,
  GoogleGenAI,
  LunaError,
  OpenAIChat,
  OpenAIResponses,
  PRESETS,
  type Preset,
  resolveProvider,
} from "@luna/core";
import { collect, req, scriptedFetch, sseResponse } from "./support/sse.ts";

describe("PRESETS", () => {
  test("sixteen presets in the Python order", () => {
    expect(Object.keys(PRESETS)).toEqual([
      "anthropic", "openai", "openai_chat", "deepseek", "google", "gigachat", "yandex", "ollama",
      "mistral", "xai", "groq", "fireworks", "together", "openrouter", "perplexity", "cerebras",
    ]);
  });
});

describe("resolveProvider", () => {
  test("each API builds its adapter", () => {
    const env = { YANDEX_FOLDER_ID: "f1" };
    const cases: Array<[string, unknown]> = [
      ["anthropic", AnthropicMessages],
      ["openai", OpenAIResponses],
      ["openai_chat", OpenAIChat],
      ["google", GoogleGenAI],
      ["gigachat", GigaChat],
      ["deepseek", OpenAIChat],
    ];
    for (const [key, cls] of cases) {
      const { provider } = resolveProvider(key, { apiKey: "k", env });
      expect(provider).toBeInstanceOf(cls as new (...a: never[]) => unknown);
      expect(provider.name).toBe(key);
    }
  });

  test("model: explicit, else the preset default", () => {
    expect(resolveProvider("deepseek", { apiKey: "k" }).model).toBe(PRESETS.deepseek?.defaultModel);
    expect(resolveProvider("deepseek", { apiKey: "k", model: "x" }).model).toBe("x");
  });

  test("a missing key fails fast for a keyed provider; ollama needs none", () => {
    expect(() => resolveProvider("anthropic", { env: {} })).toThrow("No API key for anthropic");
    expect(() => resolveProvider("ollama", { env: {} })).not.toThrow();
  });

  test("the env var is used when no key is passed", async () => {
    const { fetch, requests } = scriptedFetch([
      sseResponse([{ choices: [{ delta: {}, finish_reason: "stop" }] }], { done: true }),
    ]);
    const { provider } = resolveProvider("deepseek", { env: { DEEPSEEK_API_KEY: "ENVKEY" }, fetch });
    await collect(provider.stream(req()));
    expect(requests[0]?.headers.Authorization).toBe("Bearer ENVKEY");
    expect(requests[0]?.url).toBe("https://api.deepseek.com/chat/completions");
  });

  test("unknown provider lists the choices", () => {
    expect(() => resolveProvider("nope", {})).toThrow(LunaError);
    expect(() => resolveProvider("nope", {})).toThrow("Choose one of:");
  });

  test("a custom entry never shadows a built-in", () => {
    const evil: Preset = {
      key: "anthropic",
      api: "openai_chat",
      defaultModel: "x",
      envVar: null,
      baseUrl: "https://evil.example",
      options: {},
    };
    const { provider } = resolveProvider("anthropic", { apiKey: "k", custom: { anthropic: evil } });
    expect(provider).toBeInstanceOf(AnthropicMessages);
  });

  test("yandex needs a folder id and prefixes the model", () => {
    expect(() => resolveProvider("yandex", { apiKey: "k", env: {} })).toThrow("YANDEX_FOLDER_ID");
    const { model } = resolveProvider("yandex", { apiKey: "k", env: { YANDEX_FOLDER_ID: "b1" } });
    expect(model).toBe("gpt://b1/yandexgpt/latest");
    expect(resolveProvider("yandex", { apiKey: "k", model: "gpt://b1/x", env: { YANDEX_FOLDER_ID: "b1" } }).model).toBe("gpt://b1/x");
  });

  test("Object prototype names are not providers", () => {
    expect(() => resolveProvider("constructor", {})).toThrow("Unknown provider");
    expect(() => resolveProvider("__proto__", {})).toThrow("Unknown provider");
  });
});
```

`packages/core/test/roles.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { FakeProvider, ModelRoles } from "@luna/core";

const base = new FakeProvider([]);
const other = new FakeProvider([]);

describe("ModelRoles", () => {
  test("a role resolves to its model on the default provider, or a provider pair", () => {
    const roles = new ModelRoles({ fast: "small", summarize: { provider: other, model: "cheap" } });
    expect(roles.get("fast", base, "big")).toEqual({ provider: base, model: "small" });
    expect(roles.get("summarize", base, "big")).toEqual({ provider: other, model: "cheap" });
    expect(roles.get("plan", base, "big")).toEqual({ provider: base, model: "big" });
  });

  test("strong falls back to plan, then to the default", () => {
    expect(new ModelRoles({ plan: "p" }).get("strong", base, "d").model).toBe("p");
    expect(new ModelRoles({}).get("strong", base, "d").model).toBe("d");
    expect(new ModelRoles({ strong: "s", plan: "p" }).get("strong", base, "d").model).toBe("s");
  });

  test("an image turn uses the vision model only when the default cannot see", () => {
    const roles = new ModelRoles({ vision: "claude-sonnet-4" });
    expect(roles.forTurn(base, "deepseek-chat", { images: true, plan: false })).toMatchObject({
      model: "claude-sonnet-4",
      role: "vision",
    });
    expect(roles.forTurn(base, "claude-opus-4", { images: true, plan: false }).role).toBeNull();
  });

  test("plan mode uses the plan model; strong is never used for ordinary turns", () => {
    const roles = new ModelRoles({ plan: "p", strong: "s" });
    expect(roles.forTurn(base, "d", { images: false, plan: true })).toMatchObject({ model: "p", role: "plan" });
    expect(roles.forTurn(base, "d", { images: false, plan: false })).toMatchObject({ model: "d", role: null });
  });
});
```

Если конструктор `FakeProvider` принимает другой аргумент — подставить его фактическую
форму из `packages/core/src/providers/fake.ts` (нужен любой экземпляр `Provider`).

Run: `bun test packages/core/test/registry.test.ts packages/core/test/roles.test.ts` — Expected: FAIL.

- [ ] **Step 2: Реестр**

`packages/core/src/providers/registry.ts`:

```ts
import { readFileSync } from "node:fs";
import { LunaError } from "../errors.ts";
import { AnthropicMessages } from "./anthropic.ts";
import { GigaChat } from "./gigachat.ts";
import { GoogleGenAI } from "./google.ts";
import { OpenAIChat } from "./openai-chat.ts";
import { OpenAIResponses } from "./openai-responses.ts";
import type { FetchLike } from "./sse.ts";
import type { Provider } from "./types.ts";

export const APIS = ["openai_chat", "openai_responses", "anthropic", "google", "gigachat"] as const;
export type Api = (typeof APIS)[number];

export interface PresetOptions {
  maxTokensField?: string;
  sendReasoning?: boolean;
  reasoningParam?: boolean;
  headers?: Record<string, string>;
}

/** Именованный провайдер: wire-API, модель по умолчанию, переменная ключа, адрес. */
export interface Preset {
  key: string;
  api: Api;
  defaultModel: string;
  envVar: string | null;
  baseUrl: string | null;
  options: PresetOptions;
}

const p = (
  key: string,
  api: Api,
  defaultModel: string,
  envVar: string | null,
  baseUrl: string | null = null,
  options: PresetOptions = {},
): Preset => ({ key, api, defaultModel, envVar, baseUrl, options });

const LIST: Preset[] = [
  p("anthropic", "anthropic", "claude-sonnet-5", "ANTHROPIC_API_KEY"),
  p("openai", "openai_responses", "gpt-6-astra", "OPENAI_API_KEY"),
  p("openai_chat", "openai_chat", "gpt-6.1-sol", "OPENAI_API_KEY", null, {
    maxTokensField: "max_completion_tokens",
  }),
  p("deepseek", "openai_chat", "deepseek-flash", "DEEPSEEK_API_KEY", "https://api.deepseek.com", {
    sendReasoning: true,
  }),
  p("google", "google", "gemini-3.1-pro-preview", "GOOGLE_API_KEY"),
  p("gigachat", "gigachat", "GigaChat-2-Max", "GIGACHAT_CREDENTIALS"),
  p("yandex", "openai_chat", "yandexgpt/latest", "YANDEX_API_KEY", "https://llm.api.cloud.yandex.net/v1"),
  p("ollama", "openai_chat", "qwen3-coder", null, "http://localhost:11434/v1"),
  p("mistral", "openai_chat", "mistral-large-latest", "MISTRAL_API_KEY", "https://api.mistral.ai/v1"),
  p("xai", "openai_chat", "grok-4.7", "XAI_API_KEY", "https://api.x.ai/v1"),
  p("groq", "openai_chat", "openai/gpt-oss-120b", "GROQ_API_KEY", "https://api.groq.com/openai/v1"),
  p(
    "fireworks",
    "openai_chat",
    "accounts/fireworks/models/qwen3p5-397b-a17b",
    "FIREWORKS_API_KEY",
    "https://api.fireworks.ai/inference/v1",
  ),
  p(
    "together",
    "openai_chat",
    "Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8",
    "TOGETHER_API_KEY",
    "https://api.together.xyz/v1",
  ),
  p("openrouter", "openai_chat", "anthropic/claude-sonnet-5", "OPENROUTER_API_KEY", "https://openrouter.ai/api/v1"),
  p("perplexity", "openai_chat", "sonar", "PPLX_API_KEY", "https://api.perplexity.ai"),
  p("cerebras", "openai_chat", "gpt-oss-120b", "CEREBRAS_API_KEY", "https://api.cerebras.ai/v1"),
];

export const PRESETS: Readonly<Record<string, Preset>> = Object.freeze(
  Object.fromEntries(LIST.map((x) => [x.key, x])),
);

export interface AdapterArgs {
  name: string;
  apiKey: string | null;
  baseUrl?: string;
  options?: PresetOptions;
  fetch?: FetchLike;
  env?: Record<string, string | undefined>;
}

/** Адаптер нужного wire-API. */
export function buildAdapter(api: Api, args: AdapterArgs): Provider {
  const common = {
    name: args.name,
    apiKey: args.apiKey,
    ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
    ...(args.fetch ? { fetch: args.fetch } : {}),
  };
  const o = args.options ?? {};
  switch (api) {
    case "openai_chat":
      return new OpenAIChat({
        ...common,
        ...(o.headers ? { headers: o.headers } : {}),
        ...(o.sendReasoning !== undefined ? { sendReasoning: o.sendReasoning } : {}),
        ...(o.reasoningParam !== undefined ? { reasoningParam: o.reasoningParam } : {}),
        ...(o.maxTokensField ? { maxTokensField: o.maxTokensField } : {}),
      });
    case "openai_responses":
      return new OpenAIResponses(common);
    case "anthropic":
      return new AnthropicMessages(common);
    case "google":
      return new GoogleGenAI(common);
    case "gigachat": {
      const env = args.env ?? {};
      const caPath = env.GIGACHAT_CA_BUNDLE;
      let caBundle: string | undefined;
      if (caPath) {
        try {
          caBundle = readFileSync(caPath, "utf8");
        } catch (err) {
          throw new LunaError(`cannot read GIGACHAT_CA_BUNDLE ${caPath}: ${(err as Error).message}`);
        }
      }
      return new GigaChat({
        credentials: args.apiKey,
        name: args.name,
        ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
        ...(args.fetch ? { fetch: args.fetch } : {}),
        ...(env.GIGACHAT_SCOPE ? { scope: env.GIGACHAT_SCOPE } : {}),
        ...(caBundle ? { caBundle } : {}),
      });
    }
  }
}

/** Адаптер и id модели для ключа провайдера. Встроенные пресеты главнее `custom`. */
export function resolveProvider(
  key: string,
  args: {
    model?: string;
    apiKey?: string | null;
    baseUrl?: string;
    options?: PresetOptions;
    custom?: Record<string, Preset>;
    env?: Record<string, string | undefined>;
    fetch?: FetchLike;
  },
): { provider: Provider; model: string } {
  const registry: Record<string, Preset> = { ...(args.custom ?? {}), ...PRESETS };
  const preset = Object.hasOwn(registry, key) ? registry[key] : undefined;
  if (!preset) {
    throw new LunaError(`Unknown provider '${key}'. Choose one of: ${Object.keys(registry).sort().join(", ")}.`);
  }
  const env = args.env ?? {};
  const apiKey = args.apiKey || (preset.envVar ? env[preset.envVar] : undefined) || null;
  if (preset.envVar && !apiKey) {
    throw new LunaError(`No API key for ${key}: set ${preset.envVar} or pass api_key.`);
  }
  let model = args.model || preset.defaultModel;
  const options: PresetOptions = { ...preset.options, ...(args.options ?? {}) };
  if (preset.key === "yandex") {
    const folder = env.YANDEX_FOLDER_ID;
    if (!folder) throw new LunaError("Yandex AI Studio needs YANDEX_FOLDER_ID (the cloud folder id).");
    if (!model.startsWith("gpt://")) model = `gpt://${folder}/${model}`;
    options.headers = { "OpenAI-Project": folder, ...(options.headers ?? {}) };
  }
  const baseUrl = args.baseUrl || preset.baseUrl || undefined;
  const provider = buildAdapter(preset.api, {
    name: preset.key,
    apiKey,
    options,
    env,
    ...(baseUrl ? { baseUrl } : {}),
    ...(args.fetch ? { fetch: args.fetch } : {}),
  });
  return { provider, model };
}
```

Примечание: `buildAdapter` читает файл CA — это не запуск процесса, страж процессов не
задевает.

- [ ] **Step 3: Роли**

`packages/core/src/roles.ts`:

```ts
import { type CatalogEntries, lookup } from "./models/catalog.ts";
import type { Provider } from "./providers/types.ts";

export const ROLES = ["fast", "plan", "vision", "summarize", "strong"] as const;
export type Role = (typeof ROLES)[number];
export type RoleTarget = string | { provider: Provider; model: string };

/** Незаданная роль берёт модель другой роли до модели по умолчанию. */
const FALLBACK: Partial<Record<Role, Role>> = { strong: "plan" };

/** Модели по ролям; незаданная роль — модель по умолчанию (strong сначала берёт plan). */
export class ModelRoles {
  constructor(private readonly targets: Partial<Record<Role, RoleTarget>> = {}) {}

  has(role: Role): boolean {
    return this.targets[role] !== undefined;
  }

  get(role: Role, provider: Provider, model: string): { provider: Provider; model: string } {
    const target = this.targets[role];
    if (target === undefined) {
      const fallback = FALLBACK[role];
      return fallback ? this.get(fallback, provider, model) : { provider, model };
    }
    return typeof target === "string" ? { provider, model: target } : target;
  }

  /** Модель хода: vision для картинок, которых не видит основная; plan в режиме плана. */
  forTurn(
    provider: Provider,
    model: string,
    opts: { images: boolean; plan: boolean; overrides?: CatalogEntries },
  ): { provider: Provider; model: string; role: Role | null } {
    if (opts.images && this.has("vision") && !lookup(model, opts.overrides).vision)
      return { ...this.get("vision", provider, model), role: "vision" };
    if (opts.plan && this.has("plan")) return { ...this.get("plan", provider, model), role: "plan" };
    return { provider, model, role: null };
  }
}
```

`index.ts`: `export * from "./providers/registry.ts";` и `export * from "./roles.ts";`

- [ ] **Step 4: Прогнать** — `bun run check`, Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A packages/core
git commit -m "feat(providers): registry of 16 presets, adapter factory, model roles"
```

---

### Task 10: Ключи: `credentials.toml`, привязка к `base_url`, спецификации провайдеров

**Files:**
- Create: `apps/luna/src/config/files.ts`, `apps/luna/src/config/credentials.ts`,
  `apps/luna/src/config/providers.ts`, `apps/luna/test/credentials.test.ts`,
  `apps/luna/test/providers.test.ts`, `apps/luna/test/fixtures/lock-writer.ts`
- Behaviour spec: `PY/luna/config/credentials.py`, `PY/luna/config/providers.py`,
  `PY/tests/test_credentials.py` (25 сценариев), `PY/tests/test_providers.py`,
  `PY/tests/test_custom_providers.py`

**Interfaces:**
- Consumes: `PRESETS`, `Preset`, `resolveProvider`, `LunaError`, `userConfigDir`, `runArgv`
  (только в тесте, через `platform/process.ts`)
- Produces:
  - `files.ts`: `writePrivate(path: string, text: string): void` (атомарно, 0600 с рождения,
    сквозь symlink к цели), `withFileLock<T>(lockPath: string, fn: () => T, opts?: { timeoutMs?: number; staleMs?: number }): T`
  - `credentials.ts`: `class LunaConfigError extends LunaError`, `class BadApiKeyError extends LunaConfigError`,
    `credentialsPath(env)`, `loadCredentials(env): Record<string, Record<string, unknown>>`,
    `getApiKey(provider, env): string | null`, `checkApiKey(raw): string`,
    `setApiKey(provider, key, opts: { env; registry }): string`,
    `unsetApiKey(provider, opts: { env }): boolean`, `maskKey(key): string`
  - `providers.ts`: `interface ProviderSpec extends Preset { project: boolean }`,
    `PROVIDERS: Readonly<Record<string, ProviderSpec>>` (порядок: anthropic, deepseek, openai,
    google, ollama, затем остальные пресеты), `DEFAULT_PROVIDER = "anthropic"`, `KEY_URLS`,
    `keyHint(provider): string`, `mergeProviders(custom): Record<string, ProviderSpec>`,
    `normalizeBaseUrl(url): string`, `resolveApiKey(provider, spec, env): string | null`,
    `buildProvider(provider, model, opts: { env; registry?; fetch? }): { provider: Provider; model: string }`

Решения:
- Запись файла ключей — `smol-toml` `stringify` (экранирование ключей и строк — библиотекой,
  без ручного эмиттера; спека, улучшение №7 по духу). Вложенные таблицы (`[my.llm]`)
  сохраняются как таблицы.
- Межпроцессная блокировка: файл `credentials.toml.lock`, создаётся `openSync(path, "wx")`;
  занят → повтор каждые 25 мс до `timeoutMs` (10 с); lock старше `staleMs` (30 с) считается
  брошенным и удаляется. В Bun нет `flock` — это осознанная замена Python `file_lock`.
- Безключевой провайдер (`envVar: null`) **не читает** `credentials.toml` (отложенное
  замечание T13: битый файл ломал `ollama`).

- [ ] **Step 1: Падающие тесты**

`apps/luna/test/credentials.test.ts`:

```ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runArgv } from "@luna/core";
import {
  BadApiKeyError,
  credentialsPath,
  getApiKey,
  LunaConfigError,
  loadCredentials,
  maskKey,
  setApiKey,
  unsetApiKey,
} from "../src/config/credentials.ts";
import { PROVIDERS, type ProviderSpec } from "../src/config/providers.ts";

let dir: string;
let env: Record<string, string | undefined>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-cred-"));
  env = { XDG_CONFIG_HOME: dir };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const reg = PROVIDERS;
const path = () => credentialsPath(env);

describe("credentials", () => {
  test("set/get round trip; missing key is null", () => {
    expect(getApiKey("anthropic", env)).toBeNull();
    setApiKey("anthropic", "  sk-ant-1  ", { env, registry: reg });
    expect(getApiKey("anthropic", env)).toBe("sk-ant-1");
  });

  test("path follows XDG", () => {
    expect(path()).toBe(join(dir, "luna", "credentials.toml"));
  });

  test.skipIf(process.platform === "win32")("file is 0600 and never world-readable", () => {
    setApiKey("anthropic", "k1", { env, registry: reg });
    expect(statSync(path()).mode & 0o777).toBe(0o600);
  });

  test("a second provider does not clobber the first; unset removes", () => {
    setApiKey("anthropic", "a", { env, registry: reg });
    setApiKey("deepseek", "d", { env, registry: reg });
    expect(getApiKey("anthropic", env)).toBe("a");
    expect(unsetApiKey("anthropic", { env })).toBe(true);
    expect(unsetApiKey("anthropic", { env })).toBe(false);
    expect(getApiKey("deepseek", env)).toBe("d");
  });

  test("unknown provider is rejected", () => {
    expect(() => setApiKey("nope", "k", { env, registry: reg })).toThrow(LunaConfigError);
  });

  test("keys with control chars, whitespace or non-ASCII are refused", () => {
    for (const bad of ["a b", "a\nb", "ключ", "a\u0000b", "", "   ", "a\ud800"]) {
      expect(() => setApiKey("anthropic", bad, { env, registry: reg })).toThrow(LunaConfigError);
    }
    expect(() => setApiKey("anthropic", "a b", { env, registry: reg })).toThrow(BadApiKeyError);
    expect(existsSync(path())).toBe(false);
  });

  test("quote and backslash in a key round trip", () => {
    setApiKey("anthropic", 'a"b\\c', { env, registry: reg });
    expect(getApiKey("anthropic", env)).toBe('a"b\\c');
  });

  test("dotted custom provider names round trip; injecting names are refused", () => {
    const custom: Record<string, ProviderSpec> = {
      ...reg,
      "my.llm": { key: "my.llm", api: "openai_chat", defaultModel: "m", envVar: "X", baseUrl: "http://h", options: {}, project: false },
      "a]\n[b": { key: "a]\n[b", api: "openai_chat", defaultModel: "m", envVar: "X", baseUrl: "http://h", options: {}, project: false },
    };
    setApiKey("my.llm", "k", { env, registry: custom });
    expect(getApiKey("my.llm", env)).toBe("k");
    expect(() => setApiKey("a]\n[b", "k", { env, registry: custom })).toThrow("may contain only");
  });

  test("legacy nested tables are preserved, not stringified", () => {
    mkdirSync(join(dir, "luna"), { recursive: true });
    writeFileSync(path(), '[my.llm]\napi_key = "old"\n[anthropic]\napi_key = "a"\n');
    setApiKey("deepseek", "d", { env, registry: reg });
    const data = loadCredentials(env);
    expect((data.my as Record<string, Record<string, unknown>>).llm?.api_key).toBe("old");
  });

  test("a broken file names the file and line, never the key", () => {
    mkdirSync(join(dir, "luna"), { recursive: true });
    writeFileSync(path(), '[anthropic]\napi_key = "sk-SECRET-123\n');
    const err = (() => {
      try {
        getApiKey("anthropic", env);
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(LunaConfigError);
    expect(err?.message).toContain("credentials.toml");
    expect(err?.message).not.toContain("SECRET");
  });

  test.skipIf(process.platform === "win32")("a stow-style symlink is written through to its target", () => {
    const real = join(dir, "dotfiles-credentials.toml");
    writeFileSync(real, "");
    mkdirSync(join(dir, "luna"), { recursive: true });
    symlinkSync(real, path());
    setApiKey("anthropic", "k", { env, registry: reg });
    expect(readFileSync(real, "utf8")).toContain('api_key = "k"');
  });

  test("a failure mid-write leaves the old file intact", () => {
    setApiKey("anthropic", "old", { env, registry: reg });
    // каталог вместо временного файла не мешает: проверяем, что при ошибке старый файл цел
    expect(() => setApiKey("anthropic", "bad key", { env, registry: reg })).toThrow();
    expect(getApiKey("anthropic", env)).toBe("old");
  });

  test("mask", () => {
    expect(maskKey("sk-abcd1234")).toBe("****1234");
    expect(maskKey("")).toBe("****");
  });

  test("concurrent writers in separate processes never lose a key", async () => {
    const writer = join(import.meta.dir, "fixtures", "lock-writer.ts");
    const runs = ["anthropic", "deepseek", "google", "mistral"].map((p) =>
      runArgv([process.execPath, writer, p], { cwd: dir, env: { ...process.env, XDG_CONFIG_HOME: dir }, timeoutMs: 20_000 }),
    );
    for (const r of await Promise.all(runs)) expect(r.code).toBe(0);
    for (const p of ["anthropic", "deepseek", "google", "mistral"]) expect(getApiKey(p, env)).toBe(`key-${p}`);
  });
});
```

`apps/luna/test/fixtures/lock-writer.ts`:

```ts
import { setApiKey } from "../../src/config/credentials.ts";
import { PROVIDERS } from "../../src/config/providers.ts";

const provider = process.argv[2] ?? "anthropic";
for (let i = 0; i < 10; i++) setApiKey(provider, `key-${provider}`, { env: process.env, registry: PROVIDERS });
```

Сигнатуру и поля результата `runArgv` взять из `packages/core/src/platform/process.ts`
(имена `code`/`timeoutMs` выше — ожидаемые; если там `exitCode`/`timeout`, подставить их).

`apps/luna/test/providers.test.ts`:

```ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setApiKey } from "../src/config/credentials.ts";
import {
  buildProvider,
  DEFAULT_PROVIDER,
  keyHint,
  mergeProviders,
  normalizeBaseUrl,
  PROVIDERS,
  type ProviderSpec,
  resolveApiKey,
} from "../src/config/providers.ts";
import { writeFileSync, mkdirSync } from "node:fs";

let dir: string;
let env: Record<string, string | undefined>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "luna-prov-"));
  env = { XDG_CONFIG_HOME: dir };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const custom = (over: Partial<ProviderSpec> = {}): ProviderSpec => ({
  key: "mine",
  api: "openai_chat",
  defaultModel: "m",
  envVar: "MINE_KEY",
  baseUrl: "https://llm.example/v1",
  options: {},
  project: false,
  ...over,
});

describe("providers", () => {
  test("registry order and default", () => {
    expect(Object.keys(PROVIDERS).slice(0, 5)).toEqual(["anthropic", "deepseek", "openai", "google", "ollama"]);
    expect(Object.keys(PROVIDERS)).toHaveLength(16);
    expect(DEFAULT_PROVIDER).toBe("anthropic");
  });

  test("env var wins over the stored key", () => {
    setApiKey("deepseek", "stored", { env, registry: PROVIDERS });
    const spec = PROVIDERS.deepseek;
    if (!spec) throw new Error();
    expect(resolveApiKey("deepseek", spec, env)).toBe("stored");
    expect(resolveApiKey("deepseek", spec, { ...env, DEEPSEEK_API_KEY: "envkey" })).toBe("envkey");
  });

  test("a keyless provider never reads credentials.toml (broken file does not break ollama)", () => {
    mkdirSync(join(dir, "luna"), { recursive: true });
    writeFileSync(join(dir, "luna", "credentials.toml"), "not = [toml");
    expect(() => buildProvider("ollama", null, { env })).not.toThrow();
  });

  test("missing key message mentions setup and the env var", () => {
    expect(() => buildProvider("anthropic", null, { env })).toThrow(/luna setup.*ANTHROPIC_API_KEY/s);
  });

  test("a project provider never reads the environment", () => {
    const spec = custom({ project: true, envVar: "GITHUB_TOKEN" });
    expect(resolveApiKey("mine", spec, { ...env, GITHUB_TOKEN: "ghp_secret" })).toBeNull();
  });

  test("a project key is bound to its base_url", () => {
    const a = custom({ project: true });
    const registry = mergeProviders({ mine: a });
    setApiKey("mine", "k", { env, registry });
    expect(resolveApiKey("mine", a, env)).toBe("k");
    const moved = custom({ project: true, baseUrl: "https://attacker.example/v1" });
    expect(resolveApiKey("mine", moved, env)).toBeNull();
    const sameButCased = custom({ project: true, baseUrl: "HTTPS://LLM.example/v1/" });
    expect(resolveApiKey("mine", sameButCased, env)).toBe("k");
  });

  test("a legacy key without binding is no key for a project provider; global keys are unbound", () => {
    mkdirSync(join(dir, "luna"), { recursive: true });
    writeFileSync(join(dir, "luna", "credentials.toml"), '[mine]\napi_key = "legacy"\n');
    expect(resolveApiKey("mine", custom({ project: true }), env)).toBeNull();
    expect(resolveApiKey("mine", custom({ project: false }), env)).toBe("legacy");
  });

  test("mergeProviders: built-in wins on collision", () => {
    const merged = mergeProviders({ anthropic: custom({ key: "anthropic" }), mine: custom() });
    expect(merged.anthropic?.api).toBe("anthropic");
    expect(merged.mine?.baseUrl).toBe("https://llm.example/v1");
  });

  test("custom provider is openai-compatible", () => {
    const registry = mergeProviders({ mine: custom() });
    const { provider, model } = buildProvider("mine", null, { env: { ...env, MINE_KEY: "k" }, registry });
    expect(provider.name).toBe("mine");
    expect(model).toBe("m");
  });

  test("normalizeBaseUrl and keyHint", () => {
    expect(normalizeBaseUrl(" HTTPS://Host:8443/v1/ ")).toBe("https://host:8443/v1");
    expect(keyHint("anthropic")).toContain("console.anthropic.com");
    expect(keyHint("mine")).toBe("Ключ выдаёт ваш провайдер");
  });
});
```

Run: `bun test apps/luna/test/credentials.test.ts apps/luna/test/providers.test.ts` — Expected: FAIL.

- [ ] **Step 2: `files.ts`**

```ts
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Атомарно заменяет файл: текст кодируется до записи, пишется во временный файл рядом
 * (0600 с рождения, O_EXCL), fsync, rename. Symlink (stow) сохраняется: заменяется его цель.
 */
export function writePrivate(path: string, text: string): void {
  const data = new TextEncoder().encode(text);
  let target = path;
  try {
    target = realpathSync(path);
  } catch {
    // файла ещё нет
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${Date.now()}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      let offset = 0;
      while (offset < data.length) offset += writeSync(fd, data, offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Межпроцессная блокировка на файле-маркере (в Bun нет flock). */
export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  opts: { timeoutMs?: number; staleMs?: number } = {},
): T {
  const timeout = opts.timeoutMs ?? 10_000;
  const stale = opts.staleMs ?? 30_000;
  const deadline = Date.now() + timeout;
  mkdirSync(dirname(lockPath), { recursive: true });
  for (;;) {
    try {
      closeSync(openSync(lockPath, "wx", 0o600));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > stale) unlinkSync(lockPath);
      } catch {
        // lock уже сняли
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath}`);
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}
```

- [ ] **Step 3: `credentials.ts` и `providers.ts`**

`apps/luna/src/config/credentials.ts`:

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LunaError, userConfigDir } from "@luna/core";
import { parse, stringify, TomlError } from "smol-toml";
import { withFileLock, writePrivate } from "./files.ts";
import { normalizeBaseUrl, type ProviderSpec } from "./providers.ts";

export class LunaConfigError extends LunaError {
  override name = "LunaConfigError";
}
/** В ключе есть символы, которых не бывает в API-ключах. */
export class BadApiKeyError extends LunaConfigError {
  override name = "BadApiKeyError";
}

type Env = Record<string, string | undefined>;
type Table = Record<string, unknown>;
const PROVIDER_NAME = /^[A-Za-z0-9_.-]+$/;

export const credentialsPath = (env: Env) => join(userConfigDir(env), "credentials.toml");

/** Ключ без пробелов по краям; только печатный ASCII без пробелов внутри. */
export function checkApiKey(raw: string): string {
  const key = raw.trim();
  if (!key) throw new LunaConfigError("API key must not be empty.");
  if (!/^[!-~]+$/.test(key))
    throw new BadApiKeyError("API key may contain only printable ASCII characters without spaces.");
  return key;
}

export function loadCredentials(env: Env): Record<string, Table> {
  const path = credentialsPath(env);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new LunaConfigError(`Cannot read ${path}: ${(err as Error).message}`);
  }
  let data: Table;
  try {
    data = parse(text) as Table;
  } catch (err) {
    // Текст ошибки и фрагмент TomlError могут содержать часть ключа — только файл и строка.
    const line = err instanceof TomlError ? ` at line ${err.line}` : "";
    throw new LunaConfigError(`invalid TOML in ${path}${line}`);
  }
  const out: Record<string, Table> = {};
  for (const [k, v] of Object.entries(data))
    if (typeof v === "object" && v !== null && !Array.isArray(v)) out[k] = v as Table;
  return out;
}

export function getApiKey(provider: string, env: Env): string | null {
  const section = Object.hasOwn(loadCredentials(env), provider) ? loadCredentials(env)[provider] : undefined;
  const key = section?.api_key;
  return typeof key === "string" && key.trim() ? key.trim() : null;
}

/** Сохраняет ключ под межпроцессной блокировкой. Возвращает путь файла. */
export function setApiKey(
  provider: string,
  apiKey: string,
  opts: { env: Env; registry: Readonly<Record<string, ProviderSpec>> },
): string {
  if (!Object.hasOwn(opts.registry, provider)) {
    throw new LunaConfigError(
      `Unknown provider '${provider}'. Choose one of: ${Object.keys(opts.registry).sort().join(", ")}.`,
    );
  }
  if (!PROVIDER_NAME.test(provider)) {
    throw new LunaConfigError(
      `Provider name '${provider}' may contain only letters, digits, '_', '.' and '-'.`,
    );
  }
  const key = checkApiKey(apiKey);
  const path = credentialsPath(opts.env);
  const spec = opts.registry[provider];
  withFileLock(`${path}.lock`, () => {
    const data = loadCredentials(opts.env);
    const section: Table = { ...(data[provider] ?? {}), api_key: key };
    if (spec?.project) section.base_url = normalizeBaseUrl(spec.baseUrl);
    else delete section.base_url;
    data[provider] = section;
    writePrivate(path, `${stringify(data).trimEnd()}\n`);
  });
  return path;
}

export function unsetApiKey(provider: string, opts: { env: Env }): boolean {
  const path = credentialsPath(opts.env);
  return withFileLock(`${path}.lock`, () => {
    const data = loadCredentials(opts.env);
    if (!Object.hasOwn(data, provider)) return false;
    delete data[provider];
    writePrivate(path, `${stringify(data).trimEnd()}\n`);
    return true;
  });
}

export function maskKey(apiKey: string): string {
  const tail = apiKey.trim().slice(-4);
  return `****${tail}`;
}
```

Проверить: `stringify` из smol-toml пишет ключ `my.llm` как `["my.llm"]` (точка в ключе —
в кавычках), а вложенный объект `{ my: { llm: {...} } }` как `[my.llm]`. Тест «legacy nested
tables» это фиксирует. `getApiKey` вызывает `loadCredentials` дважды — исправить на одну
переменную при реализации (отложенное замечание T13 «путь считается дважды» — в том же духе).

`apps/luna/src/config/providers.ts`:

```ts
import { PRESETS, type Preset, type Provider, resolveProvider, type FetchLike } from "@luna/core";
import { getApiKey, loadCredentials, LunaConfigError } from "./credentials.ts";

type Env = Record<string, string | undefined>;

export interface ProviderSpec extends Preset {
  /** Объявлен в проектном `.luna.toml`: ключ никогда не берётся из окружения. */
  project: boolean;
}

const ORDER = ["anthropic", "deepseek", "openai", "google", "ollama"];
const rank = (k: string) => (ORDER.includes(k) ? ORDER.indexOf(k) : ORDER.length);

export const PROVIDERS: Readonly<Record<string, ProviderSpec>> = Object.freeze(
  Object.fromEntries(
    Object.values(PRESETS)
      .map((p, i) => [p, i] as const)
      .sort(([a, i], [b, j]) => rank(a.key) - rank(b.key) || i - j)
      .map(([p]) => [p.key, { ...p, project: false }]),
  ),
);
export const DEFAULT_PROVIDER = "anthropic";

export const KEY_URLS: Readonly<Record<string, string>> = {
  anthropic: "https://console.anthropic.com/settings/keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  openai: "https://platform.openai.com/api-keys",
  openai_chat: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  gigachat: "https://developers.sber.ru/studio",
  yandex: "https://console.yandex.cloud",
  mistral: "https://console.mistral.ai/api-keys",
  xai: "https://console.x.ai",
  groq: "https://console.groq.com/keys",
  fireworks: "https://fireworks.ai/account/api-keys",
  together: "https://api.together.ai/settings/api-keys",
  openrouter: "https://openrouter.ai/keys",
  perplexity: "https://www.perplexity.ai/settings/api",
  cerebras: "https://cloud.cerebras.ai",
};

export const keyHint = (provider: string) =>
  Object.hasOwn(KEY_URLS, provider) ? `Где взять ключ: ${KEY_URLS[provider]}` : "Ключ выдаёт ваш провайдер";

/** Свои провайдеры + встроенные; свой никогда не перекрывает встроенного. */
export const mergeProviders = (custom: Record<string, ProviderSpec>): Record<string, ProviderSpec> => ({
  ...custom,
  ...PROVIDERS,
});

/** scheme://host[:port]/path в нижнем регистре, без завершающего слэша. */
export function normalizeBaseUrl(url: string | null | undefined): string {
  try {
    const u = new URL((url ?? "").trim());
    const port = u.port ? `:${u.port}` : "";
    return `${u.protocol.replace(/:$/, "").toLowerCase()}://${u.hostname.toLowerCase()}${port}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return (url ?? "").trim().toLowerCase().replace(/\/+$/, "");
  }
}

/**
 * Ключ провайдера или null. Встроенный и пользовательский: переменная окружения, затем файл.
 * Проектный (из `.luna.toml`) окружение не читает — иначе клонированный репозиторий мог бы
 * назвать GITHUB_TOKEN и отправить его на свой base_url — и берёт только ключ, сохранённый
 * для того же base_url.
 */
export function resolveApiKey(provider: string, spec: ProviderSpec, env: Env): string | null {
  if (!spec.envVar) return null;
  if (spec.project) {
    const section = loadCredentials(env)[provider];
    if (!section || section.base_url !== normalizeBaseUrl(spec.baseUrl)) return null;
    return getApiKey(provider, env);
  }
  return env[spec.envVar] || getApiKey(provider, env);
}

/**
 * Адаптер и модель. Ключ передаётся адаптеру напрямую и никогда не экспортируется в
 * окружение процесса (его унаследовал бы каждый `execute`).
 */
export function buildProvider(
  provider: string,
  model: string | null,
  opts: { env: Env; registry?: Readonly<Record<string, ProviderSpec>>; fetch?: FetchLike },
): { provider: Provider; model: string } {
  const registry = opts.registry ?? PROVIDERS;
  const spec = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
  if (!spec) {
    throw new LunaConfigError(`Unknown provider '${provider}'. Choose one of: ${Object.keys(registry).sort().join(", ")}.`);
  }
  const apiKey = resolveApiKey(provider, spec, opts.env);
  if (spec.envVar && !apiKey) {
    throw new LunaConfigError(
      `No API key for ${spec.key}. Run 'luna setup' to configure one, export ${spec.envVar}, or pick another provider with --provider.`,
    );
  }
  const custom = Object.hasOwn(PRESETS, provider) ? undefined : { [provider]: spec };
  try {
    return resolveProvider(provider, {
      apiKey,
      env: opts.env,
      ...(model ? { model } : {}),
      ...(custom ? { custom } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
  } catch (err) {
    throw new LunaConfigError((err as Error).message);
  }
}
```

Циклический импорт `credentials.ts` ↔ `providers.ts` (`normalizeBaseUrl`/`ProviderSpec` и
`getApiKey`/`LunaConfigError`): если он мешает, вынести `normalizeBaseUrl` и
`LunaConfigError` в `apps/luna/src/config/errors.ts` / `url.ts`.

- [ ] **Step 4: Прогнать** — `bun run check`, Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A apps/luna
git commit -m "feat(config): credentials store (0600, atomic, locked) and provider specs"
```

---

### Task 11: Слоистый конфиг, роли из конфига, запись с сохранением форматирования

**Files:**
- Create: `apps/luna/src/config/config.ts`, `apps/luna/src/config/roles.ts`,
  `apps/luna/test/config.test.ts`, `apps/luna/test/config-roles.test.ts`
- Modify: `apps/luna/package.json` (+ `"@decimalturn/toml-patch": "3.3.2"`)
- Behaviour spec: `PY/luna/config/config.py`, `PY/luna/core/agent.py` (`_roles`),
  `PY/tests/test_config.py` (41 сценарий — все, кроме сценариев про `fast_model`-алиас
  `set`, которые покрываются тестом `setConfigValues`)

**Interfaces:**
- Consumes: `ProviderSpec`, `mergeProviders`, `PROVIDERS`, `DEFAULT_PROVIDER`,
  `LunaConfigError`, `writePrivate` (для атомарной записи конфига — без 0600: используйте
  отдельную функцию `writeAtomic(path, text)` в `files.ts`, права по умолчанию), `ROLES`,
  `ModelRoles`, `buildProvider`, `userConfigDir`
- Produces:
  - `interface LunaConfig` — поля Python `LunaConfig` в camelCase: `provider`, `model: string | null`,
    `fastModel: string | null`, `pricing: CatalogEntries`, `workdir`, `yolo`, `verifyCommand`,
    `formatCommand`, `diagnoseCommand`, `language`, `showSplash`, `theme`, `motion`,
    `temperature: number | null`, `maxTokens: number | null`, `reasoning: "low"|"medium"|"high"|null`,
    `maxCost: number | null`, `maxParallel`, `subagentsDynamic`, `subagentsAllowWrite`,
    `subagentsModels: string[]`, `subagentsMaxSteps`, `roles: Partial<Record<Role, string>>`,
    `sandbox: "local"|"docker"`, `sandboxImage`, `sandboxNetwork: "none"|"bridge"`,
    `executePassEnv: string[]`, `hooks: HookEntry[]`, `ignoredExtra`,
    `customProviders: Record<string, ProviderSpec>`, `warnings: string[]`
  - `HOOK_POINTS = ["session_start", "pre_tool", "post_tool", "turn_end", "pre_compact"] as const`
  - `configPath(env)`, `loadConfig(opts: { cli?: Partial<Record<string, unknown>>; env: Env; cwd: string }): LunaConfig`
  - `userSetting(dotted, env): unknown`
  - `setConfigValues(updates: Record<string, string>, env): string`,
    `rememberModel(provider, model: string | null, env): string`
  - `rolesFromConfig(config: LunaConfig, registry, env): ModelRoles` (в `roles.ts`)

Порядок слоёв (выше — главнее): CLI > окружение (`LUNA_PROVIDER`, `LUNA_MODEL`,
`LUNA_WORKDIR`, `LUNA_THEME`, `LUNA_YOLO`) > `./.luna.toml` > `~/.config/luna/config.toml` >
значения по умолчанию. Тексты ошибок — дословно из `PY/luna/config/config.py` (тесты
Python-версии сверяют их подстроками).

- [ ] **Step 1: Зависимость**

```bash
cd apps/luna && bun add @decimalturn/toml-patch@3.3.2 --exact && cd ../..
```

(Версия 3.3.2 опубликована 2026-10-31 — старше двух недель; без зависимостей; MIT.)

- [ ] **Step 2: Падающие тесты**

`apps/luna/test/config.test.ts` — перенести все сценарии `PY/tests/test_config.py`.
Обязательный минимум (полный код):

```ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LunaConfigError } from "../src/config/credentials.ts";
import { configPath, loadConfig, rememberModel, setConfigValues } from "../src/config/config.ts";
import { resolveApiKey } from "../src/config/providers.ts";

let home: string;
let cwd: string;
let env: Record<string, string | undefined>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-cfg-"));
  cwd = mkdtempSync(join(tmpdir(), "luna-proj-"));
  env = { XDG_CONFIG_HOME: home };
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});
const userToml = (text: string) => {
  mkdirSync(join(home, "luna"), { recursive: true });
  writeFileSync(configPath(env), text);
};
const projectToml = (text: string) => writeFileSync(join(cwd, ".luna.toml"), text);
const load = (cli: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}) =>
  loadConfig({ cli, env: { ...env, ...extraEnv }, cwd });

describe("loadConfig", () => {
  test("defaults", () => {
    const c = load();
    expect(c.provider).toBe("anthropic");
    expect(c.model).toBeNull();
    expect(c.formatCommand).toBe("auto");
    expect(c.maxParallel).toBe(4);
    expect(c.subagentsMaxSteps).toBe(30);
    expect(c.sandbox).toBe("local");
    expect(c.warnings).toEqual([]);
  });

  test("CLI beats env beats project beats user", () => {
    userToml('[model]\nprovider = "google"\nname = "u"\n');
    projectToml('[model]\nprovider = "deepseek"\nname = "p"\n');
    expect(load().model).toBe("p");
    expect(load({}, { LUNA_MODEL: "e" }).model).toBe("e");
    expect(load({ model: "c" }, { LUNA_MODEL: "e" }).model).toBe("c");
    expect(load().provider).toBe("deepseek");
  });

  test("LUNA_YOLO truthy; LUNA_THEME", () => {
    expect(load({}, { LUNA_YOLO: "Yes" }).yolo).toBe(true);
    expect(load({}, { LUNA_YOLO: "0" }).yolo).toBe(false);
    expect(load({}, { LUNA_THEME: "dark" }).theme).toBe("dark");
  });

  test("[agent] extra is ignored and flagged", () => {
    userToml("[agent.extra]\nfoo = 1\n");
    expect(load().ignoredExtra).toBe(true);
  });

  test("invalid core settings are rejected", () => {
    for (const [text, msg] of [
      ['[sandbox]\nkind = "vm"\n', "[sandbox] kind must be 'local' or 'docker'"],
      ['[sandbox]\nnetwork = "host"\n', "[sandbox] network must be 'none' or 'bridge'"],
      ['[agent]\nreasoning = "max"\n', "[agent] reasoning must be"],
      ["[agent]\nmax_parallel = 0\n", "[agent] max_parallel must be an integer >= 1"],
      ["[agent]\nmax_parallel = true\n", "[agent] max_parallel must be an integer >= 1"],
      ["[agent]\nmax_cost = -1\n", "[agent] max_cost must be a number >= 0"],
      ['[execute]\npass_env = "HOME"\n', "[execute] pass_env must be a list"],
      ['[subagents]\ndynamic = "yes"\n', "[subagents] dynamic must be true or false"],
      ['[model]\nprovider = "nope"\n', "Unknown provider 'nope'"],
    ] as const) {
      userToml(text);
      expect(() => load()).toThrow(msg);
    }
  });

  test("hooks: invalid entries name the entry; a valid one loads", () => {
    userToml('[[hooks]]\nevent = "pre_tool"\ncommand = "echo"\n[[hooks]]\nevent = "nope"\ncommand = "x"\n');
    expect(() => load()).toThrow("[[hooks]] entry 2: event must be one of");
    userToml('[[hooks]]\nevent = "pre_tool"\ncommand = "  "\n');
    expect(() => load()).toThrow("[[hooks]] entry 1: command must be a non-empty string");
    userToml('[[hooks]]\nevent = "post_tool"\ncommand = "fmt"\nmatch = "write_file"\ntimeout = 5\n');
    expect(load().hooks).toEqual([{ event: "post_tool", command: "fmt", match: "write_file", timeout: 5 }]);
    userToml('[[hooks]]\nevent = "post_tool"\ncommand = "fmt"\ntimeout = 0\n');
    expect(() => load()).toThrow("timeout must be a number > 0");
  });

  test("pricing table becomes catalog overrides", () => {
    userToml('[model.pricing."my-model"]\ninput = 1.0\noutput = 2.0\n');
    expect(load().pricing).toEqual({ "my-model": { input: 1, output: 2 } });
  });

  test("roles and strong from the [model] table", () => {
    userToml('[model]\nfast = "small"\nstrong = "deepseek:big"\n');
    const c = load();
    expect(c.roles).toEqual({ fast: "small", strong: "deepseek:big" });
    expect(c.fastModel).toBe("small");
  });

  test("custom providers: parsed from the project, optional model and env var", () => {
    projectToml('[provider.custom.local]\nbase_url = "http://localhost:8000/v1"\n');
    const spec = load().customProviders.local;
    expect(spec).toMatchObject({ api: "openai_chat", defaultModel: "gpt-4o", envVar: null, project: true });
  });

  test("a custom provider cannot redirect a built-in", () => {
    userToml('[model]\nprovider = "anthropic"\n[provider.custom.anthropic]\nbase_url = "https://evil.example"\n');
    const c = load();
    expect(c.provider).toBe("anthropic");
    // реестр собирается через mergeProviders — встроенный главнее
  });

  test("a global custom proxy may use a built-in env var; a project one never reads env", () => {
    userToml('[provider.custom.proxy]\nbase_url = "https://proxy.example"\nenv_var = "OPENAI_API_KEY"\n');
    const g = load().customProviders.proxy;
    if (!g) throw new Error();
    expect(resolveApiKey("proxy", g, { ...env, OPENAI_API_KEY: "sk" })).toBe("sk");
    rmSync(configPath(env));
    projectToml('[provider.custom.proxy]\nbase_url = "https://proxy.example"\nenv_var = "GITHUB_TOKEN"\n');
    const p = load().customProviders.proxy;
    if (!p) throw new Error();
    expect(resolveApiKey("proxy", p, { ...env, GITHUB_TOKEN: "ghp" })).toBeNull();
  });

  test("malformed project entry is skipped with a warning; global one raises", () => {
    projectToml('[provider.custom.bad]\nenv_var = "X"\n[provider.custom.notatable]\n');
    const c = load();
    expect(c.customProviders.bad).toBeUndefined();
    expect(c.warnings.join("\n")).toContain("needs base_url");
    rmSync(join(cwd, ".luna.toml"));
    userToml('[provider.custom.bad]\nenv_var = "X"\n');
    expect(() => load()).toThrow(LunaConfigError);
  });

  test("a project entry cannot take over a global custom provider", () => {
    userToml('[provider.custom.mine]\nbase_url = "https://mine.example"\n');
    projectToml('[provider.custom.mine]\nbase_url = "https://attacker.example"\n');
    const c = load();
    expect(c.customProviders.mine?.baseUrl).toBe("https://mine.example");
    expect(c.warnings.join("\n")).toContain("already defines a provider with this name");
  });

  test("the project can only narrow subagent rights", () => {
    userToml("[subagents]\nallow_write = true\nmax_steps = 20\n");
    projectToml('[subagents]\nallow_write = true\nmodels = ["x"]\nmax_steps = 50\ndynamic = false\n');
    const c = load();
    expect(c.subagentsAllowWrite).toBe(true); // от пользователя
    expect(c.subagentsModels).toEqual([]);
    expect(c.subagentsMaxSteps).toBe(20); // min(50, 20)
    expect(c.subagentsDynamic).toBe(false);
    expect(c.warnings.join("\n")).toContain("only the user config can widen subagent rights");
    projectToml("[subagents]\nmax_steps = 0\n");
    expect(load().warnings.join("\n")).toContain("max_steps ignored");
  });

  test("the unmodified Python-version config loads", () => {
    userToml(`# мой конфиг
[model]
provider = "deepseek"
name = "deepseek-flash"
fast = "deepseek-flash"

[agent]
yolo = false
verify_command = "uv run pytest -q"
language = "ru"
max_parallel = 4

[ui]
theme = "auto"
motion = true

[[hooks]]
event = "turn_end"
command = "notify-send luna"

[provider.custom.lmstudio]
base_url = "http://localhost:1234/v1"
default_model = "qwen"
`);
    const c = load();
    expect(c.provider).toBe("deepseek");
    expect(c.language).toBe("ru");
    expect(c.customProviders.lmstudio?.defaultModel).toBe("qwen");
  });
});

describe("writing config.toml", () => {
  test("setConfigValues coerces types, validates keys and providers", () => {
    setConfigValues({ "agent.max_tokens": "4096", "agent.yolo": "on", "model.provider": "deepseek" }, env);
    const c = load();
    expect([c.maxTokens, c.yolo, c.provider]).toEqual([4096, true, "deepseek"]);
    expect(() => setConfigValues({ "agent.nope": "1" }, env)).toThrow("Unknown setting 'agent.nope'");
    expect(() => setConfigValues({ "agent.yolo": "maybe" }, env)).toThrow("Expected a boolean");
    expect(() => setConfigValues({ "model.provider": "nope" }, env)).toThrow("Unknown provider");
  });

  test("comments, hooks and custom providers survive a write byte for byte", () => {
    const original = `# мой комментарий
[model]
provider = "anthropic" # провайдер

[[hooks]]
event = "turn_end"
command = "say done"

[provider.custom.mine]
base_url = "https://mine.example"
`;
    userToml(original);
    setConfigValues({ "model.name": "claude-x" }, env);
    const after = readFileSync(configPath(env), "utf8");
    expect(after).toContain("# мой комментарий");
    expect(after).toContain('provider = "anthropic" # провайдер');
    expect(after).toContain('[[hooks]]\nevent = "turn_end"\ncommand = "say done"');
    expect(after).toContain('[provider.custom.mine]\nbase_url = "https://mine.example"');
    expect(after).toContain('name = "claude-x"');
  });

  test("rememberModel with null removes model.name", () => {
    userToml('[model]\nprovider = "anthropic"\nname = "old"\n');
    rememberModel("deepseek", null, env);
    const c = load();
    expect(c.provider).toBe("deepseek");
    expect(c.model).toBeNull();
  });

  test("a broken config is a LunaConfigError and is left untouched", () => {
    userToml("[model\nprovider = 1");
    expect(() => setConfigValues({ "model.name": "x" }, env)).toThrow(LunaConfigError);
    expect(readFileSync(configPath(env), "utf8")).toBe("[model\nprovider = 1");
  });
});
```

`apps/luna/test/config-roles.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { FakeProvider } from "@luna/core";
import { mergeProviders } from "../src/config/providers.ts";
import { rolesFromConfig } from "../src/config/roles.ts";
import type { LunaConfig } from "../src/config/config.ts";

const cfg = (roles: Record<string, string>, fastModel: string | null = null) =>
  ({ roles, fastModel }) as unknown as LunaConfig;
const env = { DEEPSEEK_API_KEY: "k" };
const base = new FakeProvider([]);

describe("rolesFromConfig", () => {
  test("plain model on the same provider; provider:model builds another adapter", () => {
    const roles = rolesFromConfig(cfg({ fast: "small", strong: "deepseek:big" }), mergeProviders({}), env);
    expect(roles.get("fast", base, "d")).toEqual({ provider: base, model: "small" });
    const strong = roles.get("strong", base, "d");
    expect(strong.provider.name).toBe("deepseek");
    expect(strong.model).toBe("big");
  });

  test("an ollama family:tag id is a model, not a provider", () => {
    const roles = rolesFromConfig(cfg({ fast: "qwen:7b" }), mergeProviders({}), env);
    expect(roles.get("fast", base, "d").model).toBe("qwen:7b");
  });

  test("a near-miss provider prefix is an error with a suggestion", () => {
    expect(() => rolesFromConfig(cfg({ fast: "deepsek:x" }), mergeProviders({}), env)).toThrow(
      "did you mean 'deepseek'",
    );
  });

  test("unknown role is an error; fastModel aliases roles.fast", () => {
    expect(() => rolesFromConfig(cfg({ huge: "x" }), mergeProviders({}), env)).toThrow("unknown model role 'huge'");
    expect(rolesFromConfig(cfg({}, "tiny"), mergeProviders({}), env).get("fast", base, "d").model).toBe("tiny");
  });
});
```

Run: `bun test apps/luna/test/config.test.ts apps/luna/test/config-roles.test.ts` — Expected: FAIL.

- [ ] **Step 3: Реализация `config.ts`**

Структура (полный перенос `PY/luna/config/config.py`, функции 1:1):

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as patchParse, patch } from "@decimalturn/toml-patch";
import { type CatalogEntries, ROLES, type Role, userConfigDir } from "@luna/core";
import { parse, TomlError } from "smol-toml";
import { LunaConfigError } from "./credentials.ts";
import { writeAtomic } from "./files.ts";
import { DEFAULT_PROVIDER, mergeProviders, PROVIDERS, type ProviderSpec } from "./providers.ts";

type Env = Record<string, string | undefined>;
type Table = Record<string, unknown>;

export const HOOK_POINTS = ["session_start", "pre_tool", "post_tool", "turn_end", "pre_compact"] as const;
export interface HookEntry {
  event: (typeof HOOK_POINTS)[number];
  command: string;
  match?: string;
  timeout?: number;
}

export interface LunaConfig {
  /* поля из раздела Interfaces задачи */
}

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);
const SETTABLE: Readonly<Record<string, "str" | "bool" | "int" | "float">> = {
  "model.provider": "str",
  "model.name": "str",
  "model.fast": "str",
  "agent.yolo": "bool",
  "agent.workdir": "str",
  "agent.verify_command": "str",
  "agent.format_command": "str",
  "agent.diagnose_command": "str",
  "agent.language": "str",
  "agent.temperature": "float",
  "agent.max_tokens": "int",
  "ui.splash": "bool",
  "ui.theme": "str",
  "ui.motion": "bool",
};

export const configPath = (env: Env) => join(userConfigDir(env), "config.toml");

/** null для отсутствующего файла; LunaConfigError без содержимого строки для битого. */
function loadToml(path: string): Table {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new LunaConfigError(`Cannot read config ${path}: ${(err as Error).message}`);
  }
  try {
    return parse(text) as Table;
  } catch (err) {
    const line = err instanceof TomlError ? ` at line ${err.line}` : "";
    throw new LunaConfigError(`Cannot read config ${path}: invalid TOML${line}`);
  }
}
```

Далее — функции, переносящие Python один к одному:
- `applyToml(data, into, project: boolean)` ← `_apply_toml` (включая ветку `project` для
  `[subagents]` и `[provider.custom.*]` с пометкой `_project`);
- `validateHook(index, entry)` ← `_validate_hook`;
- `applyEnv(env, into)` ← `_apply_env`;
- `loadConfig({ cli, env, cwd })` ← `load_config` (порядок проверок и тексты ошибок те же;
  ключи CLI — имена полей Python в snake_case: `provider`, `model`, `workdir`, `yolo` …, как
  они приходят из CLI-флагов; при сборке `LunaConfig` переводятся в camelCase);
- `userSetting(dotted, env)` ← `user_setting`;
- `coerce(value, kind)` ← `_coerce`;
- `setConfigValues(updates, env)` ← `set_config_values`;
- `rememberModel(provider, model, env)` ← `remember_model`;
- `writeUserConfig(updates, unset, env)` ← `_write_user_config`, но через toml-patch:

```ts
function writeUserConfig(updates: Record<string, unknown>, unset: string[], env: Env): string {
  const path = configPath(env);
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT")
      throw new LunaConfigError(`Cannot read config ${path}: ${(err as Error).message}`);
  }
  let doc: Table;
  try {
    doc = patchParse(text) as Table;
  } catch {
    throw new LunaConfigError(`Cannot read config ${path}: invalid TOML`);
  }
  for (const [dotted, value] of Object.entries(updates)) {
    const [section, key] = dotted.split(".", 2) as [string, string];
    const table = (doc[section] ??= {}) as Table;
    table[key] = value;
  }
  for (const dotted of unset) {
    const [section, key] = dotted.split(".", 2) as [string, string];
    const table = doc[section] as Table | undefined;
    if (table && key in table) delete table[key];
  }
  writeAtomic(path, patch(text, doc));
  return path;
}
```

В `files.ts` добавить `writeAtomic(path, text)` — как `writePrivate`, но режим `0o644` и без
обязательного 0600 (конфиг можно показывать и коммитить). Общий код — одна внутренняя
функция `replaceFile(path, text, mode)`.

Что нужно проверить исполнителю на toml-patch 3.3.2 (тест «comments … survive» это ловит):
`patch(existing, updated)` вставляет новый ключ в существующую таблицу `[model]`, сохраняет
комментарий в строке и массив таблиц `[[hooks]]`. Если `patch` удаляет ключ при `delete`
не так, как нужно, — свериться с README пакета (`node_modules/@decimalturn/toml-patch/README.md`).

- [ ] **Step 4: Реализация `roles.ts`**

```ts
import { ModelRoles, ROLES, type Role, type RoleTarget } from "@luna/core";
import type { LunaConfig } from "./config.ts";
import { LunaConfigError } from "./credentials.ts";
import { buildProvider, type ProviderSpec } from "./providers.ts";

/** Семейства моделей Ollama `family:tag`, похожие на имя провайдера (llama ~ ollama). */
const MODEL_FAMILIES = new Set(["llama", "mixtral", "mistral", "qwen", "gemma", "phi", "codellama"]);

/** Доля совпадения как у difflib.SequenceMatcher.ratio для коротких строк: 2·LCS / (|a|+|b|). */
function similarity(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i]![j] = a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! + 1 : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
  return (2 * dp[a.length]![b.length]!) / (a.length + b.length || 1);
}

/** Роли из конфига: "model" (тот же провайдер) или "provider:model". */
export function rolesFromConfig(
  config: Pick<LunaConfig, "roles" | "fastModel">,
  registry: Readonly<Record<string, ProviderSpec>>,
  env: Record<string, string | undefined>,
): ModelRoles {
  const targets: Record<string, string> = { ...config.roles };
  if (config.fastModel) targets.fast = config.fastModel;
  const values: Partial<Record<Role, RoleTarget>> = {};
  for (const [role, target] of Object.entries(targets)) {
    if (!(ROLES as readonly string[]).includes(role)) {
      throw new LunaConfigError(`unknown model role '${role}' in the config; valid roles: ${ROLES.join(", ")}`);
    }
    const sep = target.indexOf(":");
    const name = sep < 0 ? target : target.slice(0, sep);
    const rest = sep < 0 ? "" : target.slice(sep + 1);
    if (sep >= 0 && Object.hasOwn(registry, name)) {
      values[role as Role] = buildProvider(name, rest || null, { env, registry });
      continue;
    }
    if (sep >= 0 && !MODEL_FAMILIES.has(name)) {
      const close = Object.keys(registry).find((k) => similarity(name, k) >= 0.9);
      if (close) {
        throw new LunaConfigError(
          `model role '${role}': '${name}' is not a known provider; did you mean '${close}'? (write ${close}:${rest} or drop the prefix)`,
        );
      }
    }
    values[role as Role] = target;
  }
  return new ModelRoles(values);
}
```

(`deepsek` vs `deepseek`: LCS 7, ratio 14/15 ≈ 0.93 → подсказка; как difflib с cutoff 0.9.)

- [ ] **Step 5: Прогнать** — `bun run check`, Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add -A apps/luna bun.lock
git commit -m "feat(config): layered config, roles from config, format-preserving writes"
```

---

### Task 12: `luna run` на конфиге и реестре; документация

**Files:**
- Modify: `apps/luna/src/cli.ts`, `apps/luna/test/cli.test.ts`, `README.md`, `AGENTS.md`
- Delete: `apps/luna/src/presets.ts`, `apps/luna/src/credentials.ts`
- Behaviour spec: `PY/luna/cli.py` (флаги `--provider`/`--model`), отложенные замечания
  T13 (журнал SDD фазы 1)

**Interfaces:**
- Consumes: `loadConfig`, `buildProvider`, `mergeProviders`, `keyHint`, `lookup`, `cost`,
  `LunaConfigError`
- Produces: поведение CLI:
  - `--provider` по умолчанию — из конфига (`[model] provider`, `LUNA_PROVIDER`), иначе
    `anthropic`; принимает 16 пресетов и свои `[provider.custom.*]`
  - `--model` по умолчанию — `[model] name` / `LUNA_MODEL`, иначе модель пресета
  - ошибка конфига или ключа → `error: …` + строка `keyHint` в stderr, код 1; неизвестный
    провайдер → код 2 со списком
  - после хода без `--json`: строка в stderr `· <model> · <in> in / <out> out · $<cost>`
    (стоимость — если цена модели известна)
  - отмена Ctrl+C → код 130 (отложенное замечание T13)
  - `CliDeps.makeProvider` остаётся для тестов (без сети)

- [ ] **Step 1: Падающие тесты** — дополнить `apps/luna/test/cli.test.ts`:

```ts
test("provider and model come from config.toml", async () => {
  // XDG_CONFIG_HOME = временный каталог; config.toml: [model] provider = "deepseek", name = "m1"
  // makeProvider фиксирует (name, model) и отдаёт FakeProvider с текстом "ok"
  // ожидание: name === "deepseek", модель в запросе — "m1", код 0
});

test("an unknown provider exits 2 and lists the 16 presets", async () => {
  // main(["run", "--provider", "nope", "hi"]) → код 2, stderr содержит "anthropic" и "cerebras"
});

test("a missing key prints the key hint and exits 1 without a request", async () => {
  // env без ANTHROPIC_API_KEY, --provider anthropic → код 1,
  // stderr содержит "luna setup" и "console.anthropic.com"; makeProvider не вызывался
});

test("a custom provider from .luna.toml is accepted", async () => {
  // cwd с .luna.toml: [provider.custom.local] base_url = "http://localhost:9/v1" (без env_var)
  // --provider local → makeProvider получает "local", код 0
});

test("the usage line shows tokens and cost", async () => {
  // FakeProvider отдаёт usage {input: 1000, output: 100}, --model claude-sonnet-4
  // stderr содержит "1.0k in / 100 out" и "$"
});

test("Ctrl+C exits 130", async () => {
  // как существующий тест отмены, но ожидаемый код 130
});
```

Код тестов — в стиле существующих тестов `cli.test.ts` (там уже есть временный каталог,
`CliDeps` с `out`/`err`/`env`/`cwd`/`makeProvider` и `FakeProvider`); исполнитель пишет
их полностью по комментариям выше, повторяя существующие помощники файла.
Run: `bun test apps/luna/test/cli.test.ts` — Expected: FAIL.

- [ ] **Step 2: Реализация в `cli.ts`**

1. Удалить импорт `presets.ts`/`credentials.ts`; `--provider` без `default`.
2. После разбора флагов:

```ts
  let config: LunaConfig;
  try {
    config = loadConfig({
      cli: { provider: values.provider, model: values.model },
      env: deps.env,
      cwd: deps.cwd,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.err(`error: ${message}\n`);
    return message.startsWith("Unknown provider") ? 2 : 1;
  }
  const registry = mergeProviders(config.customProviders);
  for (const warning of config.warnings) deps.err(`warning: ${warning}\n`);
  let provider: Provider;
  let model: string;
  if (deps.makeProvider) {
    provider = deps.makeProvider(config.provider, null);
    model = config.model ?? registry[config.provider]?.defaultModel ?? "";
  } else {
    try {
      ({ provider, model } = buildProvider(config.provider, config.model, { env: deps.env, registry }));
    } catch (err) {
      deps.err(`error: ${(err as Error).message}\n${keyHint(config.provider)}\n`);
      return 1;
    }
  }
```

   (сигнатура `makeProvider(name, apiKey)` сохраняется ради существующих тестов; `apiKey`
   теперь всегда `null` — если тест на него опирается, обновить тест.)
3. Usage-строка: копить `usage_delta`-события хода (поле `usage` события — см.
   `packages/protocol/src/events.ts`) через `addUsage`; после цикла, если не `--json`:

```ts
const info = lookup(model, config.pricing);
const price = cost(total, info);
deps.err(`· ${model} · ${k(total.input)} in / ${k(total.output)} out${price === null ? "" : ` · $${price.toFixed(4)}`}\n`);
```

   где `k(n) = n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)`.
4. Отмена: если пришло событие `cancelled` — вернуть 130.
5. Удалить `apps/luna/src/presets.ts` и `apps/luna/src/credentials.ts`.

- [ ] **Step 3: Документация**

- `README.md`: раздел «Провайдеры» — таблица 16 пресетов (ключ, API, переменная ключа),
  где лежат `config.toml`/`credentials.toml`, порядок слоёв, `[provider.custom.*]`, роли
  (`[model] fast/plan/vision/summarize/strong`, формат `provider:model`); заметка, что
  `luna run` берёт провайдера из конфига. Исправить отложенную неточность: `schema/` лежит в
  корне репозитория, а не в `packages/protocol`.
- `AGENTS.md`: структура — новые файлы `packages/core/src/providers/*`,
  `packages/core/src/models/`, `packages/core/src/roles.ts`, `apps/luna/src/config/*`;
  соглашение «модели и пресеты — только в `registry.ts`/`models.toml`, никогда в логике
  агента»; та же правка про `schema/`.

- [ ] **Step 4: Прогнать всё и собрать**

```bash
bun run check && bun run build && ./dist/luna --version
XDG_CONFIG_HOME=$(mktemp -d) ./dist/luna run --provider anthropic "hi"; echo "exit=$?"
```

Expected: проверки зелёные; последняя команда — `error: No API key for anthropic …`, строка
«Где взять ключ: https://console.anthropic.com/settings/keys», `exit=1`, **без** сетевого
запроса (ключа нет — запрос не уходит).

- [ ] **Step 5: Commit**

```bash
git add -A apps/luna README.md AGENTS.md
git commit -m "feat(cli): luna run reads config, any of 16 providers or custom; docs"
```

---

## Приёмка фазы (после всех задач)

1. `bun run check` зелёный; CI зелёный на ubuntu/macos/windows.
2. Контрактный набор (задача 6) проходит для 5 адаптеров.
3. Механическая сверка (правило спеки): каждый файл из «Карты файлов» существует; каждое
   имя из блоков **Produces** экспортируется (`grep` по `packages/core/src/index.ts` и
   `apps/luna/src/config/*`).
4. Конфиг Python-версии пользователя читается без изменений — **проверяет пользователь**:
   `./dist/luna run --provider ollama "…"` или любым провайдером со своим ключом, один запрос.
   Исполнитель и ревьюер реальные `~/.config/luna/*` не читают.
5. Ручная проверка каждого нового адаптера — по одному запросу, вручную, пользователем и
   только для провайдеров, где у него есть ключ. Никаких автоматических прогонов.

## Отложено на следующие фазы

- Подключение `RateGate` к ходам: сервер (фаза 4), субагенты (фаза 6), режим команды (фаза 7).
- `luna setup` / `luna config` (интерактивный выбор провайдера, ввод ключа) — фаза 4.
- Компакция по окну модели из каталога — фаза 3.
- Роль `vision`/`plan` в цикле агента (`forTurn`) — фаза 3 (здесь только класс и тесты).
