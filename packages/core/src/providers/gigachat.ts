import { messageText, resultText, type ToolCallBlock, toolCalls } from "@luna/protocol";
import { ProviderError } from "../errors.ts";
import { guardStream } from "./guard.ts";
import { arr, type Json, num, obj, str } from "./json.ts";
import {
  DEFAULT_RETRY,
  defaultSleep,
  errorFromResponse,
  malformed,
  type RetryPolicy,
  type Sleep,
  truncated,
  withRetries,
} from "./retry.ts";
import { type FetchLike, postSse, rejectRedirect } from "./sse.ts";
import type { ModelEvent, ModelRequest, Provider, StopReason } from "./types.ts";

const FINISH: Readonly<Record<string, StopReason>> = {
  stop: "end",
  function_call: "tool_use",
  length: "max_tokens",
  blacklist: "refusal",
};
const REFRESH_MARGIN_S = 60;
export const GIGACHAT_AUTH_URL = "https://ngw.devices.sberbank.ru:9443/api/v2/oauth";
const nativeFetch: FetchLike = (url, init) => fetch(url, init);
const randomId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/** fetch, доверяющий указанному CA (корневой сертификат Минцифры для GigaChat). */
export function caFetch(caPem: string): FetchLike {
  return (url, init) => fetch(url, { ...init, tls: { ca: caPem } });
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
      response = await this.opts.fetch(this.opts.authUrl ?? GIGACHAT_AUTH_URL, {
        method: "POST",
        redirect: "manual",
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
      if (signal?.aborted || err instanceof ProviderError) throw err;
      throw new ProviderError(`GigaChat OAuth network error: ${(err as Error).message}`, "network");
    }
    await rejectRedirect(response);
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
    this.baseUrl = (opts.baseUrl ?? "https://gigachat.devices.sberbank.ru/api/v1").replace(
      /\/+$/,
      "",
    );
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
      let chunk: Json;
      try {
        chunk = obj(JSON.parse(data));
      } catch {
        throw malformed(`not JSON: ${data.slice(0, 80)}`);
      }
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
