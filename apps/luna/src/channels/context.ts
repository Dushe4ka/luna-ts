import type { ServerState } from "../server/app.ts";
import type { ChatScope } from "./agent.ts";
import type { Button } from "./menu.ts";
import type { ChannelRoutes } from "./routes.ts";

/** A snapshot of the authorised chat. Revalidate before a delayed action or reply. */
export interface ChannelContext {
  state: ServerState;
  binding: string;
  sessionId: string;
  threadId?: number | undefined;
  scope: ChatScope;
  control: "ask" | "full" | "session";
  command: string;
  arg: string;
  /** Only the foreground turn launched in this exact Telegram conversation. */
  channelRun?: string | undefined;
  reply: (text: string, buttons?: Button[], session?: string, permitted?: () => boolean) => void;
  allowed: () => boolean;
  scopeFor: (id: string) => ChatScope | null;
  routes: ChannelRoutes;
}
