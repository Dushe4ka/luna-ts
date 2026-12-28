import { directFetch } from "@luna/core";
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
    if (signal.aborted || !current() || response.redirected || response.status !== 200) {
      await response.body?.cancel();
      return !current() || (response.status >= 300 && response.status < 400) ? denied : unavailable;
    }
    const body = await readBody(response, signal);
    if (signal.aborted || !current() || sensitiveEventText(body)) return denied;
    const value = step.kind === "request" ? AutomationValue.parse(JSON.parse(body)) : body;
    if (sensitiveEventText(JSON.stringify(value))) return denied;
    return { status: "succeeded", value } as const;
  } catch {
    return unavailable;
  }
}
