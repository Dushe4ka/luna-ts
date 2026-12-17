import {
  type ImageBlock,
  type Message,
  messageText,
  resultText,
  toolCalls,
  type Usage,
} from "@luna/protocol";
import { ProviderError } from "../errors.ts";
import { guardStream } from "./guard.ts";
import { arr, type Json, num, obj, str } from "./json.ts";
import {
  DEFAULT_RETRY,
  defaultSleep,
  isContextOverflow,
  malformed,
  type RetryPolicy,
  truncated,
  withRetries,
} from "./retry.ts";
import { type FetchLike, postSse } from "./sse.ts";
import type { AdapterOptions, ModelEvent, ModelRequest, Provider, StopReason } from "./types.ts";

const FINISH: Readonly<Record<string, StopReason>> = {
  stop: "end",
  tool_calls: "tool_use",
  function_call: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
};

export interface OpenAIChatOptions extends AdapterOptions {
  headers?: Record<string, string>;
  /** Вернуть прошлый reasoning как `reasoning_content` (нужно DeepSeek в цикле инструментов). */
  sendReasoning?: boolean;
  /** Отправлять `reasoning_effort` моделям с reasoning. */
  reasoningParam?: boolean;
  maxTokensField?: string;
}

const imagePart = (image: ImageBlock) => ({
  type: "image_url",
  image_url: { url: `data:${image.media_type};base64,${image.data}` },
});

export function parseOpenAIUsage(raw: Json): Usage {
  const prompt = obj(raw.prompt_tokens_details);
  const completion = obj(raw.completion_tokens_details);
  return {
    input: num(raw.prompt_tokens),
    output: num(raw.completion_tokens),
    cache_read: num(prompt.cached_tokens) || num(raw.prompt_cache_hit_tokens),
    cache_write: 0,
    reasoning: num(completion.reasoning_tokens),
  };
}

/** POST {baseUrl}/chat/completions — OpenAI и все OpenAI-совместимые API. */
export class OpenAIChat implements Provider {
  readonly name: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;

  constructor(private readonly opts: OpenAIChatOptions) {
    this.name = opts.name ?? "openai_chat";
    this.baseUrl = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  buildPayload(request: ModelRequest): Json {
    const messages: Json[] = request.system ? [{ role: "system", content: request.system }] : [];
    for (const message of request.messages) messages.push(...this.convert(message));
    const body: Json = {
      model: request.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.tools.length) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (request.maxTokens) body[this.opts.maxTokensField ?? "max_tokens"] = request.maxTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.reasoning && this.opts.reasoningParam) body.reasoning_effort = request.reasoning;
    return body;
  }

  private convert(message: Message): Json[] {
    if (message.role === "user") {
      const images = message.content.filter((b): b is ImageBlock => b.type === "image");
      const text = messageText(message);
      if (images.length === 0) return [{ role: "user", content: text }];
      return [
        {
          role: "user",
          content: [...(text ? [{ type: "text", text }] : []), ...images.map(imagePart)],
        },
      ];
    }
    if (message.role === "assistant") {
      const out: Json = { role: "assistant", content: messageText(message) || null };
      const reasoning = message.content
        .filter((b) => b.type === "thinking" && b.provider === this.name)
        .map((b) => (b.type === "thinking" ? b.text : ""))
        .join("");
      if (this.opts.sendReasoning && reasoning) out.reasoning_content = reasoning;
      const calls = toolCalls(message);
      if (calls.length) {
        out.tool_calls = calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        }));
      }
      if (out.content === null && !out.tool_calls) out.content = "";
      return [out];
    }
    const converted: Json[] = [];
    const images: ImageBlock[] = [];
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      converted.push({
        role: "tool",
        tool_call_id: block.call_id,
        content: resultText(block) || "(no output)",
      });
      images.push(...block.content.filter((p): p is ImageBlock => p.type === "image"));
    }
    if (images.length) {
      converted.push({
        role: "user",
        content: [
          { type: "text", text: "Images returned by the tools above:" },
          ...images.map(imagePart),
        ],
      });
    }
    return converted;
  }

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

  private async *once(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const headers: Record<string, string> = { ...(this.opts.headers ?? {}) };
    if (this.opts.apiKey) headers.Authorization = `Bearer ${this.opts.apiKey}`;
    const started = new Set<number>();
    let stop: StopReason = "end";
    let finished = false;
    for await (const { data } of postSse(this.fetchFn, `${this.baseUrl}/chat/completions`, {
      headers,
      body: this.buildPayload(request),
      signal: request.signal,
    })) {
      if (data.trim() === "[DONE]") {
        finished = true;
        break;
      }
      let chunk: Json;
      try {
        chunk = JSON.parse(data) as Json;
      } catch {
        throw malformed(`not JSON: ${data.slice(0, 80)}`);
      }
      if (chunk.error) {
        const err = chunk.error;
        const message = typeof err === "string" ? err : str(obj(err).message, "unknown error");
        throw new ProviderError(
          `stream error: ${message}`,
          isContextOverflow(message) ? "context_length" : "server",
        );
      }
      if (chunk.usage) yield { type: "usage", usage: parseOpenAIUsage(obj(chunk.usage)) };
      for (const raw of arr(chunk.choices)) {
        const choice = obj(raw);
        const delta = obj(choice.delta);
        const reasoning = str(delta.reasoning_content ?? delta.reasoning);
        if (reasoning) yield { type: "thinking_delta", text: reasoning };
        const content = str(delta.content);
        if (content) yield { type: "text_delta", text: content };
        for (const rawCall of arr(delta.tool_calls)) {
          const call = obj(rawCall);
          const index = num(call.index);
          const fn = obj(call.function);
          if (!started.has(index)) {
            started.add(index);
            yield {
              type: "tool_call_start",
              index,
              id: str(call.id) || `call_${index}`,
              name: str(fn.name),
            };
          }
          const args = str(fn.arguments);
          if (args) yield { type: "tool_call_delta", index, argsJson: args };
        }
        if (typeof choice.finish_reason === "string") {
          finished = true;
          stop = FINISH[choice.finish_reason] ?? "end";
        }
      }
    }
    if (!finished) throw truncated();
    yield { type: "stop", reason: stop };
  }
}
