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
import {
  DEFAULT_RETRY,
  defaultSleep,
  malformed,
  type RetryPolicy,
  truncated,
  withRetries,
} from "./retry.ts";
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
const part = (p: ResultPart): Json =>
  p.type === "text" ? { type: "text", text: p.text } : image(p);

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
      let event: Json;
      try {
        event = obj(JSON.parse(data));
      } catch {
        throw malformed(`not JSON: ${data.slice(0, 80)}`);
      }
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
