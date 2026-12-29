import type { Database } from "bun:sqlite";
import type { SessionInfo } from "@luna/core";
import { type AutomationNode, type AutomationPermission, EventRule } from "@luna/protocol";
import type { ServerState } from "../app.ts";
import { EventWatcher } from "../events/watcher.ts";
import { sourceUrl } from "../events/web-http.ts";
import { automationSource } from "./sources.ts";

export const watched = new Set(["file", "table", "web", "rss"]);
export function sourcePolicy(node: AutomationNode, state: ServerState) {
  const cfg = node.config;
  const file = node.type === "file" || node.type === "table";
  const table = node.type === "table";
  const source = file
    ? {
        type: "file",
        folder: cfg.folder ?? ".",
        pattern: cfg.pattern ?? (table ? "*.csv" : "*"),
        event: cfg.event ?? "written",
        recursive: cfg.recursive ?? false,
      }
    : { type: "web", url: cfg.url, mode: node.type === "rss" ? "posts" : (cfg.mode ?? "change") };
  const rule = EventRule.parse({
    type: "event",
    source,
    condition: { type: "always" },
    intervalSeconds: cfg.intervalSeconds ?? (file ? 10 : 60),
  });
  let permission: AutomationPermission;
  if (rule.source.type === "file") {
    if (table && rule.source.event === "deleted") throw Error("missing_table");
    permission = { kind: "read", resource: JSON.stringify(rule.source) };
  } else if (rule.source.type === "web") {
    const url = sourceUrl(rule.source.url).href;
    if (
      !state.environment.allows({
        id: node.nodeId,
        revision: String(node.version),
        url,
        network: "public",
        purpose: "result",
      })
    )
      throw Error("network_denied");
    permission = { kind: "network", resource: url };
  } else throw Error("invalid_source");
  return { permission, seconds: rule.intervalSeconds };
}

/** Coalesce timer ticks while a snapshot is in progress. The source cursor lives in the inbox. */
export class Observations {
  private watch = new EventWatcher();
  private active = new Set<string>();
  constructor(
    private db: Database,
    private state: ServerState,
    private access: (id: string) => SessionInfo | null,
  ) {
    db.run("CREATE TABLE IF NOT EXISTS automation_polls(id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  }
  enqueue(id: string, at: number) {
    this.db.run(
      "INSERT INTO automation_polls VALUES(?,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at",
      [id, at],
    );
  }
  next() {
    const row = this.db
      .query<{ id: string; at: number }, []>(
        "SELECT id,at FROM automation_polls ORDER BY rowid LIMIT 8",
      )
      .all()
      .find((r) => !this.active.has(r.id));
    if (!row) return;
    this.active.add(row.id);
    return this.poll(row.id)
      .catch(() => {
        // No cursor movement on rejection. Retry only at the next configured check.
      })
      .finally(() => {
        this.active.delete(row.id);
        this.db.run("DELETE FROM automation_polls WHERE id=? AND at=?", [row.id, row.at]);
      });
  }
  private async poll(id: string) {
    const [sid, a, v, n]: [string, string, number, string] = JSON.parse(id);
    const info = this.access(sid);
    if (!info) return;
    const ref = automationSource(this.state.log, sid, a, n);
    if (ref.version !== v) return;
    const store = this.state.log.automations();
    const node = store.version(sid, a, v)?.content.graph.nodes.find((node) => node.nodeId === n);
    if (!node) return;
    const authorized = () => {
      const grant = store.grant(sid, a, v);
      if (
        !grant ||
        grant.id !== ref.grantId ||
        this.access(sid)?.workdir !== info.workdir ||
        store.get(sid, a)?.state !== "active" ||
        store.get(sid, a)?.currentVersion !== v
      )
        return false;
      const { permission } = sourcePolicy(node, this.state);
      return grant.permissions.some(
        (p) =>
          p.kind === permission.kind &&
          "resource" in p &&
          "resource" in permission &&
          p.resource === permission.resource,
      );
    };
    if (!authorized()) return;
    const runtime = await this.state.runtimes.get(sid, info.workdir);
    await this.watch.pollAutomation(this.state, runtime, ref, Date.now(), authorized);
  }
  stop() {
    this.watch.stop();
  }
}
