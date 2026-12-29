import { AutomationStoreError, directFetch, parseRetryAfter } from "@luna/core";
import { type AutomationItem, type AutomationNode, AutomationValue } from "@luna/protocol";
import { sensitiveEventText } from "../events/sensitive.ts";
import { fetchPublic, MAX_PAGE_BYTES } from "../events/web-http.ts";
import { type ResourceContext, type ResourceRef, resolveResource } from "./connections.ts";

interface Step {
  kind: "request" | "web" | "rss" | "email" | "calendar";
  ref: ResourceRef;
  input?: AutomationValue;
  http?: ReturnType<typeof httpRequest>;
}
interface RunContext extends ResourceContext {
  signal: AbortSignal;
  transport?: (url: string, init: RequestInit) => Promise<Response>;
  method?: (step: Step, signal: AbortSignal) => Promise<AutomationValue>;
  submit?: () => boolean;
}

function invalid(): never {
  throw new AutomationStoreError(422, "service_unavailable");
}

const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
type Method = (typeof methods)[number];
const allowed = new Set([
  "url",
  "ref",
  "method",
  "query",
  "headers",
  "body",
  "timeoutMs",
  "onError",
]);
const sensitive =
  /cookie|credential|authori[sz]ation|password|passwd|secret|token|api[-_]?key|private[-_]?key/i;

function unsafe(value: unknown): boolean {
  if (typeof value === "string") return sensitiveEventText(value) || /\bbasic\s+\S+/i.test(value);
  if (!value || typeof value !== "object") return false;
  if ("kind" in value && (value.kind === "file" || value.kind === "recipient")) return true;
  return Object.entries(value).some(
    ([key, child]) => sensitive.test(key) || sensitiveEventText(key) || unsafe(child),
  );
}

function requestHeaders(raw: unknown, hasBody: boolean) {
  const headers: Record<string, string> = {};
  if (raw !== undefined) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
    const entries = Object.entries(raw);
    if (entries.length > 16) invalid();
    for (const [name, value] of entries) {
      const key = name.toLowerCase();
      if (
        !/^(?:accept|accept-language|content-type|if-match|if-none-match|idempotency-key|x-[a-z0-9-]{1,62})$/.test(
          key,
        ) ||
        sensitive.test(key) ||
        /auth|proxy|forward|override|method|original|rewrite|real-ip|host|url|uri|remote|client-ip|^x-.*\bkey\b/.test(
          key,
        ) ||
        Object.hasOwn(headers, key) ||
        typeof value !== "string" ||
        !/^[\x20-\x7e]{1,512}$/.test(value) ||
        !value.trim() ||
        unsafe(value) ||
        (key === "content-type" &&
          (!hasBody || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(value)))
      )
        invalid();
      headers[key] = value;
    }
  }
  headers.accept ??= "application/json";
  if (hasBody) headers["content-type"] ??= "application/json";
  return headers;
}

