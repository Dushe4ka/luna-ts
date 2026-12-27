import { extname } from "node:path";
import {
  DOCUMENT_LIMIT,
  IMAGE_LIMIT,
  type MaterialSegment,
  type MaterialStore,
  MaterialStoreError,
} from "@luna/core";
import { type Material, MaterialId, MaterialUploadQuery, SubmissionKey } from "@luna/protocol";
import type { Context, Hono } from "hono";
import { extractMaterial } from "../materials/extract.ts";
import { MaterialParserError } from "../materials/process.ts";
import type { ServerState } from "./app.ts";
import { AttachmentReader } from "./attachment-content.ts";
import { attachmentReadGuard } from "./sources.ts";
import { trustError } from "./trust.ts";

const mediaTypes: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".html": "text/plain",
  ".htm": "text/plain",
  ".tsv": "text/tab-separated-values",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

export type MaterialExtractor = (
  path: string,
  mediaType: string,
  signal: AbortSignal,
) => Promise<MaterialSegment[]>;

/** Владеет отменой загрузок и разборов при остановке сервера или удалении сессии. */
export class MaterialJobs {
  readonly reader = new AttachmentReader();
  private readonly stopSignal = new AbortController();
  private readonly jobs = new Map<
    string,
    {
      sessionId: string;
      controller: AbortController;
      done: Promise<void>;
    }
  >();
  private readonly uploads = new Map<
    Promise<Material>,
    {
      sessionId: string;
      requestId: string;
      controller: AbortController;
    }
  >();
  private readonly cleanup: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: MaterialStore,
    private readonly extract: MaterialExtractor = extractMaterial,
  ) {
    this.cleanup = setInterval(
      () => {
        try {
          this.store.expireDrafts();
          this.store.sweepFiles();
        } catch {
          console.error("luna server: could not clean up expired materials");
        }
      },
      60 * 60 * 1000,
    );
    this.cleanup.unref();
  }

  upload(
    sessionId: string,
    metadata: { requestId: string; displayName: string; mediaType: string },
    request: Request,
    expected: number | undefined,
  ): Promise<Material> {
    const controller = new AbortController();
    const signal = AbortSignal.any([request.signal, controller.signal, this.stopSignal.signal]);
    const task = this.store
      .upload(sessionId, metadata, uploadBytes(request.body, signal), signal, expected)
      .then((item) => {
        controller.signal.throwIfAborted();
        if (item.status === "processing") this.schedule(item);
        return item;
      })
      .finally(() => this.uploads.delete(task));
    this.uploads.set(task, { sessionId, requestId: metadata.requestId, controller });
    return task;
  }

  private schedule(item: Material): void {
    if (this.jobs.has(item.id)) return;
    const path = this.store.extractionPath(item.sessionId, item.id);
    if (path === null) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.stopSignal.signal]);
    const done = Promise.resolve()
      .then(async () => {
        try {
          const segments = await this.extract(path, item.mediaType, signal);
          signal.throwIfAborted();
          this.store.finishExtraction(item.sessionId, item.id, segments);
        } catch (error) {
          const code = signal.aborted
            ? "interrupted"
            : error instanceof MaterialParserError
              ? error.code
              : error instanceof MaterialStoreError && error.status === 413
                ? "limit"
                : "interrupted";
          this.store.failExtraction(item.sessionId, item.id, code);
        }
      })
      .catch(() => {
        console.error("luna server: could not persist material processing status");
      })
      .finally(() => {
        this.jobs.delete(item.id);
      });
    this.jobs.set(item.id, { sessionId: item.sessionId, controller, done });
  }

  cancel(id: string): void {
    this.jobs.get(id)?.controller.abort();
  }

  cancelUpload(sessionId: string, requestId: string): void {
    const id = this.store.cancelUpload(sessionId, requestId);
    for (const upload of this.uploads.values()) {
      if (upload.sessionId === sessionId && upload.requestId === requestId) {
        upload.controller.abort(new MaterialStoreError(409, "upload_cancelled"));
      }
    }
    if (id !== null) this.cancel(id);
  }

  cancelSessions(ids: readonly string[]): void {
    for (const job of [...this.jobs.values(), ...this.uploads.values()]) {
      if (ids.includes(job.sessionId)) job.controller.abort();
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.cleanup);
    this.stopSignal.abort();
    await Promise.allSettled(this.uploads.keys());
    await Promise.allSettled([...this.jobs.values()].map((job) => job.done));
  }
}

export async function* uploadBytes(
  stream: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (!stream) return;
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  let completed = false;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const result = await reader.read().catch(() => {
        throw new MaterialStoreError(400, "upload_interrupted");
      });
      signal.throwIfAborted();
      if (result.done) {
        completed = true;
        break;
      }
      yield result.value;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!completed) cancel();
    reader.releaseLock();
  }
}

// Только один точный интервал. Пустые, открытые и составные диапазоны не поддерживаются.
function previewRange(range: string, size: number) {
  const match = /^bytes=(\d+)-(\d+)$/.exec(range);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (end < start || end >= size || end - start >= 1024 * 1024) return null;
  return { start, end };
}

