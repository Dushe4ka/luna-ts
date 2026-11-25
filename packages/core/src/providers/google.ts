import { type Message, resultText, type Usage } from "@luna/protocol";
import { guardStream } from "./guard.ts";
import { arr, type Json, num, obj, str } from "./json.ts";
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
    this.baseUrl = (opts.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(
      /\/+$/,
      "",
    );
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
        else if (b.type === "image")
          parts.push({ inlineData: { mimeType: b.media_type, data: b.data } });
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
      parts.push({
        functionResponse: { name: r.name, response: { result: resultText(r) || "(no output)" } },
      });
      for (const p of r.content)
        if (p.type === "image")
          parts.push({ inlineData: { mimeType: p.media_type, data: p.data } });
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
      let chunk: Json;
      try {
        chunk = obj(JSON.parse(data));
      } catch {
        throw malformed(`not JSON: ${data.slice(0, 80)}`);
      }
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
      // Запрос заблокирован фильтром: кандидатов нет, ответ завершён отказом, а не обрывом.
      const blockReason = obj(chunk.promptFeedback).blockReason;
      if (typeof blockReason === "string" && blockReason) {
        finished = true;
        stop = "refusal";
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
