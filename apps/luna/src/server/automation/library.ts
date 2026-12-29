import { createHash } from "node:crypto";
import { AutomationBlocks, blockDigest as digest } from "@luna/core";
import {
  type AutomationCard,
  AutomationGraph,
  BlockDraft,
  type BlockMetadata,
  BlockRef,
  LocalBlockManifest,
} from "@luna/protocol";
import { blockManifestBytes } from "../../plugins/archive.ts";
import type { ServerState } from "../app.ts";
import { automationSession } from "./service.ts";

export type Selection = BlockMetadata & { graph: AutomationGraph; selection: string[] };
export type LocalPackage = { path: string; bytes: Uint8Array };

export function pack({ graph, selection, ...metadata }: Selection): BlockDraft {
  const ids = new Set(selection);
  const full = AutomationGraph.parse(graph);
  const nodes = full.nodes.filter((n) => ids.has(n.nodeId));
  if (!ids.size || ids.size !== selection.length || nodes.length !== ids.size)
    throw Error("Проверьте выделение");
  const edges: AutomationGraph["edges"] = [];
  const inputs: BlockDraft["inputs"] = [];
  const outputs: BlockDraft["outputs"] = [];
  function add(ports: typeof inputs, endpoint: { nodeId: string; port: string }) {
    if (ports.some((p) => p.nodeId === endpoint.nodeId && p.port === endpoint.port)) return;
    let name = endpoint.port;
    for (let i = 2; ports.some((p) => p.name === name); i++)
      name = `${endpoint.port.slice(0, 248)}_${i}`;
    ports.push({ name, ...endpoint });
  }
  for (const edge of full.edges) {
    const from = ids.has(edge.from.nodeId),
      to = ids.has(edge.to.nodeId);
    if (from && to) edges.push(edge);
    else if (from) add(outputs, edge.from);
    else if (to) add(inputs, edge.to);
  }
  for (const n of full.nodes) {
    if (ids.has(n.nodeId)) continue;
    for (const b of Object.values(n.inputs)) {
      if (b.kind === "field" && ids.has(b.nodeId))
        add(outputs, { nodeId: b.nodeId, port: b.field });
    }
  }
  const deps = new Map<string, BlockRef>();
  for (const n of nodes) {
    if (n.type.startsWith("block.")) {
      const [, blockId, digest] = n.type.split(".");
      const ref = BlockRef.parse({ blockId, digest, version: n.version });
      deps.set(ref.blockId, ref);
    }
    if (n.type === "block") {
      const { blockId, version, digest } = n.config;
      const ref = BlockRef.parse({ blockId, version, digest });
      deps.set(ref.blockId, ref);
    }
    for (const [port, b] of Object.entries(n.inputs)) {
      if (b.kind === "field" && !ids.has(b.nodeId)) {
        add(inputs, { nodeId: n.nodeId, port });
        n.inputs[port] = { kind: "auto" };
      }
      if (b.kind === "expression" && b.refs?.some((r) => !ids.has(r.nodeId)))
        throw Error("Вынесите внешнюю ссылку выражения во вход");
    }
  }
  return BlockDraft.parse({
    ...metadata,
    inputs,
    outputs,
    dependencies: [...deps.values()],
    source: { kind: "graph", graph: { nodes, edges } },
  });
}
export function fromDescription(meta: BlockMetadata): BlockDraft {
  return BlockDraft.parse({
    ...meta,
    inputs: [],
    outputs: [],
    dependencies: [],
    source: { kind: "description" },
  });
}
export function fromCode(
  meta: BlockMetadata,
  language: "javascript" | "python",
  code: string,
): BlockDraft {
  return BlockDraft.parse({
    ...meta,
    inputs: [],
    outputs: [],
    dependencies: [],
    source: { kind: "code", language, code },
  });
}

