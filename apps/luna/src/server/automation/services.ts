import { directFetch, parseRetryAfter } from "@luna/core";
import { AutomationValue } from "@luna/protocol";
import { sensitiveEventText } from "../events/sensitive.ts";
import { MAX_PAGE_BYTES } from "../events/web-http.ts";
import { type ResourceContext, type ResourceRef, resolveResource } from "./connections.ts";

interface Step {
  kind: "request" | "web" | "rss" | "email" | "calendar";
  ref: ResourceRef;
  input?: AutomationValue;
}
interface RunContext extends ResourceContext {
  signal: AbortSignal;
  transport?: (url: string, init: RequestInit) => Promise<Response>;
  method?: (step: Step, signal: AbortSignal) => Promise<AutomationValue>;
}
// Only known transport failures are safe to retry. Never forward response or exception text.
function readError(error: unknown) {
  if (error instanceof Error && error.name === "TimeoutError") return "transient";
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : error instanceof Error
        ? error.message
        : undefined;
  if (typeof code !== "string") return;
  if (["ENETDOWN", "ENETUNREACH", "EHOSTUNREACH", "network"].includes(code)) return "offline";
  if (
    [
      "timeout",
      "ETIMEDOUT",
      "ECONNRESET",
      "EAGAIN",
      "ECONNREFUSED",
      "EPIPE",
      "EAI_AGAIN",
      "ConnectionClosed",
    ].includes(code)
  )
    return "transient";
}

async function readBody(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const text = new TextDecoder("utf-8", { fatal: true });
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  let size = 0,
    content = "";
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_PAGE_BYTES) throw Error("limit");
      content += text.decode(value, { stream: true });
    }
    signal.throwIfAborted();
    return content + text.decode();
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}
/** A redirect must match the original reviewed route. Calendar and mail use a bound local adapter. */
export async function invokeService(step: Step, ctx: RunContext) {
  const denied = { status: "denied" } as const;
  const unavailable = { status: "unavailable" } as const;
  const { ref } = step;
  const resource = resolveResource(ref, ctx);
  if (!resource) return denied;
  const current = () => {
    const next = resolveResource(ref, ctx);
    return next && next.url === resource.url && next.network === resource.network;
  };
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(20_000)]);
  try {
    signal.throwIfAborted();
    if (step.kind === "calendar" || step.kind === "email") {
      if (!ctx.method) return unavailable;
      const value = await ctx.method(step, signal);
      return current() ? ({ status: "succeeded", value } as const) : denied;
    }
    // Public pages require the existing DNS-checked D9.3 adapter.
    if (resource.network === "public" && !ctx.transport) return unavailable;
    const response = await directFetch(ctx.transport ?? fetch, resource.url, {
      method: "GET",
      credentials: "omit",
      signal,
    });
    const deniedRoute = !current() || response.redirected;
    if (signal.aborted || deniedRoute || response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      const { status } = response;
      if (deniedRoute || (status >= 300 && status < 400)) return denied;
      signal.throwIfAborted();
      if ([408, 429, 500, 502, 503, 504].includes(status))
        return {
          status: "read_error",
          code: "transient",
          retryAfter: parseRetryAfter(response.headers.get("retry-after")),
        } as const;
      return unavailable;
    }
    const body = await readBody(response, signal);
    if (signal.aborted || !current() || sensitiveEventText(body)) return denied;
    const value = step.kind === "request" ? AutomationValue.parse(JSON.parse(body)) : body;
    if (sensitiveEventText(JSON.stringify(value))) return denied;
    return { status: "succeeded", value } as const;
  } catch (error) {
    if (ctx.signal.aborted || step.kind === "calendar" || step.kind === "email") return unavailable;
    const code = readError(signal.aborted ? signal.reason : error);
    return code ? ({ status: "read_error", code } as const) : unavailable;
  }
}
