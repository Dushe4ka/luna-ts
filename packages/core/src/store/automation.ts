import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  type AutomationEdge,
  AutomationGrant,
  AutomationId,
  type AutomationNode,
  AutomationParseError,
  type AutomationVersion,
  type BlockUpgrade,
  parseVersion,
} from "@luna/protocol";
import { hasUnknownAutomationVersion } from "./automation-schema.ts";

/** Область передаёт сервер после проверки доступа, в том числе при повторе запроса. */
interface Command {
  sessionId: string;
  ownerId: string;
  projectId: string;
  requestId: string;
  expectedRevision: number;
}

export interface ExpectedDraft extends Command {
  automationId: string;
  draftId: string;
  baseVersion: number;
  expectedDraftRevision: number;
}

/** Без automationId создаётся схема, без draftId — новый черновик. Для создания ревизия 0. */
export interface DraftPatch extends Omit<ExpectedDraft, "automationId" | "draftId"> {
  automationId?: string;
  draftId?: string;
  title?: string;
  content?: Partial<AutomationVersion>;
  /** Скопировать эту версию, сохранив текущий номер в baseVersion. */
  fromVersion?: number;
  edits?: {
    nodes?: (Partial<AutomationNode> & { nodeId: string })[];
    removeNodeIds?: string[];
    addEdges?: AutomationEdge[];
    removeEdges?: AutomationEdge[];
  };
}

export interface AutomationStateChange extends Command {
  automationId: string;
  state: Exclude<AutomationDefinition["state"], "draft">;
}

interface Page {
  limit?: number;
  offset?: number;
}

function pageArgs({ limit = 50, offset = 0 }: Page): [number, number] {
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset) || limit < 1 || offset < 0) {
    throw new AutomationStoreError(422, "invalid_page");
  }
  return [Math.min(50, limit), offset];
}

export interface Publish extends ExpectedDraft {
  /** Сервер передаёт ID проверенного решения для этой ревизии и срок в мс UTC. */
  ticketId: string;
  ticketExpiresAt: number;
}

export interface AutomationDefinition {
  automationId: string;
  sessionId: string;
  ownerId: string;
  projectId: string;
  title: string;
  state: "draft" | "active" | "paused" | "attention" | "archived";
  currentVersion: number;
  revision: number;
  draftId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Draft {
  automationId: string;
  sessionId: string;
  draftId: string;
  baseVersion: number;
  revision: number;
  definitionRevision: number;
  title: string;
  content: AutomationVersion;
  updatedAt: number;
}

export interface VersionRef {
  automationId: string;
  sessionId: string;
  version: number;
  revision: number;
  title: string;
  grantId: string;
  createdAt: number;
}

export class AutomationStoreError extends Error {
  override name = "AutomationStoreError";
  constructor(
    readonly status: 404 | 409 | 422,
    readonly code: string,
    readonly field?: string,
    readonly nodeId?: string,
  ) {
    super(
      code === "unsupported_version" ? "Эта версия формата автоматизаций не поддерживается." : code,
    );
  }
}

function conflict(code = "revision_conflict"): never {
  throw new AutomationStoreError(409, code);
}

function checked(value: unknown): AutomationVersion {
  try {
    return parseVersion(value);
  } catch (error) {
    if (!(error instanceof AutomationParseError)) throw error;
    throw new AutomationStoreError(422, error.code, error.field, error.nodeId);
  }
}

// Порядок ключей JSON не входит в тело команды. Порядок узлов и элементов массивов важен.
function fingerprint(input: Command): string {
  // Server-issued expiry changes between retries. The consumed ticket ID is stable.
  const data = "ticketExpiresAt" in input ? { ...input, ticketExpiresAt: undefined } : input;
  const json = JSON.stringify(data, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    );
  });
  return createHash("sha256").update(json).digest("hex");
}

function boundGrant(
  value: unknown,
  target: Pick<AutomationDefinition, "sessionId" | "automationId" | "ownerId" | "projectId">,
  version: number,
): AutomationGrant {
  const grant = AutomationGrant.safeParse(value).data;
  if (
    !grant ||
    grant.sessionId !== target.sessionId ||
    grant.ownerId !== target.ownerId ||
    grant.projectId !== target.projectId ||
    grant.automationId !== target.automationId ||
    grant.version !== version
  ) {
    conflict("invalid_grant");
  }
  return grant;
}

