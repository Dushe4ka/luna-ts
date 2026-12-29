import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  type AutomationLease,
  type AutomationRunSpec,
  AutomationStoreError,
  type EventLog,
  PathLocks,
  parseAccess,
  Rules,
  sourceEntry,
  userConfigDir,
  Workspace,
} from "@luna/core";
import {
  AutomationItem,
  type AutomationNode,
  type AutomationPermission,
  parseAcceptedItem,
} from "@luna/protocol";
import { isMain } from "../../profiles/capabilities.ts";
import type { ServerState } from "../app.ts";
import {
  allowedName,
  version as currentVersion,
  fileSelection,
} from "../events/files-workspace.ts";
import { verifyObservation } from "../events/observe.ts";
import { authorize } from "./access.ts";
import { LocalError } from "./failures.ts";
import { matchesVersion } from "./file-version.ts";
import { readPreview } from "./fixtures.ts";
import { runLocal } from "./local.ts";
import { fingerprint } from "./model-cache.ts";
import { sourcePolicy } from "./observe.ts";
import { automationSource, observationRule } from "./sources.ts";

export const fileActions = new Set(["read", "ocr", "move", "write", "csv"]);
export const fileChanges = new Set(["move", "write", "csv"]);
export function filePermissions(node: AutomationNode): AutomationPermission[] {
  if (!fileActions.has(node.type)) return [];
  // Наблюдение уже выдаёт право на источник. Сам read не расширяет его.
  if (node.type === "read" && node.config.sourceId !== undefined) {
    if (
      typeof node.config.sourceId !== "string" ||
      !node.config.sourceId.trim() ||
      Object.keys(node.inputs).length ||
      ["path", "file", "expectedVersion"].some((k) => Object.hasOwn(node.config, k))
    )
      throw Error("invalid_path");
    return [];
  }
  // Only the exact path displayed at publication is approved, never a later item override.
  function path(key: string) {
    const input = node.inputs[key];
    const p = input?.kind === "literal" ? input.value : input ? undefined : node.config[key];
    if (typeof p !== "string" || p.length > 4096 || !p.split("/").every(allowedName))
      throw Error("invalid_path");
    return p;
  }
  if (node.inputs.file) throw Error("unbound_reference");
  const resource = path("path");
  if (node.type === "move")
    return [
      { kind: "read", resource },
      { kind: "write", resource },
      { kind: "write", resource: path("to") },
    ];
  return [{ kind: node.type === "read" || node.type === "ocr" ? "read" : "write", resource }];
}

/** В завершённом запуске остаются только ограниченные по времени записи истории.
 * Восстанавливаем обе серверные записи и сверяем их с исходными отпечатками.
 */
