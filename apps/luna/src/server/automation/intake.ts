import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AutomationConfig, type AutomationNode } from "@luna/protocol";
import type { Hono } from "hono";
import { sensitiveEventText } from "../events/sensitive.ts";
import type { AutomationService } from "./service.ts";
import { automationInbox, automationSource } from "./sources.ts";

const limit = 64 * 1024;
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const restricted =
  /^(?:__proto__|prototype|constructor|password|secret|(?:access|refresh|bot)?[_-]?token|authorization|api[_-]?key)$/i;
const escapeHtml = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export function formFields(node: AutomationNode) {
  const fields = node.config.fields;
  if (typeof fields !== "string" || fields.length > 2048) throw Error("form_fields");
  const names = fields
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (
    !names.length ||
    names.length > 24 ||
    new Set(names).size !== names.length ||
    names.some(
      (n) => !/^[_\p{L}][\p{L}\d_-]{0,47}$/u.test(n) || restricted.test(n) || n === "submissionId",
    )
  )
    throw Error("form_fields");
  return names;
}

function safe(v: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (typeof v === "string") return !sensitiveEventText(v);
  if (v === null || typeof v !== "object") return true;
  if ("kind" in v && (v.kind === "file" || v.kind === "recipient")) return false;
  return Object.entries(v).every(([k, item]) => !restricted.test(k) && safe(item, depth + 1));
}
const html = (body: string, status = 200) =>
  new Response(
    '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Luna</title><style>body{font:16px system-ui;color-scheme:light dark;max-width:28rem;margin:8vh auto;padding:1rem}label,input,button{display:block;font:inherit}input,button{box-sizing:border-box;width:100%;padding:.8rem;border-radius:.7rem;border:1px solid #8598ae;margin:.4rem 0 1.3rem}button{background:#8ecbff;color:#111621;cursor:pointer}</style><main>' +
      body +
      "</main></html>",
    {
      status,
      headers: {
        "Content-Type": "text/html;charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "Referrer-Policy": "same-origin",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
type Link = {
  sid: string;
  aid: string;
  nid: string;
  version: number;
  grantId: string;
  revision: number;
  port: number;
  digest: string;
};

/** Isolated loopback listener. Only an explicit action on a published source creates a capability.
 * No bearer token is sent to producers. Persist only the digest and the pinned grant. */
export class Intake {
  private server: ReturnType<typeof Bun.serve> | undefined;
  private closed = false;
  private remaining = 120;
  private resetAt = 0;
  constructor(private api: AutomationService) {}
  private get db() {
    return this.api.state.log.automationStore((db) => db);
  }
  private setup() {
    this.db.run(`CREATE TABLE IF NOT EXISTS automation_intakes(
  sid TEXT NOT NULL,aid TEXT NOT NULL,nid TEXT NOT NULL,version INTEGER NOT NULL,
  grantId TEXT NOT NULL, revision INTEGER NOT NULL,port INTEGER NOT NULL,digest TEXT NOT NULL UNIQUE,
  PRIMARY KEY(sid,aid,nid))`);
  }
  private current(sid: string, aid: string, nid: string) {
    this.api.require(sid);
    const log = this.api.state.log;
    const ref = automationSource(log, sid, aid, nid);
    const node = log
      .automations()
      .version(sid, aid, ref.version)
      ?.content.graph.nodes.find((n) => n.nodeId === nid);
    if (node?.type !== "form" && node?.type !== "webhook") throw Error("invalid_source");
    return { node, ref };
  }
  private resolve(digest: string) {
    const link = this.db
      .query<Link, [string]>("SELECT * FROM automation_intakes WHERE digest=?")
      .get(digest);
    if (!link || link.port !== this.server?.port) throw Error("invalid_link");
    const { node, ref } = this.current(link.sid, link.aid, link.nid);
    if (
      ref.version !== link.version ||
      ref.grantId !== link.grantId ||
      ref.grantRevision !== link.revision
    )
      throw Error("expired_link");
    return { node, ref };
  }
  private listen(port: number) {
    if (this.closed) throw Error("closed");
    if (!this.server) {
      this.server = Bun.serve({
        hostname: "127.0.0.1",
        port,
        development: false,
        maxRequestBodySize: limit,
        idleTimeout: 10,
        fetch: (req) => this.handle(req),
        error: () => new Response(null, { status: 400 }),
      });
    }
    if (this.server.port === undefined) throw Error("intake_unavailable");
    return this.server.port;
  }
  restore() {
    if (!this.api.state.log.hasPublishedAutomations()) return;
    const db = this.db;
    if (
      !db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_intakes'")
        .get()
    )
      return;
    const row = db
      .query<Link, []>("SELECT * FROM automation_intakes ORDER BY rowid DESC LIMIT 1")
      .get();
    if (row)
      try {
        this.listen(row.port);
      } catch {
        /* Port occupied. A new address may be issued from the editor. */
      }
  }
  stop() {
    this.closed = true;
    void this.server?.stop(true);
    this.server = undefined;
  }
  manage(
    sid: string,
    aid: string,
    nid: string,
    version: number,
    action: "rotate" | "revoke" | "status",
  ) {
    this.api.require(sid);
    this.setup();
    if (action === "revoke") {
      // Разрешаем отзыв и на паузе, но только для текущей версии.
      if (this.api.state.log.automations().get(sid, aid)?.currentVersion !== version)
        throw Error("version_changed");
      this.db.run("DELETE FROM automation_intakes WHERE sid=? AND aid=? AND nid=? AND version=?", [
        sid,
        aid,
        nid,
        version,
      ]);
      if (!this.db.query("SELECT 1 FROM automation_intakes LIMIT 1").get()) {
        void this.server?.stop();
        this.server = undefined;
      }
      return { enabled: false };
    }
    const { ref } = this.current(sid, aid, nid);
    if (version !== ref.version) throw Error("version_changed");
    if (action === "status")
      return {
        enabled: Boolean(
          this.server?.port &&
            this.db
              .query(
                "SELECT 1 FROM automation_intakes WHERE sid=? AND aid=? AND nid=? AND version=? AND grantId=? AND revision=? AND port=?",
              )
              .get(sid, aid, nid, version, ref.grantId, ref.grantRevision, this.server.port),
        ),
      };
    const key = randomBytes(32).toString("base64url");
    const port = this.listen(0);
    this.db.run(
      "INSERT OR REPLACE INTO automation_intakes(sid,aid,nid,version,grantId,revision,port,digest) VALUES(?,?,?,?,?,?,?,?)",
      [sid, aid, nid, version, ref.grantId, ref.grantRevision, port, hash(key)],
    );
    return { enabled: true, url: `http://127.0.0.1:${port}/in/${key}` };
  }
  private async handle(req: Request) {
    const host = `127.0.0.1:${this.server?.port}`;
    const url = new URL(req.url);
    const match = /^\/in\/([a-zA-Z0-9_-]{43})$/.exec(url.pathname);
    const missing = () => new Response(null, { status: 404 });
    if (this.closed || !match?.[1] || req.headers.get("host") !== host || url.search)
      return missing();
    if (Date.now() >= this.resetAt) {
      this.resetAt = Date.now() + 60000;
      this.remaining = 120;
    }
    if (--this.remaining < 0) return new Response(null, { status: 429 });
    const origin = req.headers.get("origin");
    if (origin && origin !== `http://${host}`) return missing();
    const digest = hash(match[1]);
    let node: AutomationNode;
    try {
      node = this.resolve(digest).node;
    } catch {
      return missing();
    }
    const form = node.type === "form";
    if (form && req.method === "GET") {
      const inputs = formFields(node)
        .map(
          (n) =>
            "<label>" +
            escapeHtml(n) +
            '<input name="' +
            escapeHtml(n) +
            '" required maxlength="2048"></label>',
        )
        .join("");
      return html(
        "<h1>" +
          escapeHtml(node.label || "Форма Luna") +
          '</h1><form method="post"><input type="hidden" name="submissionId" value="' +
          randomUUID() +
          '">' +
          inputs +
          "<button>Отправить</button></form>",
      );
    }
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const mime = req.headers.get("content-type")?.split(";")[0]?.trim();
    if (mime !== (form ? "application/x-www-form-urlencoded" : "application/json"))
      return new Response(null, { status: 415 });
    let fields: AutomationConfig, key: string;
    try {
      const data = await req.text();
      if (!data || data.length > limit) throw Error();
      if (form) {
        const body = new URLSearchParams(data);
        const names = formFields(node);
        key = body.get("submissionId") ?? "";
        if (body.size !== names.length + 1) throw Error();
        fields = {};
        for (const name of names) {
          const value = body.get(name)?.trim();
          if (!value || value.length > 2048) throw Error();
          fields[name] = value;
        }
      } else {
        const value: unknown = JSON.parse(data);
        if (!safe(value)) throw Error();
        fields = AutomationConfig.parse(value);
        const id = fields.eventId ?? fields.id;
        key =
          req.headers.get("idempotency-key") ??
          (typeof id === "number" || typeof id === "string" ? String(id) : hash(data));
      }
      if (!/^[^\p{Cc}\s]{1,256}$/u.test(key) || !safe(fields)) throw Error();
    } catch {
      return form
        ? html("<p>Проверьте заполненные поля.</p>", 422)
        : new Response(null, { status: 422 });
    }
    if (this.closed) return missing();
    try {
      const { log } = this.api.state;
      const accepted = log.transaction(() => {
        const { ref } = this.resolve(digest);
        const inbox = automationInbox(log);
        const id = hash(key);
        const item = { id, type: node.type, version: id, fields };
        if (inbox.seen(ref, item)) return false;
        const batchId = hash(
          JSON.stringify([ref.sessionId, ref.automationId, node.nodeId, ref.generation, id]),
        );
        const result = inbox.acceptPage(ref, {
          batchId,
          page: 0,
          items: [item],
          last: true,
          cursor: id,
          now: Date.now(),
        });
        inbox.drain(batchId);
        return result.accepted > 0;
      });
      if (accepted) this.api.execution.wakeReady();
      return form
        ? html("<h1>Спасибо!</h1><p>Ответ получен.</p>")
        : Response.json({ accepted }, { status: accepted ? 202 : 200 });
    } catch {
      return new Response(null, { status: 409 });
    }
  }
}
export function intakeRoutes(app: Hono, api: AutomationService) {
  app.post("/sessions/:sessionId/automations/:aid/intake/:nid", async (c) => {
    const { sessionId, aid, nid } = c.req.param();
    try {
      const { action, version } = await c.req.json();
      if (!["rotate", "revoke", "status"].includes(action) || !Number.isSafeInteger(version))
        throw Error();
      c.header("Cache-Control", "no-store");
      return c.json(api.intake.manage(sessionId, aid, nid, version, action));
    } catch {
      return c.json({ error: "intake_unavailable" }, 409);
    }
  });
}