/** Только тело может приходить из предыдущего шага. Права и маршрут всегда статические. */
export function httpRequest(
  { config: c, inputs }: AutomationNode,
  fields?: AutomationItem["fields"],
) {
  const method = c.method === undefined ? "GET" : c.method;
  const timeout = c.timeoutMs === undefined ? 20_000 : c.timeoutMs;
  const bound = Object.hasOwn(inputs, "body");
  const hasBody = bound || c.body !== undefined;
  if (
    Object.keys(c).some((key) => !allowed.has(key)) ||
    (c.url === undefined) === (c.ref === undefined) ||
    typeof method !== "string" ||
    !methods.includes(method as Method) ||
    typeof timeout !== "number" ||
    !Number.isSafeInteger(timeout) ||
    timeout <= 0 ||
    (c.onError !== undefined &&
      (typeof c.onError !== "string" ||
        !["smart", "retry", "stop", "skip", "branch", "ask", "ai"].includes(c.onError))) ||
    Object.keys(inputs).some((key) => key !== "body") ||
    (fields &&
      (Object.keys(fields).length !== Number(bound) || Object.hasOwn(fields, "body") !== bound)) ||
    (bound && c.body !== undefined) ||
    (method === "GET" && hasBody) ||
    (method !== "GET" && method !== "DELETE" && !hasBody)
  )
    invalid();
  const headers = requestHeaders(c.headers, hasBody);
  const data = bound
    ? fields
      ? fields.body
      : inputs.body?.kind === "literal"
        ? inputs.body.value
        : undefined
    : c.body;
  let body: string | undefined;
  if (data !== undefined) {
    if (typeof data === "string" && Buffer.byteLength(data) > MAX_PAGE_BYTES) invalid();
    let value: unknown = data;
    if (typeof data === "string") {
      try {
        value = JSON.parse(data);
      } catch {
        invalid();
      }
    }
    if (!value || typeof value !== "object" || !AutomationValue.safeParse(value).success) invalid();
    body = JSON.stringify(value);
    if (Buffer.byteLength(body) > MAX_PAGE_BYTES || unsafe(value) || sensitiveEventText(body))
      invalid();
  } else if (fields && hasBody) invalid();
  return { method: method as Method, headers, body, timeoutMs: Math.min(timeout, 60_000) };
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
/** Не ждём зависшее разрешение DNS. После отмены fetchPublic уже не отправит запрос. */
async function withDeadline(signal: AbortSignal, start: () => Promise<Response>) {
  const cancelled = Promise.withResolvers<never>();
  const stop = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([start(), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Перенаправления запрещены. Для записи нужна одноразовая квитанция. */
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
  const { http } = step;
  if (http && step.kind !== "request") return denied;
  const method = http?.method ?? "GET";
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(http?.timeoutMs ?? 20_000)]);
  try {
    signal.throwIfAborted();
    if (step.kind === "calendar" || step.kind === "email") {
      if (!ctx.method) return unavailable;
      const value = await ctx.method(step, signal);
      return current() ? ({ status: "succeeded", value } as const) : denied;
    }
    if (method !== "GET" && !ctx.submit) return denied;
    const payload = http?.body === undefined ? {} : { body: http.body };
    const submit = () => !signal.aborted && !!ctx.submit?.();
    const response = await withDeadline(signal, () => {
      if (resource.network === "public" && !ctx.transport) {
        if (!http) invalid();
        return fetchPublic(
          new URL(resource.url),
          new Headers(http.headers),
          signal,
          (url) => url.href === resource.url && !!current(),
          method === "GET" ? undefined : { method, ...payload, submit },
        );
      }
      if (method !== "GET" && !submit()) invalid();
      return directFetch(ctx.transport ?? fetch, resource.url, {
        method,
        ...payload,
        ...(http ? { headers: http.headers } : {}),
        ...(method === "GET" ? {} : { keepalive: false }),
        credentials: "omit",
        signal,
      });
    });
    const deniedRoute = !current() || response.redirected;
    if (
      signal.aborted ||
      deniedRoute ||
      (step.kind === "request" ? !response.ok : response.status !== 200)
    ) {
      void response.body?.cancel().catch(() => {});
      const { status } = response;
      if (deniedRoute || (status >= 300 && status < 400)) return denied;
      signal.throwIfAborted();
      if (method === "GET" && [408, 429, 500, 502, 503, 504].includes(status))
        return {
          status: "read_error",
          code: "transient",
          retryAfter: parseRetryAfter(response.headers.get("retry-after")),
        } as const;
      return unavailable;
    }
    const body = await readBody(response, signal);
    if (signal.aborted || !current() || sensitiveEventText(body)) return denied;
    const value =
      step.kind !== "request"
        ? body
        : !body && (method !== "GET" || response.status === 204)
          ? null
          : AutomationValue.parse(JSON.parse(body));
    if (sensitiveEventText(JSON.stringify(value)) || (step.kind === "request" && unsafe(value)))
      return denied;
    return { status: "succeeded", value } as const;
  } catch (error) {
    if (method !== "GET" || ctx.signal.aborted || step.kind === "calendar" || step.kind === "email")
      return unavailable;
    const code = readError(signal.aborted ? signal.reason : error);
    return code ? ({ status: "read_error", code } as const) : unavailable;
  }
}
