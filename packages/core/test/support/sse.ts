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
export function sseResponse(chunks: Array<unknown>, opts: { done?: boolean } = {}): () => Response {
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
