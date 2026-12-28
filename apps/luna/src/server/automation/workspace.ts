import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  type AutomationLease,
  PathLocks,
  parseAccess,
  Rules,
  userConfigDir,
  Workspace,
} from "@luna/core";
import type { AutomationItem, AutomationNode, AutomationPermission } from "@luna/protocol";
import { isMain } from "../../profiles/capabilities.ts";
import type { ServerState } from "../app.ts";
import { allowedName } from "../events/files-workspace.ts";
import { authorize } from "./access.ts";
import { LocalError } from "./failures.ts";
import { readPreview } from "./fixtures.ts";
import { runLocal } from "./local.ts";
import { sourcePolicy } from "./observe.ts";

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
