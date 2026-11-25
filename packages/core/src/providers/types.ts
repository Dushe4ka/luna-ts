import type { Message, Usage } from "@luna/protocol";
import type { ToolSpec } from "../tools/base.ts";
import type { RetryPolicy, Sleep } from "./retry.ts";
import type { FetchLike } from "./sse.ts";

export type StopReason = "end" | "tool_use" | "max_tokens" | "refusal";

/** Что адаптер провайдера отдаёт из потока модели. */
export type ModelEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string; signature?: string | undefined }
  | {
      type: "tool_call_start";
      index: number;
      id: string;
      name: string;
      extra?: Record<string, unknown> | undefined;
    }
  | { type: "tool_call_delta"; index: number; argsJson: string }
  | { type: "usage"; usage: Usage }
  | { type: "stop"; reason: StopReason };

export interface ModelRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  reasoning?: "low" | "medium" | "high" | undefined;
  cache: boolean;
  /** Отмена хода обрывает HTTP-запрос. */
  signal: AbortSignal;
}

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