function patched(base: AutomationVersion, change: DraftPatch): AutomationVersion {
  const { edits } = change;
  if (!edits) return checked({ ...base, ...change.content });
  if (change.content?.graph) throw new AutomationStoreError(422, "ambiguous_graph");
  const nodes = new Map<string, Partial<AutomationNode>>(
    base.graph.nodes.map((n) => [n.nodeId, n]),
  );
  if (nodes.size !== base.graph.nodes.length) throw new AutomationStoreError(422, "duplicate_node");
  const removed = new Set(edits.removeNodeIds);
  for (const id of removed) nodes.delete(id);
  for (const patch of edits.nodes ?? []) {
    if (removed.has(patch.nodeId)) throw new AutomationStoreError(422, "ambiguous_node");
    nodes.set(patch.nodeId, { ...nodes.get(patch.nodeId), ...patch });
  }
  const key = ({ from, to }: AutomationEdge) =>
    JSON.stringify([from.nodeId, from.port, to.nodeId, to.port]);
  const removedEdges = new Set(edits.removeEdges?.map(key));
  const edges = base.graph.edges.filter(
    (e) => !removed.has(e.from.nodeId) && !removed.has(e.to.nodeId) && !removedEdges.has(key(e)),
  );
  return checked({
    ...base,
    ...change.content,
    graph: { nodes: [...nodes.values()], edges: edges.concat(edits.addEdges ?? []) },
  });
}

type Stored<T> = Omit<T, "content"> & { content: string };
const DEFINITION = `SELECT a.automationId, a.sessionId, a.ownerId, a.projectId, a.title,
  a.state, a.currentVersion, a.revision, a.createdAt, a.updatedAt, d.draftId FROM automation_definitions a
  LEFT JOIN automation_drafts d ON d.automationId = a.automationId`;
const VERSION_FIELDS = "automationId, sessionId, version, revision, title, grantId, createdAt";
const EMPTY: AutomationVersion = {
  schemaVersion: 1,
  graph: { nodes: [], edges: [] },
  settings: {},
  dependencies: [],
  permissions: [],
};

