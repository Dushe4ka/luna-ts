/** Разрешение сохранённых ссылок без запуска агента, провайдера и разбора документов. */
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  DOCUMENT_LIMIT,
  type EventRecord,
  IGNORED_DIRS,
  Rules,
  type SessionInfo,
  setSourceRoot,
  sourceChunks,
  sourceEntry,
  userConfigDir,
  Workspace,
} from "@luna/core";
import { type OcrSource, SourceRef, type SourceResolution } from "@luna/protocol";
import type { Hono } from "hono";
import { isMain } from "../profiles/capabilities.ts";
import type { ServerState } from "./app.ts";
import { personalKey } from "./personal.ts";
import { isChatSession } from "./runtime.ts";

function binding(records: EventRecord[], sessionId: string, sourceId: string) {
  let turn: unknown;
  let found: SourceRef | undefined;
  let hidden = false;
  for (const { type, payload } of records) {
    if (type === "turn_started") turn = payload.turn_id;
    if (found && payload.turn_id === found.turnId) {
      if (type === "rewound") hidden = true;
      if (type === "restored") hidden = false;
    }
    if (type !== "assistant" || !Array.isArray(payload.sources)) continue;
    for (const entry of payload.sources) {
      if (entry?.sourceId !== sourceId) continue;
      const ref = SourceRef.safeParse(entry.ref);
      if (found || !ref.success || ref.data.sessionId !== sessionId || ref.data.turnId !== turn)
        return;
      found = ref.data;
    }
  }
  return hidden ? undefined : found;
}

export function projectReadPolicy(state: ServerState, info: SessionInfo) {
  const rules = Rules.load([
    join(userConfigDir(state.env), "config.toml"),
    join(info.workdir, ".luna", "permissions.toml"),
  ]);
  // Не создаём пробный файл в проекте ради перехода по ссылке.
  if (process.platform === "darwin" || process.platform === "win32") rules.foldCase = true;
  return (path: string | null) => {
    const match =
      path === null
        ? rules.match("read_attachment", {})
        : rules.match("read_file", { file_path: path });
    return match !== "deny" && match !== "ask";
  };
}

function sourceSession(state: ServerState, id: string) {
  const info = state.log.info(id);
  if (
    !info ||
    !isChatSession(info) ||
    state.runtimes.deleting.has(id) ||
    info.meta.forkStatePending
  )
    return null;
  return info;
}

function trustedRoot(state: ServerState, workdir: string) {
  return (
    !/^[\\/]{2}/.test(workdir) &&
    (!state.trustCheck || state.trustCheck(workdir)) &&
    new Workspace(workdir).root === workdir
  );
}

/** Право проверяем и перед открытием, и перед возвратом уже прочитанных байтов. */
async function sourceReadGuard(state: ServerState, info: SessionInfo, path: string | null) {
  const { id, workdir } = info;
  const runtime = Object.hasOwn(info.meta, "leadProfile")
    ? await state.runtimes.get(id, workdir)
    : null;
  return () => {
    try {
      const current = sourceSession(state, id);
      if (
        current?.workdir !== workdir ||
        !trustedRoot(state, workdir) ||
        !projectReadPolicy(state, current)(path)
      )
        return false;
      if (!runtime) return !Object.hasOwn(current.meta, "leadProfile");
      const profile = runtime.resolvedProfile();
      return (
        !!profile && (isMain(profile) || profile.card.record.spec.capabilities.includes("read"))
      );
    } catch {
      return false;
    }
  };
}

export async function attachmentReadGuard(state: ServerState, id: string) {
  const info = sourceSession(state, id);
  if (!info || !trustedRoot(state, info.workdir)) return null;
  return sourceReadGuard(state, info, null);
}

async function revision(
  workspace: Workspace,
  path: string,
  signal: AbortSignal,
  snapshot?: Buffer[],
) {
  const entry = await sourceEntry(workspace, path);
  if (!entry.info.isFile() || entry.info.size > DOCUMENT_LIMIT) return null;
  const hash = createHash("sha256");
  for await (const chunk of sourceChunks(workspace, entry, signal)) {
    hash.update(chunk);
    snapshot?.push(chunk);
  }
  return hash.digest("hex");
}

interface ProjectPreview {
  id: string;
  sourceId: string;
  path: string;
  workdir: string;
  materials: string | null;
  seq: number;
}