function attachmentHeader(name: string): string {
  let safe = name
    .toWellFormed()
    .replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, "_")
    .replace(/[. ]+$/u, "");
  if (!safe) safe = "material";
  const stem = safe.split(".", 1)[0]?.trimEnd() ?? "";
  if (/^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/iu.test(stem)) {
    safe = `_${safe}`;
  }
  const fallback = safe.replace(/[^ -~]/gu, "_");
  const utf8 = encodeURIComponent(safe).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${utf8}`;
}

function sessionError(state: ServerState, sessionId: string): Response | null {
  const session = state.log.info(sessionId);
  if (!session || state.runtimes.deleting.has(sessionId)) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  return trustError(state.trustCheck, session.workdir);
}

function checked(
  state: ServerState,
  handler: (c: Context, sessionId: string) => Response | Promise<Response>,
) {
  return async (c: Context): Promise<Response> => {
    const sessionId = c.req.param("id") ?? "";
    const error = sessionError(state, sessionId);
    if (error) return error;
    try {
      return await handler(c, sessionId);
    } catch (error) {
      if (error instanceof MaterialStoreError) return c.json({ error: error.code }, error.status);
      if (error instanceof Error && error.name === "AbortError") {
        return c.json({ error: "upload_interrupted" }, 400);
      }
      throw error;
    }
  };
}

function materialId(c: Context): string {
  const id = MaterialId.safeParse(c.req.param("materialId"));
  if (!id.success) throw new MaterialStoreError(404, "not_found");
  return id.data.toLowerCase();
}

export function materialRoutes(app: Hono, state: ServerState): void {
  const path = "/sessions/:id/materials";
  const store = state.materials;

  app.post(
    path,
    checked(state, async (c, sessionId) => {
      const input = MaterialUploadQuery.safeParse(c.req.query());
      if (!input.success || !input.data.name.trim()) return c.json({ error: "bad_request" }, 400);
      const { name, requestId } = input.data;
      const extension = extname(name).toLowerCase();
      const declaredType = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      const mediaType = extension
        ? mediaTypes[extension]
        : Object.values(mediaTypes).find((type) => type === declaredType);
      if (!mediaType) return c.json({ error: "unsupported_material" }, 415);
      const declared = c.req.header("content-length");
      if (declared !== undefined && !/^\d+$/.test(declared)) {
        return c.json({ error: "bad_request" }, 400);
      }
      const expected = declared === undefined ? undefined : Number(declared);
      const max = mediaType.startsWith("image/") ? IMAGE_LIMIT : DOCUMENT_LIMIT;
      if (expected !== undefined && expected > max) return c.json({ error: "material_limit" }, 413);
      const item = await state.materialJobs.upload(
        sessionId,
        { requestId: requestId.toLowerCase(), displayName: name, mediaType },
        c.req.raw,
        expected,
      );
      return c.json(item, 202);
    }),
  );

  app.get(
    path,
    checked(state, (c, sessionId) => c.json(store.list(sessionId, "composer"))),
  );
  app.get(
    `${path}/:materialId`,
    checked(state, (c, sessionId) => {
      const item = store.get(sessionId, materialId(c));
      return item ? c.json(item) : c.json({ error: "not_found" }, 404);
    }),
  );
  app.get(
    `${path}/:materialId/content`,
    checked(state, async (c, sessionId) => {
      const content = store.content(sessionId, materialId(c));
      const { material, file } = content;
      const size = material.byteSize;
      const allowed =
        material.kind === "input"
          ? await attachmentReadGuard(state, sessionId).catch(() => null)
          : null;
      if (material.kind === "input" && !allowed?.()) return c.json({ error: "denied" }, 403);
      const header = c.req.header("range");
      const range = header === undefined ? null : previewRange(header, size);
      if (header !== undefined && !range) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${size}`, "Cache-Control": "no-store" },
        });
      }
      const { signal } = c.req.raw;
      signal.throwIfAborted();
      let body: Blob;
      if (allowed) {
        const parts: Buffer[] = [];
        const valid = await state.materialJobs.reader
          .verify(content, signal, parts, range)
          .catch(() => false);
        signal.throwIfAborted();
        if (!allowed()) return c.json({ error: "denied" }, 403);
        if (!valid || store.get(sessionId, material.id) === null)
          return c.json({ error: "not_found" }, 404);
        // Файл могут заменить сразу после проверки. Отдаём ровно прочитанные байты.
        body = new Blob(parts);
      } else {
        if (!(await file.exists()) || file.size !== size)
          return c.json({ error: "not_found" }, 404);
        signal.throwIfAborted();
        body = range ? file.slice(range.start, range.end + 1) : file;
      }
      return new Response(body, {
        status: range ? 206 : 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": attachmentHeader(material.displayName),
          "Accept-Ranges": "bytes",
          "Content-Length": String(range ? range.end - range.start + 1 : size),
          ...(range ? { "Content-Range": `bytes ${range.start}-${range.end}/${size}` } : {}),
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        },
      });
    }),
  );
  app.delete(
    path,
    checked(state, (c, sessionId) => {
      const requestId = SubmissionKey.safeParse(c.req.query("requestId"));
      if (!requestId.success) return c.json({ error: "bad_request" }, 400);
      state.materialJobs.cancelUpload(sessionId, requestId.data.toLowerCase());
      return c.body(null, 204);
    }),
  );
  app.delete(
    `${path}/:materialId`,
    checked(state, (c, sessionId) => {
      const id = materialId(c);
      store.deleteDraft(sessionId, id);
      state.materialJobs.cancel(id);
      return c.body(null, 204);
    }),
  );
  app.get(
    "/sessions/:id/submissions/:key",
    checked(state, (c, sessionId) => {
      const key = SubmissionKey.safeParse(c.req.param("key"));
      if (!key.success) return c.json({ error: "not_found" }, 404);
      const info = store.getSubmission(sessionId, key.data.toLowerCase());
      return info ? c.json(info) : c.json({ error: "not_found" }, 404);
    }),
  );
}