export function retryObservedFile(
  log: EventLog,
  parent: AutomationRunSpec,
  failedStep: string,
  node: AutomationNode,
  requested: AutomationItem,
  replace: boolean,
  now: number,
) {
  const { sessionId, automationId, version, runId, trigger, grantId, grantRevision } = parent;
  const source = trigger.nodeId;
  const invalid = (): never => {
    throw new AutomationStoreError(409, "input_changed");
  };
  if (
    trigger.type !== "file" ||
    node.config.sourceId !== source ||
    typeof requested.version !== "string"
  )
    return invalid();
  const ref = automationSource(log, sessionId, automationId, source);
  if (ref.version !== version || ref.grantId !== grantId || ref.grantRevision !== grantRevision)
    return invalid();
  const interval = log.automationStore((db) =>
    db
      .query<
        { startedAt: number; finishedAt: number },
        (string | number)[]
      >(`SELECT r.startedAt,r.finishedAt FROM automation_inbox i
        JOIN automation_inbox_batches b ON b.batchId=i.batchId AND b.sessionId=i.sessionId
          AND b.automationId=i.automationId AND b.version=i.version
        JOIN automation_runs r ON r.runId=b.batchId AND r.sessionId=b.sessionId
          AND r.automationId=b.automationId AND r.version=b.version
        WHERE i.batchId=?1 AND i.itemId=?2 AND i.sessionId=?3 AND i.automationId=?4 AND i.version=?5
          AND r.grantId=?6 AND r.grantRevision=?7 AND r.status IN ('failed','partial')
          AND b.state='drained' AND b.acceptedAt<=r.startedAt AND r.startedAt<=r.finishedAt AND r.finishedAt<=?8
          AND json_extract(b.ref,'$.grantId')=?6 AND json_extract(b.ref,'$.grantRevision')=?7
          AND json_extract(b.ref,'$.trigger.nodeId')=?9 AND json_extract(r.trigger,'$.nodeId')=?9
          AND json_extract(b.ref,'$.generation')=?10 AND json_extract(b.ref,'$.fingerprint')=?11`)
      .get(
        runId,
        requested.id,
        sessionId,
        automationId,
        version,
        grantId,
        grantRevision,
        now,
        source,
        ref.generation,
        ref.fingerprint,
      ),
  );
  const { startedAt, finishedAt } = interval ?? invalid();

  const history = log.automationHistory();
  function record(nodeId: string, stepId: string, status: string) {
    let before: number | undefined;
    do {
      const page = history.records(
        {
          sessionId,
          automationId,
          runId,
          source,
          nodeId,
          status,
          from: startedAt,
          to: finishedAt,
          limit: 100,
          ...(before ? { before } : {}),
          authorize: (r) =>
            r.version === version && r.grantId === grantId && r.grantRevision === grantRevision,
        },
        now,
      );
      const row = page.items.find((r) => r.stepId === stepId);
      if (row?.replay?.ref === requested.id && row.replay.digest) return row;
      before = page.next;
    } while (before);
    return invalid();
  }
  const original = record(source, requested.id, "succeeded");
  const failed = record(node.nodeId, failedStep, "failed");
  const fields = original.input;
  if (
    !fields ||
    typeof fields !== "object" ||
    !("file" in fields) ||
    !original.replay ||
    !failed.replay ||
    original.replay.version !== failed.replay.version ||
    original.at > failed.at
  )
    return invalid();
  const accepted = parseAcceptedItem({
    id: requested.id,
    fields,
    files: [fields.file],
    type: "file",
    sourceId: source,
    status: "ready",
    version: original.replay.version,
  });
  const input = parseAcceptedItem({ ...accepted, fields: failed.input });
  const path = accepted.fields.path;
  if (
    typeof path !== "string" ||
    accepted.fields.detached ||
    accepted.fields.removed ||
    fingerprint(accepted) !== original.replay.digest ||
    fingerprint(input) !== failed.replay.digest ||
    (!replace && requested.version !== input.version)
  )
    return invalid();

  // В ответе истории клиенту переданы только id, версия и поля. Остальное выдаёт сервер.
  const file = {
    kind: "file" as const,
    ref: `f_${fingerprint(sessionId, automationId, source, path, requested.version)}`,
    version: requested.version,
  };
  const current: AutomationItem = {
    ...accepted,
    version: requested.version,
    files: [file],
    fields: { ...accepted.fields, file },
  };
  const next = {
    ...input,
    version: requested.version,
    files: [file],
    fields: { ...input.fields, file, [source]: current.fields },
  };
  const supplied = fingerprint(AutomationItem.parse(requested));
  if (
    supplied !== fingerprint(next) &&
    supplied !== fingerprint({ ...input, version: requested.version }) &&
    supplied !==
      fingerprint({ id: requested.id, fields: input.fields, version: requested.version }) &&
    !(
      replace &&
      supplied === fingerprint({ id: requested.id, fields: {}, version: requested.version })
    )
  )
    return invalid();
  return { input: next, accepted: current };
}

