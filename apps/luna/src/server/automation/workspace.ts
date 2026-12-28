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
import { runLocal } from "./local.ts";

export const fileActions = new Set(["read", "ocr", "move", "write", "csv"]);
export const fileChanges = new Set(["move", "write", "csv"]);
export function filePermissions(node: AutomationNode): AutomationPermission[] {
  if (!fileActions.has(node.type)) return [];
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
  private access(lease: AutomationLease, node: AutomationNode) {
    const { run, step } = lease;
    const info = this.state.log.info(run.sessionId);
    const grant = this.state.log.automations().grant(run.sessionId, run.automationId, run.version);
    if (!info || !grant) throw Error("grant_revoked");
    const mode = parseAccess(info.meta.access);
    const scope = { origin: "local", profileId: "workspace" } as const;
    const projectId = createHash("sha256").update(info.workdir).digest("hex");
    const permissions = filePermissions(node);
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
      const project = rules.match(tool, { file_path: permission.resource });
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
  async apply(
    lease: AutomationLease,
    node: AutomationNode,
    inputs: AutomationItem["fields"],
    signal: AbortSignal,
  ) {
    const { run, step } = lease;
    const { workdir, grant } = this.access(lease, node);
    const scan = node.type === "ocr";
    const ocrEnabled =
      (scan || node.type === "read") && this.state.log.ocrStore().settings().enabled;
    const check = () => {
      signal.throwIfAborted();
      const current = this.access(lease, node);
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
    const out = await runLocal(
      { node, inputs, input: step.input, attempt: step.attempt },
      {
        workspace: new Workspace(workdir),
        locks: this.locks,
        signal,
        ocrEnabled,
        ...(scan && ocrEnabled
          ? { ocr: this.state.ocr.automation(run.sessionId, undefined, check) }
          : {}),
      },
    );
    if (scan && out.status === "succeeded") check();
    return out;
  }
}
