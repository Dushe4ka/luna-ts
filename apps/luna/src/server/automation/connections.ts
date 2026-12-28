import { sourceUrl } from "../events/web-http.ts";
import type { AutomationEnvironment, Connection } from "./environment.ts";

export type ResourceRef = Pick<Connection, "id" | "revision">;
export interface ResourceContext {
  environment: AutomationEnvironment;
  current: (id: string) => Connection | undefined;
  authorized: (connection: Connection) => boolean;
}
/** The graph carries a reference only. Route, trust zone and policy come from the host. */
export function resolveResource(ref: ResourceRef, ctx: ResourceContext) {
  const actual = ctx.current(ref.id);
  if (
    !actual ||
    !ref.id ||
    actual.id !== ref.id ||
    actual.revision !== ref.revision ||
    actual.purpose !== "result"
  )
    return;
  const c = { ...actual };
  if (!ctx.environment.allows(c) || !ctx.authorized(c)) return;
  try {
    const url = c.network === "public" ? sourceUrl(c.url) : new URL(c.url);
    if (url.username || url.password || url.hash || !["https:", "http:"].includes(url.protocol))
      return;
    return { ...c, url: url.href };
  } catch {
    return;
  }
}
