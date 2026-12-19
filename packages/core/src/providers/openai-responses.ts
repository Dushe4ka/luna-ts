import type { ImageBlock, Message, Usage } from "@luna/protocol";
import { resultText } from "@luna/protocol";
import { ProviderError } from "../errors.ts";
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
        // Responses иначе может сделать необязательные поля обязательными.
        strict: false,
        parameters: t.parameters,
      }));
    }
    if (request.reasoning) body.reasoning = { effort: request.reasoning, summary: "auto" };
    if (request.maxTokens) body.max_output_tokens = request.maxTokens;
    if (request.temperature !== undefined && !request.reasoning)
      body.temperature = request.temperature;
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
          out.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: b.text }],
          });
        } else if (b.type === "tool_call") {
          out.push({
            type: "function_call",
            call_id: b.id,
            name: b.name,
            arguments: JSON.stringify(b.args),
          });
        }
      }
      return out;
    }
    const out: Json[] = [];
    const images: Json[] = [];
    for (const r of message.content) {
      if (r.type !== "tool_result") continue;
      out.push({
        type: "function_call_output",
        call_id: r.call_id,
        output: resultText(r) || "(no output)",
      });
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
      let event: Json;
      try {
        event = obj(JSON.parse(data));
      } catch {
        throw malformed(`not JSON: ${data.slice(0, 80)}`);
      }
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
        yield {
          type: "tool_call_delta",
          index: num(event.output_index),
          argsJson: str(event.delta),
        };
      } else if (kind === "response.output_item.done") {
        const item = obj(event.item);
        if (item.type === "reasoning" && typeof item.encrypted_content === "string") {
          const signature = JSON.stringify({
            id: str(item.id),
            encrypted_content: item.encrypted_content,
          });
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
        throw new ProviderError(
          `response failed: ${str(err.message, JSON.stringify(err))}`,
          "server",
        );
      } else if (kind === "error") {
        throw new ProviderError(`stream error: ${str(event.message, data)}`, "server");
      }
    }
    if (!finished) throw truncated();
    if (stop === "end" && sawCall) stop = "tool_use";
    yield { type: "stop", reason: stop };
  }
}