/** Внешний маршрут принимает только ID. Внутренний OCR проверяет и черновики до отправки. */
export async function resolveSource(
  state: ServerState,
  id: string,
  sourceId: string | OcrSource,
  signal: AbortSignal,
  snapshot?: Buffer[],
  remember?: (preview: ProjectPreview, digest: string) => void,
): Promise<SourceResolution> {
  const info = sourceSession(state, id);
  if (!info) return { status: "missing" };
  const { workdir } = info;
  if (!trustedRoot(state, workdir)) return { status: "denied" };
  const records = typeof sourceId === "string" ? state.log.records(id) : [];
  const ref =
    typeof sourceId === "string"
      ? binding(records, id, sourceId)
      : { ...sourceId, locator: { kind: "image" as const } };
  if (!ref) return { status: "missing" };
  const { origin, locator } = ref;
  let digest: string | null;
  const path = origin.kind === "project" ? origin.path.replaceAll("\\", "/") : null;
  const allowed = await sourceReadGuard(state, info, path);
  if (!allowed()) return { status: "denied" };
  if (origin.kind === "material") {
    const store = state.materials;
    if (typeof sourceId === "string" && !store.isAcceptedInput(id, origin.id))
      return { status: "missing" };
    const content = store.content(id, origin.id);
    if (!(await state.materialJobs.reader.verify(content, signal, snapshot)))
      return { status: "missing" };
    digest = store.materialDigest(id, origin.id);
    if (digest !== content.digest) return { status: "missing" };
    if (!allowed()) return { status: "denied" };
  } else {
    if (
      origin.path
        .split(/[\\/]/)
        .some((part) => part.startsWith(".") || IGNORED_DIRS.has(part.toLowerCase()))
    )
      return { status: "denied" };
    const folder = state.runtimes.store.materials(id);
    if (folder === null && workdir === personalKey(state.env)) return { status: "denied" };
    const workspace = new Workspace(workdir);
    if (workspace.root !== workdir) return { status: "denied" };
    setSourceRoot(workspace, () => folder);
    digest = await revision(workspace, origin.path, signal, snapshot);
    if (!digest || state.runtimes.store.materials(id) !== folder || !allowed())
      return { status: "denied" };
    if (typeof sourceId === "string" && path !== null)
      remember?.(
        { id, sourceId, path, workdir, materials: folder, seq: records.at(-1)?.seq ?? 0 },
        digest,
      );
  }
  return {
    status: digest === ref.revision ? "current" : "changed",
    origin,
    locator,
    revision: digest,
  };
}

export function sourceRoutes(app: Hono, state: ServerState): void {
  // Храним привязки, но никогда не кэшируем разрешения или содержимое.
  const previews = new Map<string, ProjectPreview>();
  function remember(preview: ProjectPreview, digest: string) {
    const key = createHash("sha256")
      .update(JSON.stringify([preview.id, preview.path, digest]))
      .digest("hex");
    previews.delete(key);
    const oldest = previews.keys().next().value;
    if (oldest !== undefined && previews.size >= 64) previews.delete(oldest);
    previews.set(key, preview);
  }

  app.get("/sessions/:id/source-previews/:key", async (c) => {
    c.header("Cache-Control", "no-store");
    const denied = { status: "denied" };
    try {
      const id = c.req.param("id");
      const preview = previews.get(c.req.param("key"));
      if (!preview || preview.id !== id) return c.json(denied);
      const { path, workdir, materials, sourceId } = preview;
      const info = sourceSession(state, id);
      if (!info || info.workdir !== workdir || !trustedRoot(state, workdir)) return c.json(denied);
      const allowed = await sourceReadGuard(state, info, path);
      if (
        !allowed() ||
        state.runtimes.store.materials(id) !== materials ||
        (materials === null && workdir === personalKey(state.env))
      )
        return c.json(denied);
      // При неизменной истории достаточно проверить только хвост журнала.
      if (state.log.records(id, preview.seq).length) {
        const records = state.log.records(id);
        const ref = binding(records, id, sourceId);
        if (ref?.origin.kind !== "project" || ref.origin.path.replaceAll("\\", "/") !== path)
          return c.json(denied);
        preview.seq = records.at(-1)?.seq ?? 0;
      }
      return c.json({ workdir, materials });
    } catch {
      return c.json(denied);
    }
  });

  app.get("/sessions/:id/sources/:sourceId", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      return c.json(
        await resolveSource(
          state,
          c.req.param("id"),
          c.req.param("sourceId"),
          c.req.raw.signal,
          undefined,
          remember,
        ),
      );
    } catch (error) {
      // Ни имя файла, ни системные сообщения об отказе в доступе в клиент не попадают.
      const missing =
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR");
      return c.json({ status: missing ? "missing" : "denied" });
    }
  });
}