function portable(value: unknown): void {
  const deny = () => {
    throw Error("Удалите локальные данные и секреты перед переносом");
  };
  if (typeof value === "string") {
    if (
      /(?:^|[\s"'=(])(?:\/[^/\s]|[a-z]:[\\/]|\\\\|~\/|\.\.\/)|file:\/\/|\b(?:bearer\s+|sk-[\w-]{10,}|gh[pousr]_\w+|AKIA[A-Z0-9]{16}|(?:password|secret|token|api[_-]?key)\s*["']?\s*[:=])|PRIVATE KEY|https?:\/\/[^/\s]+@/i.test(
        value,
      )
    )
      deny();
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value)) {
    if (
      /^(?:__proto__|constructor|prototype|permissions?|grants?|credentials?|.*token|.*secret|.*password|apikey|authorization|recipients?.*|chatid|address|connection.*|profileid|samples?|examples?|logs?|history|journal|sessionid|ownerid|projectid|binding|path|directory|cwd)$/i.test(
        k.replaceAll(/[_-]/g, ""),
      ) ||
      (k.toLowerCase() === "to" &&
        !(
          Object.hasOwn(value, "from") &&
          typeof v === "object" &&
          v &&
          Object.hasOwn(v, "port") &&
          Object.hasOwn(v, "nodeId")
        )) ||
      (k === "kind" && (v === "recipient" || v === "file")) ||
      (k === "type" && typeof v === "string" && v.startsWith("action."))
    )
      deny();
    portable(k);
    portable(v);
  }
}
/** Состав проверяется до выдачи байтов. Небезопасный перенос отклоняется целиком. */
export function exportBlock(input: BlockDraft): LocalPackage {
  const draft = BlockDraft.parse(input);
  portable(draft);
  const bytes = Buffer.from(JSON.stringify({ format: 1, draft, digest: digest(draft) }));
  const result = { path: "block.json", bytes };
  blockManifestBytes(result);
  return result;
}
export function importBlock(
  input: LocalPackage,
  resolve?: (ref: BlockRef) => BlockDraft,
): BlockDraft {
  const raw = JSON.parse(blockManifestBytes(input));
  const manifest = LocalBlockManifest.parse(raw);
  if (digest(manifest.draft) !== manifest.digest) throw Error("Нарушена целостность пакета");
  portable(manifest.draft);
  let count = 0;
  function visit(draft: BlockDraft, parents: string[]) {
    for (const ref of draft.dependencies) {
      if (!resolve || parents.includes(ref.blockId) || parents.length >= 7 || ++count > 256)
        throw Error("Проверьте зависимости блока");
      const child = BlockDraft.parse(resolve(ref));
      if (digest(child) !== ref.digest) throw Error("Изменена зависимость");
      visit(child, [...parents, ref.blockId]);
    }
  }
  visit(manifest.draft, []);
  return manifest.draft;
}

/** Вызывается после проверки видимости чата. Область совпадает с AutomationService. */
export function blockLibrary(state: ServerState, sessionId: string) {
  const info = automationSession(state, sessionId);
  if (!info || state.runtimes.deleting.has(sessionId)) throw Error("Сессия недоступна");
  const projectId = createHash("sha256").update(info.workdir).digest("hex");
  return state.log.automationStore(
    (db) => new AutomationBlocks(db, { ownerId: "local", projectId, sessionId }),
  );
}
export function libraryCards(lib: AutomationBlocks): AutomationCard[] {
  const seen = new Set<string>();
  const cards: AutomationCard[] = [];
  for (const { ref, draft } of lib.list()) {
    if (seen.has(ref.blockId)) continue;
    seen.add(ref.blockId);
    cards.push({
      type: `block.${ref.blockId}.${ref.digest}`,
      title: draft.name,
      category: draft.category,
      version: ref.version,
      trigger: false,
      ports: draft.outputs.length ? draft.outputs.map((p) => p.name) : ["out"],
      requires: [],
      ...(draft.source.kind === "graph"
        ? {}
        : {
            unavailable:
              draft.source.kind === "description"
                ? "Сначала создайте схему по описанию"
                : "Требуется проверенная изоляция",
          }),
    });
  }
  return cards;
}