export class AutomationStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  hasPublished() {
    return !!this.db.query("SELECT 1 FROM automation_versions LIMIT 1").get();
  }

  list(sessionId: string, page: Page & { search?: string } = {}): AutomationDefinition[] {
    return this.db
      .query<AutomationDefinition, [string, string, number, number]>(`${DEFINITION}
      WHERE a.sessionId=? AND instr(a.title, ?) > 0
      ORDER BY a.updatedAt DESC, a.automationId LIMIT ? OFFSET ?`)
      .all(sessionId, page.search ?? "", ...pageArgs(page));
  }

  get(sessionId: string, automationId: string): AutomationDefinition | null {
    return this.db
      .query<AutomationDefinition, [string, string]>(`${DEFINITION}
      WHERE a.sessionId=? AND a.automationId=?`)
      .get(sessionId, automationId);
  }

  getDraft(sessionId: string, draftId: string): Draft | null {
    const row = this.db
      .query<
        Stored<Draft>,
        [string, string]
      >(`SELECT d.draftId, d.automationId, d.sessionId, d.baseVersion,
      d.revision, d.title, d.content, d.updatedAt, a.revision AS definitionRevision
      FROM automation_drafts d JOIN automation_definitions a ON a.automationId=d.automationId
      WHERE d.sessionId=? AND d.draftId=?`)
      .get(sessionId, draftId);
    return row && { ...row, content: checked(JSON.parse(row.content)) };
  }

  versions(sessionId: string, automationId: string, page: Page = {}): VersionRef[] {
    return this.db
      .query<
        VersionRef,
        [string, string, number, number]
      >(`SELECT ${VERSION_FIELDS} FROM automation_versions
      WHERE sessionId=? AND automationId=? ORDER BY version DESC LIMIT ? OFFSET ?`)
      .all(sessionId, automationId, ...pageArgs(page));
  }

  version(
    sessionId: string,
    automationId: string,
    version: number,
  ): (VersionRef & { content: AutomationVersion }) | null {
    const row = this.db
      .query<
        Stored<VersionRef>,
        [string, string, number]
      >(`SELECT ${VERSION_FIELDS}, content FROM automation_versions
      WHERE sessionId=? AND automationId=? AND version=?`)
      .get(sessionId, automationId, version);
    return row && { ...row, content: checked(JSON.parse(row.content)) };
  }

  grant(sessionId: string, automationId: string, version: number): AutomationGrant | null {
    const row = this.db
      .query<
        { content: string; ownerId: string; projectId: string; grantId: string },
        [string, string, number]
      >(
        `SELECT g.content, a.ownerId, a.projectId, g.grantId FROM automation_grants g
        JOIN automation_definitions a USING(automationId, sessionId)
        WHERE g.sessionId=? AND g.automationId=? AND g.version=?`,
      )
      .get(sessionId, automationId, version);
    if (!row) return null;
    const grant = boundGrant(JSON.parse(row.content), { ...row, sessionId, automationId }, version);
    if (grant.id !== row.grantId) conflict("invalid_grant");
    return grant;
  }

  private receipt<T>(operation: string, input: Command, digest: string): T | null {
    const row = this.db
      .query<{ digest: string; response: string }, [string, string, string, string, string]>(
        `SELECT digest, response FROM automation_requests
      WHERE sessionId=? AND ownerId=? AND projectId=? AND operation=? AND requestId=?`,
      )
      .get(input.sessionId, input.ownerId, input.projectId, operation, input.requestId);
    if (!row) return null;
    if (row.digest !== digest) conflict("request_conflict");
    return JSON.parse(row.response);
  }

  /** Повтор проверяется под той же блокировкой до чтения уже закрытого черновика. */
  private write<T>(operation: string, input: Command, apply: (now: number) => T): T {
    if (
      ![input.ownerId, input.projectId, input.sessionId, input.requestId].every(
        (id) => AutomationId.safeParse(id).success,
      )
    ) {
      throw new AutomationStoreError(422, "invalid_request");
    }
    const digest = fingerprint(input);
    return this.db
      .transaction(() => {
        const previous = this.receipt<T>(operation, input, digest);
        if (previous !== null) return previous;
        if (hasUnknownAutomationVersion(this.db)) conflict("unsupported_version");
        if (!this.db.query("SELECT 1 FROM sessions WHERE id=?").get(input.sessionId)) {
          throw new AutomationStoreError(404, "not_found");
        }
        const now = this.now();
        const result = apply(now);
        this.db
          .query(`INSERT INTO automation_requests
        (sessionId,ownerId,projectId,operation,requestId,digest,response,createdAt)
        VALUES(?,?,?,?,?,?,?,?)`)
          .run(
            input.sessionId,
            input.ownerId,
            input.projectId,
            operation,
            input.requestId,
            digest,
            JSON.stringify(result),
            now,
          );
        return result;
      })
      .immediate();
  }

  private current(input: Command, automationId: string): AutomationDefinition {
    const def = this.get(input.sessionId, automationId);
    if (!def || def.ownerId !== input.ownerId || def.projectId !== input.projectId) {
      throw new AutomationStoreError(404, "not_found");
    }
    if (def.revision !== input.expectedRevision || def.state === "archived") conflict();
    return def;
  }

  private match(input: DraftPatch, def: AutomationDefinition): Draft | null {
    if (def.currentVersion !== input.baseVersion || def.draftId !== (input.draftId ?? null)) {
      conflict();
    }
    const draft = def.draftId ? this.getDraft(def.sessionId, def.draftId) : null;
    if (
      (draft?.revision ?? 0) !== input.expectedDraftRevision ||
      (draft && draft.baseVersion !== def.currentVersion)
    ) {
      conflict();
    }
    return draft;
  }

  draft(change: DraftPatch): Draft {
    return this.write("draft", change, (now) => this.applyDraft(change, now));
  }

  /** Одна квитанция на весь подтверждённый выбор, включая события обновления. */
  stageBlockUpgrade(
    input: Omit<Command, "expectedRevision"> & BlockUpgrade,
    prepare: (target: BlockUpgrade["revisions"][number]) => DraftPatch,
    onDraft: (draft: Draft) => void,
  ): Draft[] {
    const command = { ...input, expectedRevision: 0 };
    return this.write("block_upgrade", command, (now) =>
      input.revisions.map((target) => {
        const draft = this.applyDraft(prepare(target), now);
        onDraft(draft);
        return draft;
      }),
    );
  }

  private applyDraft(change: DraftPatch, now: number): Draft {
    const { sessionId, ownerId, projectId } = change;
    const def =
      change.automationId === undefined ? null : this.current(change, change.automationId);
    const previous = def ? this.match(change, def) : null;
    if (
      !def &&
      (change.draftId !== undefined ||
        change.baseVersion !== 0 ||
        change.expectedRevision !== 0 ||
        change.expectedDraftRevision !== 0)
    ) {
      conflict();
    }
    const automationId = def?.automationId ?? crypto.randomUUID();
    const base =
      change.fromVersion !== undefined
        ? this.version(sessionId, automationId, change.fromVersion)
        : (previous ?? (def ? this.version(sessionId, automationId, def.currentVersion) : null));
    if (!base && (def || change.fromVersion !== undefined)) {
      throw new AutomationStoreError(404, "not_found");
    }
    const content = patched(base?.content ?? EMPTY, change);
    const title = change.title ?? base?.title ?? "";
    const draftId = previous?.draftId ?? crypto.randomUUID();
    const revision = (previous?.revision ?? 0) + 1;
    if (!def) {
      this.db
        .query(`INSERT INTO automation_definitions
          (automationId,sessionId,ownerId,projectId,title,state,currentVersion,revision,createdAt,updatedAt)
          VALUES(?,?,?,?,?,'draft',0,1,?,?)`)
        .run(automationId, sessionId, ownerId, projectId, title, now, now);
    } else {
      this.db
        .query(`UPDATE automation_definitions SET updatedAt=?,
          title=CASE WHEN currentVersion=0 THEN ? ELSE title END WHERE automationId=?`)
        .run(now, title, automationId);
    }
    this.db
      .query(`INSERT INTO automation_drafts
        (draftId,automationId,sessionId,baseVersion,revision,title,content,updatedAt)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(automationId) DO UPDATE SET revision=excluded.revision,
        title=excluded.title, content=excluded.content, updatedAt=excluded.updatedAt`)
      .run(
        draftId,
        automationId,
        sessionId,
        change.baseVersion,
        revision,
        title,
        JSON.stringify(content),
        now,
      );
    return {
      draftId,
      automationId,
      sessionId,
      baseVersion: change.baseVersion,
      revision,
      definitionRevision: def?.revision ?? 1,
      title,
      content,
      updatedAt: now,
    };
  }

  discard(input: ExpectedDraft): boolean {
    return this.write("discard", input, (now) => {
      const def = this.current(input, input.automationId);
      if (!this.match(input, def)) conflict();
      this.db.query("DELETE FROM automation_drafts WHERE draftId=?").run(input.draftId);
      if (!def.currentVersion) {
        this.db
          .query("DELETE FROM automation_definitions WHERE automationId=?")
          .run(input.automationId);
      } else {
        this.db
          .query("UPDATE automation_definitions SET updatedAt=? WHERE automationId=?")
          .run(now, input.automationId);
      }
      return true;
    });
  }

  /** Состояние меняется отдельно от черновика. Остановку запусков координирует сервер. */
  setState(input: AutomationStateChange): AutomationDefinition {
    return this.write("state", input, (now) => {
      const def = this.current(input, input.automationId);
      if (!def.currentVersion) conflict();
      const revision = def.revision + 1;
      this.db
        .query(
          "UPDATE automation_definitions SET state=?, revision=?, updatedAt=? WHERE automationId=?",
        )
        .run(input.state, revision, now, input.automationId);
      return { ...def, revision, state: input.state, updatedAt: now };
    });
  }

  /** После проверки доступа сервер может вернуть ответ без повторной выдачи билета. */
  published(input: Publish): VersionRef | null {
    return this.receipt("publish", input, fingerprint(input));
  }

  /**
   * Сервер компилирует и подтверждает именно эту ревизию. Сверку открытых партий
   * и смену источников можно объединить с публикацией в EventLog.transaction.
   */
  publish(input: Publish, grant: AutomationGrant): VersionRef {
    return this.write("publish", input, (now) => {
      const { sessionId, automationId, ticketId } = input;
      const def = this.current(input, automationId);
      const draft = this.match(input, def);
      if (!draft) conflict();
      const version = def.currentVersion + 1;
      const revision = def.revision + 1;
      if (
        !AutomationId.safeParse(ticketId).success ||
        !Number.isSafeInteger(input.ticketExpiresAt) ||
        input.ticketExpiresAt <= now
      ) {
        conflict("invalid_ticket");
      }
      const approved = boundGrant(grant, def, version);
      const saved = this.db
        .query(`INSERT INTO automation_grants
        (automationId,version,sessionId,grantId,ticketId,content) VALUES(?,?,?,?,?,?)
        ON CONFLICT DO NOTHING`)
        .run(automationId, version, sessionId, approved.id, ticketId, JSON.stringify(approved));
      if (!saved.changes) conflict("already_used");
      this.db
        .query(`INSERT INTO automation_versions
        (automationId,version,sessionId,revision,title,grantId,createdAt,content)
        SELECT automationId, ?, sessionId, ?, title, ?, ?, content FROM automation_drafts
        WHERE draftId=?`)
        .run(version, revision, approved.id, now, draft.draftId);
      this.db
        .query(`UPDATE automation_definitions SET currentVersion=?, revision=?, title=?, updatedAt=?,
        state=CASE WHEN state='paused' THEN 'paused' ELSE 'active' END WHERE automationId=?`)
        .run(version, revision, draft.title, now, automationId);
      this.db.query("DELETE FROM automation_drafts WHERE draftId=?").run(draft.draftId);
      return {
        automationId,
        sessionId,
        version,
        revision,
        title: draft.title,
        grantId: approved.id,
        createdAt: now,
      };
    });
  }
}