export class AutomationWorkspace {
  private locks = new PathLocks();
  constructor(private state: ServerState) {}
  private access(
    lease: AutomationLease,
    node: AutomationNode,
    observed?: { permission: AutomationPermission; path: string },
  ) {
    const { run, step } = lease;
    const info = this.state.log.info(run.sessionId);
    const grant = this.state.log.automations().grant(run.sessionId, run.automationId, run.version);
    if (!info || !grant) throw Error("grant_revoked");
    const mode = parseAccess(info.meta.access);
    const scope = { origin: "local", profileId: "workspace" } as const;
    const projectId = createHash("sha256").update(info.workdir).digest("hex");
    const permissions = observed ? [observed.permission] : filePermissions(node);
    const rules = Rules.load([
      join(userConfigDir(this.state.env), "config.toml"),
      join(info.workdir, ".luna", "permissions.toml"),
    ]);
    if (process.platform === "darwin" || process.platform === "win32") rules.foldCase = true;
    const runtime = this.state.runtimes.peek(run.sessionId);
    const profile = runtime?.resolvedProfile();
    const bound = Object.hasOwn(info.meta, "leadProfile");
    for (const permission of permissions) {
      if (permission.kind !== "read" && permission.kind !== "write")
        throw Error("invalid_permission");
      const tool =
        permission.kind === "read"
          ? "read_file"
          : node.type === "move" && permission.resource === node.config.path
            ? "delete"
            : "write_file";
      const project = rules.match(tool, { file_path: observed?.path ?? permission.resource });
      const profileAllowed =
        !bound ||
        (profile &&
          (isMain(profile) || profile.card.record.spec.capabilities.includes(permission.kind)));
      const verdict = authorize(
        {
          grant,
          scope,
          environment: this.state.environment,
          current: {
            ...scope,
            ...grant,
            mode: mode === "full" || mode === "auto" ? mode : "ask",
            projectId,
          },
          policy: () => ({
            admin: "allow",
            owner: this.state.reviewing.has(info.workdir) ? "deny" : "allow",
            project: project === "deny" || project === "ask" ? project : "allow",
            profile: profileAllowed ? "allow" : "deny",
            node: "allow",
            tool: "allow",
            explicit: true,
          }),
        },
        { operationId: step.stepId, nodeId: node.nodeId, digest: step.stepId, permission },
      );
      if (verdict !== "allow") throw Error("grant_revoked");
    }
    return { workdir: info.workdir, grant };
  }
  /** Вручную переданный объект не доказывает, что наблюдатель принял файл. */
  private async observedFile(lease: AutomationLease, node: AutomationNode, signal: AbortSignal) {
    const { run, step } = lease;
    const { sessionId, automationId, version, trigger, runId } = run;
    const { log } = this.state;
    const store = log.automations();
    const content = store.version(sessionId, automationId, version)?.content;
    const source = content?.graph.nodes.find((n) => n.nodeId === trigger.nodeId);
    const { id, version: fileVersion } = step.input;
    if (
      lease.runId !== runId ||
      step.nodeId !== node.nodeId ||
      !content ||
      source?.type !== "file" ||
      trigger.type !== "file" ||
      node.config.sourceId !== source.nodeId ||
      step.input.sourceId !== source.nodeId ||
      typeof fileVersion !== "string"
    )
      throw new LocalError("denied");

    const parent = log.automationHistory().parent(runId);
    if (parent) {
      const read = async () => {
        const info = log.info(sessionId);
        if (!info) throw new LocalError("denied");
        const check = () => {
          signal.throwIfAborted();
          const link = log
            .automationStore((db) =>
              db
                .query<{ stepId: string }, [string, string]>(
                  "SELECT stepId FROM automation_retries WHERE parent=? AND child=?",
                )
                .all(parent, runId),
            )
            .find((r) => fingerprint(parent, r.stepId, step.input) === step.stepId);
          if (
            !link ||
            !this.state.automations?.execution.runner.isCurrent(lease) ||
            this.state.reviewing.has(info.workdir) ||
            store.grant(sessionId, automationId, version)?.ownerId !== "local"
          )
            throw new LocalError("denied");
          return retryObservedFile(
            log,
            { ...run, runId: parent },
            link.stepId,
            node,
            step.input,
            true,
            Date.now(),
          ).accepted;
        };
        const input = check();
        const rule = observationRule(
          log,
          automationSource(log, sessionId, automationId, source.nodeId),
        );
        const path = input.fields.path;
        if (rule.source.type !== "file" || typeof path !== "string") throw new LocalError("denied");
        const runtime = await this.state.runtimes.get(sessionId, info.workdir);
        const verify = () =>
          verifyObservation(this.state, info, runtime, rule, {
            cursor: "",
            items: [{ id, label: "", path }],
          });
        verify();
        const selected = await fileSelection(info.workdir, rule.source);
        if (!selected.includes(path)) throw new LocalError("denied");
        const entry = await sourceEntry(selected.workspace, path);
        if (!entry.info.isFile() || !matchesVersion(currentVersion(path, entry.info), fileVersion))
          throw new LocalError("denied");
        verify();
        check();
        return input;
      };
      const resolve = () =>
        read().catch(() => {
          signal.throwIfAborted();
          throw new LocalError("denied");
        });
      const input = await resolve();
      const path = input.fields.path;
      if (typeof path !== "string") throw new LocalError("denied");
      return { input, path, permission: sourcePolicy(source, this.state).permission, resolve };
    }

    // readPreview проверяет источник и его снимок. Дополнительно требуем именно
    // пакет текущего запуска, даже если тот же id известен другому запуску.
    const active = () => {
      const def = store.get(sessionId, automationId);
      return (
        !signal.aborted &&
        def?.state === "active" &&
        def.currentVersion === version &&
        this.state.automations?.execution.runner.isCurrent(lease) === true &&
        !!log.automationStore((db) =>
          db
            .query(`SELECT 1 FROM automation_inbox i
          JOIN automation_inbox_batches b ON b.batchId=i.batchId AND b.sessionId=i.sessionId
            AND b.automationId=i.automationId AND b.version=i.version
          JOIN automation_steps s ON s.runId=b.batchId AND s.stepId=i.itemId
          WHERE i.batchId=? AND i.itemId=? AND i.sessionId=? AND i.automationId=? AND i.version=?
            AND b.state='drained' AND json_extract(s.body,'$.nodeId')=?
            AND json_extract(s.body,'$.input.id')=i.itemId AND json_extract(s.body,'$.input.version')=?`)
            .get(runId, id, sessionId, automationId, version, source.nodeId, fileVersion),
        )
      );
    };
    // Недоступный снимок не должен попадать в ветку обработки ошибок или к модели.
    const resolve = async () => {
      try {
        return await readPreview(
          this.state,
          { ...run, content, active, now: Date.now },
          source.nodeId,
          id,
          fileVersion,
        );
      } catch {
        signal.throwIfAborted();
        throw new LocalError("denied");
      }
    };
    const input = await resolve();
    const path = input.fields.path;
    if (typeof path !== "string" || !input.fields.file) throw new LocalError("denied");
    return { input, path, permission: sourcePolicy(source, this.state).permission, resolve };
  }
  async apply(
    lease: AutomationLease,
    node: AutomationNode,
    inputs: AutomationItem["fields"],
    signal: AbortSignal,
  ) {
    const { run, step } = lease;
    const dynamic = node.type === "read" && node.config.sourceId !== undefined;
    if (dynamic) {
      filePermissions(node);
      if (Object.keys(inputs).length) throw new LocalError("denied");
    }
    const observed = dynamic ? await this.observedFile(lease, node, signal) : undefined;
    const { workdir, grant } = this.access(lease, node, observed);
    const scan = node.type === "ocr";
    const ocrEnabled =
      (scan || node.type === "read") && this.state.log.ocrStore().settings().enabled;
    const check = () => {
      signal.throwIfAborted();
      const current = this.access(lease, node, observed);
      if (
        current.workdir !== workdir ||
        current.grant.id !== grant.id ||
        current.grant.revision !== grant.revision
      )
        throw Error("grant_revoked");
    };
    if (scan) {
      const [permission] = filePermissions(node);
      if (
        permission?.kind !== "read" ||
        inputs.file !== undefined ||
        (inputs.path ?? node.config.path) !== permission.resource
      )
        throw Error("invalid_path");
    }
    const workspace = new Workspace(workdir);
    if (observed && workspace.root !== workdir) throw new LocalError("denied");
    const out = await runLocal(
      { node, inputs, input: observed?.input ?? step.input, attempt: step.attempt },
      {
        workspace,
        locks: this.locks,
        signal,
        ocrEnabled,
        ...(scan && ocrEnabled
          ? { ocr: this.state.ocr.automation(run.sessionId, undefined, check) }
          : {}),
      },
    );
    if (observed) await observed.resolve();
    if ((scan || observed) && out.status === "succeeded") check();
    return out;
  }
}
