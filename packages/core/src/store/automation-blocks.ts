import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { AutomationVersion, BlockDraft, BlockRef, BlockUpgrade } from "@luna/protocol";
import { AutomationStore, AutomationStoreError, type Draft } from "./automation.ts";

type Scope = { ownerId: string; projectId: string; sessionId: string };
type Row = BlockRef & { content: string; projectId: string | null };
function canonical(data: unknown) {
  return JSON.stringify(data, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
export function blockDigest(draft: BlockDraft) {
  return createHash("sha256").update(canonical(draft)).digest("hex");
}
function check(value: unknown): asserts value {
  if (!value) throw new AutomationStoreError(409, "block_changed");
}

export class AutomationBlocks {
  private readonly store: AutomationStore;
  constructor(
    private readonly db: Database,
    private readonly scope: Scope,
  ) {
    this.store = new AutomationStore(db);
    db.run(`CREATE TABLE IF NOT EXISTS automation_blocks(
 ownerId TEXT NOT NULL,projectId TEXT,blockId TEXT NOT NULL,version INTEGER NOT NULL,
 digest TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(ownerId,blockId,version))`);
  }
  private rows(id?: string) {
    const { ownerId, projectId } = this.scope;
    return this.db
      .query<
        Row,
        [string, string, string | null, string | null]
      >(`SELECT blockId,version,digest,content,projectId FROM automation_blocks
 WHERE ownerId=? AND (projectId IS NULL OR projectId=?) AND (? IS NULL OR blockId=?) ORDER BY blockId,version DESC`)
      .all(ownerId, projectId, id ?? null, id ?? null);
  }
  list(blockId?: string) {
    return this.rows(blockId).map(({ blockId, version, digest, content }) => {
      const draft = BlockDraft.parse(JSON.parse(content));
      check(blockDigest(draft) === digest);
      return { ref: { blockId, version, digest }, draft };
    });
  }
  read(ref: BlockRef) {
    const { blockId, version, digest } = BlockRef.parse(ref);
    const row = this.rows(blockId).find((r) => r.version === version && r.digest === digest);
    check(row);
    const draft = BlockDraft.parse(JSON.parse(row.content));
    check(blockDigest(draft) === digest);
    return draft;
  }
  publish(input: BlockDraft, previous?: BlockRef): BlockRef {
    const draft = BlockDraft.parse(input);
    const blockId = previous?.blockId ?? randomUUID();
    return this.db
      .transaction(() => {
        if (previous) {
          const old = this.read(previous);
          check(old.scope === draft.scope && this.rows(blockId)[0]?.version === previous.version);
        }
        let count = 0;
        const visit = (d: BlockDraft, path: string[]) => {
          for (const ref of d.dependencies) {
            check(++count <= 256 && path.length < 8 && !path.includes(ref.blockId));
            const child = this.read(ref);
            check(draft.scope !== "global" || child.scope === "global");
            visit(child, [...path, ref.blockId]);
          }
        };
        visit(draft, [blockId]);
        const version = (previous?.version ?? 0) + 1;
        const digest = blockDigest(draft);
        this.db
          .query(
            "INSERT INTO automation_blocks(ownerId,projectId,blockId,version,digest,content) VALUES(?,?,?,?,?,?)",
          )
          .run(
            this.scope.ownerId,
            draft.scope === "global" ? null : this.scope.projectId,
            blockId,
            version,
            digest,
            JSON.stringify(draft),
          );
        return { blockId, version, digest };
      })
      .immediate();
  }
  compare(a: BlockRef, b: BlockRef) {
    check(a.blockId === b.blockId);
    const left = this.read(a),
      right = this.read(b);
    return (Object.keys(left) as (keyof BlockDraft)[]).filter(
      (k) => canonical(left[k]) !== canonical(right[k]),
    );
  }
  /** Откат — копия для новой версии, исходные ссылки остаются неизменными. */
  rollback(ref: BlockRef) {
    return this.read(ref);
  }
  private definitions() {
    const { ownerId, projectId, sessionId } = this.scope;
    return this.db
      .query<
        { automationId: string; content: string },
        [string, string, string]
      >(`SELECT a.automationId,COALESCE(d.content,v.content) AS content FROM automation_definitions a
 LEFT JOIN automation_drafts d USING(automationId,sessionId)
 LEFT JOIN automation_versions v ON v.automationId=a.automationId AND v.sessionId=a.sessionId AND v.version=a.currentVersion
 WHERE a.ownerId=? AND a.projectId=? AND a.sessionId=? AND a.state!='archived' AND COALESCE(d.content,v.content) IS NOT NULL`)
      .all(ownerId, projectId, sessionId);
  }
  /** Рабочие копии данной сессии. Опубликованная версия видна до создания черновика. */
  usages(ref: BlockRef) {
    this.read(ref);
    return this.definitions()
      .filter((row) =>
        AutomationVersion.parse(JSON.parse(row.content)).dependencies.some(
          (r) => r.blockId === ref.blockId && r.version === ref.version && r.digest === ref.digest,
        ),
      )
      .map((r) => r.automationId);
  }
  proposeUpgrade(input: BlockUpgrade, changed: (draft: Draft) => void = () => {}): Draft[] {
    const command = BlockUpgrade.parse(input);
    const target = command.ref;
    this.read(target);
    return this.store.stageBlockUpgrade(
      { ...this.scope, ...command },
      ({ automationId, expectedRevision, expectedDraftId, expectedDraftRevision }) => {
        const { sessionId } = this.scope;
        const def = this.store.get(sessionId, automationId);
        check(def && def.projectId === this.scope.projectId && def.ownerId === this.scope.ownerId);
        const existing = def.draftId ? this.store.getDraft(sessionId, def.draftId) : null;
        check(
          expectedRevision === def.revision &&
            expectedDraftId === def.draftId &&
            expectedDraftRevision === (existing?.revision ?? 0),
        );
        const content =
          existing?.content ??
          this.store.version(sessionId, automationId, def.currentVersion)?.content;
        check(content);
        const refs = content.dependencies.filter((r) => r.blockId === target.blockId);
        const old = refs[0];
        check(old && refs.length === 1 && old.version !== target.version);
        this.read(old);
        for (const node of content.graph.nodes) {
          if (node.type.startsWith(`block.${old.blockId}.`)) {
            check(
              node.type === `block.${old.blockId}.${old.digest}` && node.version === old.version,
            );
            node.type = `block.${target.blockId}.${target.digest}`;
            node.version = target.version;
            continue;
          }
          if (node.type !== "block" || node.config.blockId !== target.blockId) continue;
          check(
            node.config.digest === old.digest &&
              node.config.version === old.version &&
              node.version === old.version,
          );
          node.config = { ...node.config, ...target };
          node.version = target.version;
        }
        content.dependencies = content.dependencies.map((r) => (r === old ? target : r));
        content.permissions = [];
        return {
          ...this.scope,
          automationId,
          requestId: command.requestId,
          expectedRevision,
          expectedDraftRevision,
          ...(existing ? { draftId: existing.draftId } : {}),
          baseVersion: def.currentVersion,
          content,
        };
      },
      changed,
    );
  }
}
