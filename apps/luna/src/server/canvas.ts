import { CanvasStoreError, isConversation } from "@luna/core";
import { CANVAS_DOC_LIMIT, CanvasId, CanvasVersion } from "@luna/protocol";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ServerState } from "./app.ts";
import { trustError } from "./trust.ts";

const knownVersions = CanvasVersion.pick({ version: true })
  .extend({ id: CanvasId })
  .array()
  .max(CANVAS_DOC_LIMIT);

function parseKnown(raw: string): Map<string, number> {
  // До 16 пар с id до 128 символов. Ограничиваем вход до JSON.parse.
  if (raw.length > 4096) throw new CanvasStoreError(400, "bad_request");
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new CanvasStoreError(400, "bad_request");
  }
  const refs = knownVersions.safeParse(input);
  if (!refs.success) throw new CanvasStoreError(400, "bad_request");
  const known = new Map(refs.data.map(({ id, version }) => [id, version]));
  if (known.size !== refs.data.length) throw new CanvasStoreError(400, "bad_request");
  return known;
}

export function canvasRoutes(app: Hono, state: ServerState): void {
  const path = "/sessions/:id/canvases";
  const store = state.log.canvasStore();

  // Проверяем задачу после чтения тела, без await между проверкой и транзакцией.
  function checked(sessionId: string, run: () => Response): Response {
    const info = state.log.info(sessionId);
    if (!info || !isConversation(info) || state.runtimes.deleting.has(sessionId)) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    const denied = trustError(state.trustCheck, info.workdir);
    if (denied) return denied;
    try {
      return run();
    } catch (err) {
      if (err instanceof CanvasStoreError) {
        return Response.json({ error: err.code }, { status: err.status });
      }
      throw err;
    }
  }

  app.get(path, (c) => {
    const sessionId = c.req.param("id");
    return checked(sessionId, () => {
      const raw = c.req.query("known");
      const canvases =
        raw === undefined ? store.list(sessionId) : store.listChanges(sessionId, parseKnown(raw));
      return c.json({ canvases });
    });
  });
  app.get(`${path}/:canvasId/versions`, (c) => {
    const { id, canvasId } = c.req.param();
    return checked(id, () => c.json({ versions: store.versions(id, canvasId) }));
  });
  app.get(`${path}/:canvasId/versions/:version`, (c) => {
    const { id, canvasId, version } = c.req.param();
    return checked(id, () => {
      const number = Number(version);
      if (!/^[1-9][0-9]*$/.test(version) || !Number.isSafeInteger(number)) {
        throw new CanvasStoreError(400, "bad_request");
      }
      return c.json(store.version(id, canvasId, number));
    });
  });
  app.get(`${path}/:canvasId/history`, (c) => {
    const { id, canvasId } = c.req.param();
    return checked(id, () => c.json({ versions: store.history(id, canvasId) }));
  });
  app.post(
    path,
    bodyLimit({
      maxSize: 2 * 1024 * 1024,
      onError: (c) => c.json({ error: "canvas_limit" }, 413),
    }),
    async (c) => {
      const sessionId = c.req.param("id");
      const input = await c.req.raw.json().catch(() => null);
      return checked(sessionId, () => {
        const result = store.action(sessionId, input);
        state.status.refresh(sessionId);
        return c.json(result);
      });
    },
  );
}
